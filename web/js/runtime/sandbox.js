// @ts-check
/**
 * Where run_js runs: three locked frames (web/frames/), made when first needed and kept warm.
 *
 * - The code frame runs the model's JavaScript in a fresh worker per call. Its policy names no address: the
 *   code can load and send nothing, anywhere. This page hands it d3, linkedom and the net shim as text.
 * - The database frame runs DuckDB for the code's sql(); it reads only the files this page hands it.
 * - The PDF frame reads PDFs with digpdf for the code's pdf.html() (its HTML as digpdf gives it) and draws their
 *   pages for view_image; it gets each PDF's bytes from this page.
 *
 * The files a call can use are the session's (a Drive, runtime/tools.js), by their paths. This page fetches the bytes
 * a call reads, within budgets per call, saves what the code writes, so a write lands even when the call ends
 * just after, and records what the call did with files (FileActivity), for the call's card and the model.
 *
 * Each frame is an <iframe sandbox="allow-scripts"> (no origin, no cookies, no way to the page but its one
 * MessageChannel port). The page decides everything that matters from outside the frames: one call at a time,
 * a deadline per call that starts before any frame is ready, a heartbeat while a call runs (a frame that stops
 * answering is replaced), and Stop. A frame's messages count only if they belong to the call that is running,
 * and a call may have only a few requests open at once; anything else is dropped or refused. A frame that
 * misbehaves is thrown away, never trusted again.
 */

import { emptyActivity } from "../core/runjs.js";
import "../../frames/scan.js"; // __rewriteImports: the code's import( calls load through the relay

const DEADLINE_MS = 30_000;
/** An import declaration on lines of its own: `import x from "…"`, `import * as x from`, `import { a, b as c } from`, `import "…"`. */
const IMPORT_DECLARATION = /^([ \t]*)import[ \t]+(?:([\w$]+)[ \t]*,?[ \t]*)?(?:\*[ \t]*as[ \t]+([\w$]+)|\{([^}]*)\})?[ \t\n]*(?:from[ \t]*)?(["'])([^"'\n]+)\5[ \t]*;?/gm;

/**
 * The code's import declarations as awaited import() calls with the same names: the code runs as the body of an
 * async function, where a declaration is a syntax error. Only declarations the scanner finds in the code itself (not
 * in a string or a comment) are changed; the lines stay where they were, so errors name the line the model wrote.
 * @param {string} code
 */
export function importCalls(code) {
  if (!/(^|\n)[ \t]*import[ \t]+[\w${*"']/.test(code)) return code;
  const real = new Set(/** @type {any} */ (globalThis).__scan(code).specs.map((/** @type {{start: number}} */ spec) => spec.start));
  let n = 0;
  return code.replace(IMPORT_DECLARATION, (whole, indent, name, all, named, quote, spec, offset) => {
    if (!real.has(offset + whole.lastIndexOf(quote + spec + quote))) return whole;
    const module = `__module${n++}`;
    const parts = [`const ${module} = await __import(${JSON.stringify(spec)});`];
    if (name) parts.push(`const ${name} = ${module}.default ?? ${module};`);
    if (all) parts.push(`const ${all} = ${module};`);
    if (named?.trim()) parts.push(`const { ${named.replace(/\s+as\s+/g, ": ").replace(/\s+/g, " ").trim()} } = ${module};`);
    return indent + parts.join(" ") + "\n".repeat((whole.match(/\n/g) ?? []).length);
  });
}
const PING_MS = 500;
const SILENCE_MS = 3_000;   // no answer to a ping for this long: the frame is gone (crashed, or out of memory)
const GRACE_MS = 2_000;     // a frame asked to cancel or clean up gets this long before it is replaced
const MiB = 1024 * 1024;
const MAX_READ_BYTES = 50 * MiB;  // fs.readFile takes a file whole up to this size (as large as an attachment)
const MAX_PDF_BYTES = 50 * MiB;   // pdf.html (its HTML is capped separately, in the PDF frame)
const MAX_CALL_BYTES = 100 * MiB; // session files one call fetches in all, each file counted once
const MAX_SQL_BYTES = 50 * MiB;   // of which handed to DuckDB
const MAX_WRITES = 20;            // fs.writeFile calls in one call
const MAX_WRITE_BYTES = 25 * MiB; // and their bytes together
const MAX_OPEN_ASKS = 8;    // requests (fs, sql, pdf, fetch) one call may have waiting at once
const MAX_NET = 50;         // web requests (fetch) in one call
const MAX_TABLE_NAMES = 200; // table files the database frame allows before it starts over with fewer
const TABLE = /\.(csv|tsv|xlsx)$/i; // what DuckDB reads
const TEXT = /\.(csv|tsv|txt|json|md|html|xml|svg)$/i; // what fs.readFile gives as text


/**
 * What a call came to. `value` is the code's return value as text, `svg` a returned SVG chart.
 * @typedef {{status: "ok" | "error", seconds: number, value?: string, svg?: string, svgChars?: number,
 *            console?: string, error?: string, read?: ReadPage, files?: FileActivity}} RunOutcome
 * @typedef {{title: string, text: string, chars: number}} ReadPage
 *   a web page as text (core/readable.js), cut to a million characters; chars: its whole length
 * @typedef {{type: "run", code: string} | {type: "read", html: string, url: string}} Work
 *   what a job in the code frame does: run the model's code, or read a web page
 * @typedef {{list: () => Promise<import("../core/protocol.js").FileEntry[]>,
 *            fetch: (path: string, maxBytes?: number) => Promise<ArrayBuffer>,
 *            write: (path: string, bytes: ArrayBuffer) => Promise<string>}} Drive
 *   The session's files (runtime/tools.js). fetch refuses a file larger than maxBytes with a RangeError that says its
 *   size; write makes the file, or replaces the one at that path, and resolves to its path.
 * @typedef {import("../core/runjs.js").FileActivity} FileActivity
 * @typedef {(request: import("./net.js").NetRequest, signal?: AbortSignal) => Promise<import("./net.js").NetAnswer>} Net
 * @typedef {{job: number, queries: Set<number>, reads: Set<number>, asks: Set<number>, webOpen?: number, used: () => void,
 *            drive: Drive | null, files: FileActivity, net: Net | null, netCount: number,
 *            listed: Promise<string[]> | null, over: AbortController, cache: Map<string, Promise<ArrayBuffer>>,
 *            fetched: number, sql: Map<string, Promise<ArrayBuffer>>,
 *            sqlBytes: number, sqlCharged: Map<string, number>, sqlTurn: Promise<unknown>, sent: Set<string>,
 *            registered: Set<string>, stale: boolean, writes: number, written: number}} Active
 *   files: what the call did with files; listed: the session's paths, read once per call; cache: the bytes
 *   fetched, by path (each counted once against fetched); sql: table bytes by the name a query gave; sqlCharged:
 *   what each file (by path) was
 *   charged against the SQL budget; sqlTurn: the query before (one at a time); sent: the names the database frame has;
 *   registered: every name a query of the call registered (sent again to a fresh frame); stale: a file the frame
 *   holds changed (the next query replaces it); over: aborts what the
 *   call still fetches once it ends.
 */

/**
 * A change the code asked for, kept in `files.pending` until it is answered: Stop does not wait for it, but what
 * reports the stopped call does (core/runjs.js), so a change that lands is never left out.
 * @template T
 * @param {FileActivity} files @param {Promise<T>} change
 * @returns {Promise<T>}
 */
function pending(files, change) {
  files.pending.add(change);
  const done = () => files.pending.delete(change);
  change.then(done, done);
  return change;
}

/**
 * The path a name gives (a leading "/" is allowed), or why it gives none.
 * @param {string} name
 * @returns {string}
 */
export function pathOf(name) {
  const path = name.replace(/^\/+/, "");
  if (!path || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${JSON.stringify(name)} does not name a file: give its path, as fs.readdir() lists it.`);
  }
  return path;
}

/** Whether bytes are a PDF: its header may come after up to 1 KB of anything. @param {ArrayBuffer} bytes */
export function isPdf(bytes) {
  return new TextDecoder("latin1").decode(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 1024))).includes("%PDF-");
}

/** A size as people read it. @param {number} bytes */
function mib(bytes) {
  return bytes >= MiB ? `${(bytes / MiB).toFixed(1).replace(/\.0$/, "")} MiB` : `${Math.ceil(bytes / 1024)} KiB`;
}

/** @param {string} name */
/**
 * A queued job's promise, which rejects at once when the signal aborts (Stop), even while the job still waits its turn.
 * @template T @param {Promise<T>} promise @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
function untilStopped(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new DOMException("Stopped", "AbortError"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const RENDER_MS = 20_000; // to read one fetched page in the reading frame

/** @param {string} name */
function callBudget(name) {
  return new Error(`One call can read at most ${mib(MAX_CALL_BYTES)} of files; ${name} would pass that. `
    + "Read fewer or smaller files in one call.");
}

/** @param {string} name @param {number} size */
function tooLargeToRead(name, size) {
  return new Error(`${name} is too large to read whole (${mib(size)}; at most ${mib(MAX_READ_BYTES)}). `
    + "Query a table with sql() instead.");
}

class Frame {
  /**
   * @param {string} src
   * @param {Promise<Record<string, unknown>>} hello sent with the port, once the frame has loaded
   * @param {(data: any) => void} onMessage what is not a reply, a ready or a pong
   */
  constructor(src, hello, onMessage) {
    /** @type {Map<number, {resolve: (data: any) => void, reject: (error: Error) => void}>} */
    this.waiting = new Map();
    this.next = 0;
    /** Why this frame is no longer used, once it is not. @type {string | null} */
    this.dead = null;
    this.pinged = 0;
    /** @type {ReturnType<typeof setInterval> | 0} */
    this.heartbeat = 0;
    /** Who waits for the next pong (see alive). @type {Set<() => void>} */
    this.probes = new Set();
    this.isReady = false;
    /** Whether silence is expected now (another frame of the same process is starting), so it is not counted. */
    this.excused = () => false;
    this.job = 0; // the call the database frame works for
    this.names = ""; // the database frame: the file names it allows, one per line
    /** The running call's ending, and what to do if the frame dies. @type {((data: any) => void) | null} */
    this.onDone = null;
    /** @type {((reason: string) => void) | null} */
    this.onDeath = null;
    const channel = new MessageChannel();
    this.port = channel.port1;
    /** @type {(value?: unknown) => void} */
    let ready = () => {};
    /** @type {(error: Error) => void} */
    let failed = () => {};
    this.ready = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    this.ready.catch(() => {}); // a frame dropped before anyone waited for it
    this.failed = failed;
    this.port.onmessage = ({ data }) => {
      if (this.dead || !data || typeof data !== "object") return;
      if (data.type === "pong") {
        this.pinged = 0;
        for (const probe of this.probes) probe();
        this.probes.clear();
      } else if (data.type === "ready") {
        this.isReady = true;
        ready();
      } else if (data.type === "failed") {
        this.destroy(String(data.error));
      } else if (data.type === "reply" && this.waiting.has(data.n)) {
        const waiter = this.waiting.get(data.n);
        this.waiting.delete(data.n);
        waiter?.resolve(data);
      } else {
        onMessage(data);
      }
    };
    this.iframe = document.createElement("iframe");
    this.iframe.setAttribute("sandbox", "allow-scripts");
    this.iframe.hidden = true;
    this.iframe.addEventListener("load", () => {
      hello.then((message) => {
        if (!this.dead) this.iframe.contentWindow?.postMessage({ ...message, type: "hello" }, "*", [channel.port2]);
      }, (/** @type {Error} */ error) => this.destroy(error.message));
    }, { once: true });
    this.iframe.src = src;
    document.body.append(this.iframe);
  }

  /** @param {Record<string, unknown>} message @param {Transferable[]} [transfer] buffers handed over, not copied */
  post(message, transfer = []) {
    if (!this.dead) this.port.postMessage(message, transfer);
  }

  /**
   * Send a message and wait for its reply.
   * @param {Record<string, unknown>} message
   * @param {Transferable[]} [transfer] buffers handed over rather than copied
   * @returns {Promise<any>}
   */
  request(message, transfer = []) {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const n = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(n, { resolve, reject });
      this.port.postMessage({ ...message, n }, transfer);
    });
  }

  /** Ping while a call uses the frame; silence for SILENCE_MS means it is gone. @param {boolean} on */
  watch(on) {
    if (on && (this.heartbeat || this.dead)) return; // already watched: never restart the clock
    clearInterval(this.heartbeat);
    this.heartbeat = 0;
    this.pinged = 0;
    if (!on) return;
    this.heartbeat = setInterval(() => {
      // Measured from the ping still unanswered, so a timer slowed down in a background tab is no false alarm.
      // While the database or PDF frame starts (in the same process, it holds the process for seconds: DuckDB and its
      // Excel extension), the code frame cannot answer: that silence is not counted.
      if (this.excused()) this.pinged = 0;
      else if (this.pinged && performance.now() - this.pinged > SILENCE_MS) this.destroy("stopped responding");
      else if (!this.pinged) {
        this.pinged = performance.now();
        this.post({ type: "ping" });
      }
    }, PING_MS);
  }

  /** Whether the frame answers a ping within `ms`. @param {number} ms @returns {Promise<boolean>} */
  alive(ms) {
    if (this.dead || !this.isReady) return Promise.resolve(false);
    return new Promise((resolve) => {
      const answered = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.probes.delete(answered);
        resolve(false);
      }, ms);
      this.probes.add(answered);
      this.post({ type: "ping" });
    });
  }

  /** Throw the frame away: whatever waits on it fails with `reason`. @param {string} reason */
  destroy(reason) {
    if (this.dead) return;
    this.dead = reason;
    this.watch(false);
    this.failed(new Error(reason));
    for (const waiter of this.waiting.values()) waiter.reject(new Error(reason));
    this.waiting.clear();
    this.port.close();
    this.iframe.remove();
    this.onDeath?.(reason);
  }
}

export class Sandbox {
  /**
   * @param {string} assets the URL of the versioned assets ("/assets/<version>")
   * @param {{deadlineMs?: number}} [options]
   */
  constructor(assets, { deadlineMs = DEADLINE_MS } = {}) {
    this.assets = assets;
    this.deadlineMs = deadlineMs;
    /** @type {Frame | null} */
    this.code = null;
    /** @type {Frame | null} */
    this.database = null;
    /** @type {Frame | null} */
    this.reader = null;
    /** The frame that lays out fetched web pages to read them (frames/render.html). @type {Frame | null} */
    this.renderer = null;
    /** @type {Promise<string> | null} */
    this.readableSource = null;
    /** How many frames are starting now (the code frame's silence meanwhile is not counted). */
    this.starting = 0;
    this.disposed = false;
    this.jobs = 0;
    /** The table files the database frame allows (it is replaced when one more is named). @type {Set<string>} */
    this.tableNames = new Set();
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    /** d3 and linkedom as text, fetched once, for the code frame. @type {Promise<Record<string, string>> | null} */
    this.libraries = null;
    /** The call that is running. @type {Active | null} */
    this.active = null;
  }

  /**
   * Run code, after any call before it has ended. Rejects with an AbortError if `signal` aborts (Stop): the
   * worker is ended at once and nothing is reported.
   * @param {string} code
   * @param {AbortSignal} [signal]
   * @param {{drive?: Drive | null, files?: FileActivity, net?: Net | null}} [options] drive: the session's files; files:
   *   where to record what the call does with files and the web (the caller keeps it, so what was done before a Stop
   *   is known); net: the web, through the relay (none: fetch() fails)
   * @returns {Promise<RunOutcome>}
   */
  run(code, signal, { drive = null, files = emptyActivity(), net = null } = {}) {
    const turn = this.queue.then(() => {
      signal?.throwIfAborted(); // stopped while it waited (another session's call ran): it never starts
      // import("https://…") of the code loads through the relay: __import (frames/netshim.js, scan.js); an import
      // declaration, as at the top of a module, becomes such a call first
      const own = /** @type {(code: string) => string} */ (/** @type {any} */ (globalThis).__rewriteImports)(importCalls(code));
      return this.#job({ type: "run", code: own }, signal, drive, 0, files, net);
    });
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /** A frame starting: until it is ready (or failed), the code frame's silence is not counted. @param {Frame} frame */
  #starts(frame) {
    this.starting++;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      this.starting--;
    };
    const timer = setTimeout(done, 20_000); // a frame that never gets ready excuses no more silence than this
    frame.ready.then(done, done);
  }

  /** Throw the frames away (signing out): nothing of this person's stays in the page, and nothing starts again. */
  dispose() {
    this.disposed = true;
    this.code?.destroy("closed");
    this.database?.destroy("closed");
    this.reader?.destroy("closed");
    this.renderer?.destroy("closed");
  }

  /**
   * The stylesheets a fetched page links to (absolute web addresses, a few at most), found in the reading frame.
   * @param {string} html @param {string} url @param {AbortSignal} [signal]
   * @returns {Promise<string[]>}
   */
  async stylesheets(html, url, signal) {
    const reply = await this.#rendered({ type: "links", html, url }, signal);
    return Array.isArray(reply.links) ? reply.links.filter((link) => typeof link === "string") : [];
  }

  /** The reading frame, made when first needed and kept warm; laid out, out of sight. */
  #renderer() {
    if (!this.renderer || this.renderer.dead) {
      const frame = new Frame(`${this.assets}/frames/render.html`, Promise.resolve({}), () => {});
      frame.iframe.hidden = false; // a page is judged as it would be seen, so it must be laid out
      frame.iframe.style.cssText = "position:fixed;left:-20000px;top:0;width:1280px;height:2000px;border:0;"
        + "visibility:hidden;pointer-events:none";
      frame.iframe.setAttribute("aria-hidden", "true");
      frame.iframe.tabIndex = -1;
      this.renderer = frame;
    }
    return this.renderer;
  }

  /**
   * Ask the reading frame, within RENDER_MS and until Stop; a frame that does not answer in time is replaced.
   * @param {Record<string, unknown>} message @param {AbortSignal | undefined} signal
   */
  async #rendered(message, signal) {
    signal?.throwIfAborted();
    const frame = this.#renderer();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {() => void} */
    let onAbort = () => {};
    const over = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The page took too long to read.")), RENDER_MS);
      onAbort = () => reject(signal?.reason ?? new DOMException("Stopped", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([frame.ready, over]);
      const reply = await Promise.race([frame.request(message), over]);
      if (typeof reply.error === "string") throw new Error(reply.error);
      return reply;
    } catch (error) {
      if (signal?.aborted || /too long/.test(String(error))) frame.destroy("stopped"); // the work there goes with it
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** The page reader (core/readable.js) as text, for the reading frame. */
  #readable() {
    this.readableSource ??= fetch(`${this.assets}/js/core/readable.js`).then((response) => {
      if (!response.ok) throw new Error("could not load the page reader");
      return response.text();
    });
    this.readableSource.catch(() => {
      this.readableSource = null;
    });
    return this.readableSource;
  }

  #libraries() {
    const text = (/** @type {string} */ path) => fetch(`${this.assets}/vendor/${path}`).then((response) => {
      if (!response.ok) throw new Error(`could not load ${path}`);
      return response.text();
    });
    const own = (/** @type {string} */ path) => fetch(`${this.assets}/${path}`).then((response) => {
      if (!response.ok) throw new Error(`could not load ${path}`);
      return response.text();
    });
    this.libraries ??= Promise.all([text("d3/d3.min.js"), text("linkedom/worker.js"), own("js/core/readable.js"),
      own("frames/scan.js"), own("frames/netshim.js")])
      .then(([d3, linkedom, readable, scan, net]) => ({ d3, linkedom, readable, net: `${scan}\n${net}` }));
    this.libraries.catch(() => {
      this.libraries = null; // try again with the next frame
    });
    return this.libraries;
  }

  /**
   * @param {Work} work
   * @param {AbortSignal | undefined} signal
   * @param {Drive | null} drive
   * @param {number} spentMs
   * @param {FileActivity} [files]
   * @param {Net | null} [net]
   * @returns {Promise<RunOutcome>}
   */
  #job(work, signal, drive, spentMs, files = emptyActivity(), net = null) {
    signal?.throwIfAborted();
    const job = ++this.jobs;
    const started = performance.now();
    if (!this.code || this.code.dead) {
      this.code = new Frame(`${this.assets}/frames/code.html`, this.#libraries(), (data) => this.#heard(data));
      this.code.excused = () => this.starting > 0;
    }
    const frame = this.code;
    let usedDatabase = false;
    /** @type {Active} */
    const active = { job, queries: new Set(), reads: new Set(), asks: new Set(), used: () => { usedDatabase = true; },
      drive, files, net, netCount: 0, listed: null, over: new AbortController(), cache: new Map(),
      fetched: 0, sql: new Map(), sqlBytes: 0, sqlCharged: new Map(), sqlTurn: Promise.resolve(),
      sent: new Set(), registered: new Set(), stale: false, writes: 0, written: 0 };
    this.active = active;

    return new Promise((resolve, reject) => {
      let over = false;
      /** @type {ReturnType<typeof setTimeout> | 0} */
      let grace = 0;
      const seconds = Math.round(this.deadlineMs / 1000);
      const timer = setTimeout(() => cancel(work.type === "read" ? `Reading the page took longer than ${seconds} s.`
        : `The code was stopped after ${seconds} s, its time limit. Make it do less, or work on less data at once.`),
      Math.max(0, this.deadlineMs - spentMs));

      /** @param {(() => void)} settle */
      const close = async (settle) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener("abort", stop);
        frame.watch(false);
        frame.onDone = null;
        frame.onDeath = null;
        this.active = null;
        active.over.abort(); // files still on their way belong to no one now
        this.#tidyReader(active.reads.size > 0);
        await this.#tidy(job, usedDatabase, active.queries.size > 0);
        settle();
      };
      const took = () => Math.round((performance.now() - started) / 10) / 100;
      /** @param {Omit<RunOutcome, "seconds">} outcome */
      const finish = (outcome) => void close(() => resolve({ ...outcome, seconds: took(),
        files })); // the call's own record: a change still on its way joins it when answered
      /** The job itself drops its frame: this is not a crash, so it says what happened. @param {string} why */
      const drop = (why) => {
        frame.onDeath = null;
        frame.destroy(why);
      };

      /** Deadline: ask the frame to end the worker; whatever it printed until then still counts. @param {string} why */
      const cancel = (why) => {
        if (over) return;
        if (!frame.isReady) {
          drop("did not start");
          finish({ status: "error", error: "The code runner did not start. Try again." });
          return;
        }
        frame.onDone = (data) => finish({ status: "error", error: why, console: String(data.console || "") });
        frame.post({ type: "cancel", job });
        grace = setTimeout(() => {
          drop("did not stop in time");
          finish({ status: "error", error: why });
        }, GRACE_MS);
      };
      // Stop: the worker ends now, nothing is reported. A frame that was still starting is not waited for.
      const stop = () => {
        if (!frame.isReady) drop("stopped before it started");
        else frame.post({ type: "cancel", job });
        void close(() => reject(signal?.reason ?? new DOMException("Stopped", "AbortError")));
      };
      signal?.addEventListener("abort", stop, { once: true });

      frame.onDeath = async () => {
        // The other frames may have shared the frame's process (Chrome puts frames of one site together), and so
        // its end: one that does not answer goes too, before the next call could send it work.
        await Promise.all([this.database, this.reader].map(async (other) => {
          if (other && !other.dead && !(await other.alive(1000))) other.destroy("stopped responding");
        }));
        finish({ status: "error", error: work.type === "read" ? "Reading the page stopped responding, so it was ended."
          : "The code stopped responding and was ended. Try again with less data or a simpler approach." });
      };
      frame.onDone = (data) => {
        /** @type {Omit<RunOutcome, "seconds">} */
        const outcome = { status: typeof data.error === "string" ? "error" : "ok" };
        if (typeof data.value === "string") outcome.value = data.value; // "" too: the code did return it
        for (const key of /** @type {const} */ (["svg", "error", "console"])) {
          if (typeof data[key] === "string" && data[key]) outcome[key] = data[key];
        }
        if (typeof data.svgChars === "number") outcome.svgChars = data.svgChars;
        if (data.read && typeof data.read === "object") {
          outcome.read = { title: String(data.read.title ?? ""), text: String(data.read.text ?? ""),
            chars: Number(data.read.chars) || 0 };
        }
        finish(outcome);
      };
      frame.ready.then(() => {
        if (over) return;
        frame.watch(true);
        frame.post({ ...work, job });
      }, () => {}); // a frame that failed to start: onDeath has said so, or the deadline will
    });
  }

  /** A message from the code frame that is not a reply: the call's result, or a request from its code. @param {any} data */
  #heard(data) {
    const frame = this.code;
    const active = this.active;
    if (!frame || !active || data.job !== active.job) return; // not the call that is running: dropped
    if (data.type === "done") {
      frame.onDone?.(data);
    } else if (data.type === "ask" && Number.isInteger(data.n) && !active.asks.has(data.n)) {
      // fs, sql and pdf: at most MAX_OPEN_ASKS waiting at once; web requests wait their turn instead (net.js)
      const web = data.op === "net";
      if (!web && active.asks.size - (active.webOpen ?? 0) >= MAX_OPEN_ASKS) {
        frame.post({ type: "answer", job: active.job, n: data.n,
          error: `At most ${MAX_OPEN_ASKS} requests (fs, sql, pdf) can wait at once: await some before asking for more.` });
        return;
      }
      active.asks.add(data.n);
      if (web) active.webOpen = (active.webOpen ?? 0) + 1;
      void this.#answer(frame, active, data).finally(() => {
        active.asks.delete(data.n);
        if (web) active.webOpen = (active.webOpen ?? 1) - 1;
      });
    }
  }

  /**
   * @param {Frame} frame
   * @param {Active} active
   * @param {{n: number, op: string, args: any}} data
   */
  async #answer(frame, active, { n, op, args }) {
    /** @type {{value?: unknown, error?: string}} */
    let answer;
    try {
      if (op === "readdir") answer = { value: await this.#readdir(active, args?.name) };
      else if (op === "readFile") answer = { value: await this.#readFile(active, String(args?.name)) };
      else if (op === "net") answer = { value: await this.#net(active, args) };
      else if (op === "writeFile") {
        answer = { value: await this.#writeFile(active, String(args?.name), args?.bytes) };
      }
      else if (op === "sql") {
        active.queries.add(n);
        try {
          const files = Array.isArray(args?.files) ? args.files.map(String) : null;
          answer = { value: await this.#sql(active, String(args?.query), files) };
        } finally {
          active.queries.delete(n);
        }
      } else if (op === "pdf") {
        active.reads.add(n); // before any wait: a call that ends meanwhile finds the read and ends it
        try {
          answer = { value: await this.#pdf(active, String(args?.name)) };
        } finally {
          active.reads.delete(n);
        }
      } else answer = { error: "Unknown request." };
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    const transfer = answer.value instanceof Uint8Array ? [answer.value.buffer]
      : /** @type {any} */ (answer.value)?.bytes instanceof ArrayBuffer ? [/** @type {any} */ (answer.value).bytes] : []; // made for this answer
    if (this.active === active) frame.post({ type: "answer", job: active.job, n, ...answer }, transfer);
  }

  /** The drive, or why there is none. @param {Active} active */
  #drive(active) {
    if (!active.drive) throw new Error("The files cannot be reached here.");
    return active.drive;
  }

  /**
   * A web request of the code (its fetch()), through the relay while the web is on; at most MAX_NET in a call.
   * @param {Active} active @param {any} args
   */
  async #net(active, args) {
    if (!active.net) throw new Error("The web cannot be reached here.");
    if (active.netCount >= MAX_NET) throw new Error(`One call can make at most ${MAX_NET} web requests.`);
    active.netCount++;
    let headers = {};
    try {
      headers = JSON.parse(String(args?.headers ?? "{}"));
    } catch { /* none */ }
    const method = String(args?.method || "GET");
    try {
      const got = await active.net({ url: String(args?.url), method, headers,
        body: args?.bytes instanceof ArrayBuffer ? args.bytes : null }, active.over.signal);
      active.files.web.push(`${method} ${got.url} ${got.status}`);
      return got;
    } catch (error) {
      active.files.web.push(`${method} ${String(args?.url)} failed`);
      throw error;
    }
  }

  /**
   * Note what the call did with a file.
   * @param {Active} active @param {"read" | "written"} kind @param {string} path
   */
  #did(active, kind, path) {
    const list = active.files[kind];
    if (!list.includes(path)) list.push(path);
  }

  /**
   * A file's bytes for this call, fetched once per call and counted once against the call's budget. One larger than `max` (what its use allows) or than what is left of the budget is not
   * fetched; `tooLarge` says why for the first.
   * @param {Active} active
   * @param {string} name
   * @param {number} max
   * @param {(size: number) => Error} tooLarge
   * @returns {Promise<ArrayBuffer>}
   */
  async #bytes(active, name, max, tooLarge) {
    const path = pathOf(name);
    let bytes = active.cache.get(path);
    if (!bytes) {
      const left = MAX_CALL_BYTES - active.fetched;
      const cap = Math.min(max, left);
      if (cap <= 0) throw callBudget(name);
      const drive = this.#drive(active);
      active.fetched += cap; // set aside before it comes, so reads at once never pass the budget together
      bytes = drive.fetch(path, cap).then((got) => {
        active.fetched += got.byteLength - cap;
        this.#did(active, "read", path);
        return got;
      }, (/** @type {any} */ error) => {
        active.fetched -= cap; // not read: it costs nothing, and a later read tries again
        active.cache.delete(path);
        if (active.over.signal.aborted) throw new Error("The call has ended.");
        if (error instanceof RangeError && typeof (/** @type {any} */ (error).size) === "number") {
          const size = /** @type {any} */ (error).size;
          throw size > max ? tooLarge(size) : callBudget(name);
        }
        throw new Error(`${name} could not be read${error?.message ? `: ${error.message}` : "."}`);
      });
      active.cache.set(path, bytes);
    }
    return bytes;
  }

  /**
   * The paths of the session's files (those under a folder, if one is named); listed once per call.
   * @param {Active} active
   * @param {unknown} folder
   * @returns {Promise<string[]>}
   */
  async #readdir(active, folder) {
    const name = typeof folder === "string" ? folder.replace(/^\/+|\/+$/g, "") : "";
    const drive = this.#drive(active);
    active.listed ??= drive.list().then((files) => files.map((file) => file.path), (/** @type {any} */ error) => {
      active.listed = null;
      throw new Error(`The files could not be listed${error?.message ? `: ${error.message}` : "."}`);
    });
    const paths = await active.listed;
    return paths.filter((path) => !name || path === name || path.startsWith(`${name}/`));
  }

  /**
   * Save what the code wrote: a new file, or a new version of the one at that path. Within the call's limits; none
   * starts once the call has ended, and one already sent lands even if the call ends meanwhile.
   * @param {Active} active
   * @param {string} name
   * @param {unknown} bytes
   */
  async #writeFile(active, name, bytes) {
    if (!(bytes instanceof ArrayBuffer)) throw new Error("fs.writeFile takes a string, a Uint8Array or an ArrayBuffer.");
    const path = pathOf(name);
    const drive = this.#drive(active);
    if (active.writes >= MAX_WRITES) throw new Error(`One call can write at most ${MAX_WRITES} files.`);
    if (active.written + bytes.byteLength > MAX_WRITE_BYTES) {
      throw new Error(`One call can write at most ${mib(MAX_WRITE_BYTES)} in all.`);
    }
    if (this.active !== active) throw new Error("The call has ended.");
    active.writes++;
    active.written += bytes.byteLength;
    let got;
    try {
      got = await pending(active.files, drive.write(path, bytes));
    } catch (/** @type {any} */ error) {
      throw new Error(`${path} could not be written${error?.message ? `: ${error.message}` : "."}`);
    }
    active.cache.set(got, Promise.resolve(bytes)); // readable by the rest of this call as it is now
    this.#forgetTable(active, got, false); // a query from here on reads it as it is now
    this.#did(active, "written", got);
    void active.listed?.then((paths) => {
      if (!paths.includes(got)) paths.unshift(got); // a listing read in this call learns of it
    }, () => {});
    return got;
  }

  /**
   * A PDF as HTML, read by digpdf in the PDF frame, which is started on the first read and kept warm.
   * @param {Active} active
   * @param {string} name
   * @returns {Promise<{html: string, notes: string[]}>}
   */
  async #pdf(active, name) {
    const bytes = await this.#bytes(active, name, MAX_PDF_BYTES,
      (size) => new Error(`${name} is too large to read (${mib(size)}; at most ${mib(MAX_PDF_BYTES)}).`));
    if (this.active !== active) throw new Error("The call has ended."); // no frame is started for an ended call
    if (bytes.byteLength > MAX_PDF_BYTES) throw new Error(`${name} is too large to read (${mib(bytes.byteLength)}).`);
    const reader = await this.#reader();
    if (this.active !== active || reader.dead) throw new Error("The call has ended.");
    const copy = bytes.slice(0);
    const reply = await this.#ask(reader, { type: "pdf", name, bytes: copy }, [copy]);
    if (this.active !== active) throw new Error("The call has ended.");
    return { html: String(reply.html), notes: Array.isArray(reply.notes) ? reply.notes.map(String) : [] };
  }

  /**
   * A web page read_url fetched, as text. HTML is laid out in the reading frame with the stylesheets it linked
   * (css, fetched through the relay), and what a person would not see is taken out, counted and handed back apart
   * (hiddenTexts: for the person, never the model). A PDF is first turned into HTML by the PDF frame, its hidden
   * text removed and counted, and read in the code frame (core/readable.js). It takes its turn after any call,
   * as a call does, and Stop (the signal) ends it at once.
   * @param {{html?: string, pdf?: ArrayBuffer, url: string, css?: {url: string, css: string}[]}} page
   *   css: each stylesheet fetched, by the address the page linked it at
   * @param {AbortSignal} [signal]
   * @returns {Promise<ReadPage & {hidden: number, hiddenTexts?: {text: string, kind: string}[]}>}
   */
  readPage(page, signal) {
    const turn = this.queue.then(() => this.#readPage(page, signal));
    this.queue = turn.catch(() => {});
    return turn;
  }

  /**
   * Page n (from 1) of a PDF, or the box "x0,y0,x1,y1" of it on digpdf's 0-1000 grid, drawn by digpdf as PNG (2 pixels
   * per point; a box gets up to 2000 pixels on its long side). It takes its turn after any call, as a call does.
   * @param {ArrayBuffer} pdf @param {string} name @param {number} page @param {string | null} box
   * @param {AbortSignal} [signal]
   * @returns {Promise<ArrayBuffer>}
   */
  pdfImage(pdf, name, page, box, signal) {
    const turn = this.queue.then(() => signal?.throwIfAborted()).then(() => this.#onReader(async ({ reader }) => {
      const frame = await reader();
      if (!frame) throw new DOMException("Stopped", "AbortError");
      const copy = pdf.slice(0);
      const reply = await this.#ask(frame, { type: "image", name, bytes: copy, page, box }, [copy]);
      if (!(reply.png instanceof ArrayBuffer)) throw new Error("digpdf drew nothing.");
      return reply.png;
    }, signal, 0));
    this.queue = turn.catch(() => {});
    return untilStopped(turn, signal);
  }

  /** @param {{html?: string, pdf?: ArrayBuffer, url: string, css?: {url: string, css: string}[]}} page @param {AbortSignal | undefined} signal */
  async #readPage({ html = "", pdf, url, css = [] }, signal) {
    signal?.throwIfAborted();
    const started = performance.now();
    let hidden = 0;
    if (pdf) {
      const read = await this.#onReader(async ({ reader }) => {
        const frame = await reader();
        if (!frame) throw new DOMException("Stopped", "AbortError");
        const copy = pdf.slice(0);
        const reply = await this.#ask(frame, { type: "pdf", name: "page.pdf", bytes: copy }, [copy]);
        return { html: String(reply.html), hidden: Number(reply.hidden) || 0 };
      }, signal, 0);
      ({ html, hidden } = read);
    }
    // The PDF's reading is part of the page's time.
    const outcome = await this.#job({ type: "read", html, url }, signal, null, performance.now() - started);
    if (outcome.status !== "ok" || !outcome.read) throw new Error(outcome.error ?? "The page could not be read.");
    return { ...outcome.read, hidden };
  }

  /**
   * Work on the PDF frame outside a call (a preview of hidden text, a fetched PDF): the frame is the work's from
   * the moment it asks for it (no call runs meanwhile), so when time runs out or the signal aborts, the frame
   * goes with it, started or not: digpdf cannot be interrupted, and its answer would belong to no one. Work that
   * was stopped touches nothing after its next wait; its downloads are called off with it (`signal`).
   * @template T
   * @param {(turn: {stopped: () => boolean, reader: () => Promise<Frame | null>, signal: AbortSignal}) => Promise<T>} work
   * @param {AbortSignal | undefined} signal
   * @param {number} spentMs time already spent: the work's deadline is shorter
   * @returns {Promise<T>}
   */
  async #onReader(work, signal, spentMs) {
    let stopped = false;
    let usesReader = false;
    /** @type {(error: Error) => void} */
    let fail = () => {};
    /** @type {Promise<never>} */
    const over = new Promise((_, reject) => { fail = reject; });
    const halt = new AbortController();
    /** @param {Error} error */
    const stop = (error) => {
      stopped = true;
      halt.abort();
      if (usesReader) this.reader?.destroy(error.message);
      fail(error);
    };
    const timer = setTimeout(() => stop(new Error("PDF reader timed out.")),
      Math.max(0, this.deadlineMs - spentMs));
    const leave = () => stop(new DOMException("The session was closed.", "AbortError"));
    signal?.addEventListener("abort", leave, { once: true });
    const reader = async () => {
      usesReader = true;
      const frame = await this.#reader();
      return stopped || frame.dead ? null : frame;
    };
    try {
      return await Promise.race([work({ stopped: () => stopped, reader, signal: halt.signal }), over]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", leave);
      if (usesReader) this.reader?.watch(false); // no call runs meanwhile: this was the frame's only work
    }
  }

  /** The PDF frame, started on the first read and kept warm. @returns {Promise<Frame>} */
  async #reader() {
    if (this.disposed) throw new Error("The PDF reader is closed.");
    if (!this.reader || this.reader.dead) {
      this.reader = new Frame(`${this.assets}/frames/pdf.html`, Promise.resolve({}), () => {});
      this.#starts(this.reader);
    }
    const reader = this.reader;
    await reader.ready.catch((/** @type {Error} */ error) => {
      throw new Error(`The PDF reader could not start: ${error.message}`);
    });
    return reader;
  }

  /**
   * One request to the PDF frame, watched while it runs.
   * @param {Frame} reader
   * @param {Record<string, unknown>} message
   * @param {Transferable[]} [transfer]
   */
  async #ask(reader, message, transfer) {
    reader.watch(true);
    const reply = await reader.request(message, transfer).catch((/** @type {Error} */ error) => {
      throw new Error(`The PDF reader ${error.message}; the next read starts a fresh one.`);
    });
    if (typeof reply.error === "string") throw new Error(reply.error);
    return reply;
  }

  /**
   * CSV and other text as a string; anything else (Excel, a PDF, a picture) as bytes.
   * @param {Active} active
   * @param {string} name
   */
  async #readFile(active, name) {
    const bytes = await this.#bytes(active, name, MAX_READ_BYTES, (size) => tooLargeToRead(name, size));
    if (bytes.byteLength > MAX_READ_BYTES) throw tooLargeToRead(name, bytes.byteLength);
    return TEXT.test(name) ? new TextDecoder().decode(bytes) : new Uint8Array(bytes.slice(0));
  }

  /**
   * A file the call's queries may have read changed (replaced, or refused as changed or gone): the names they gave
   * it are dropped (a gone one is not sent again), and a database that holds it is marked to be replaced when the
   * next query starts (never under a query that runs now; that query sends the call's files to a fresh one, this
   * file as it is now), since a frame never registers a name twice. A change answered after the call ended touches
   * nothing: the frame may be another call's by then.
   * @param {Active} active @param {string} path @param {boolean} gone
   */
  #forgetTable(active, path, gone) {
    if (this.active !== active) return;
    const same = (/** @type {string} */ name) => {
      try {
        return pathOf(name) === path;
      } catch {
        return false;
      }
    };
    // Held for a query (one may be on its way to the frame with these bytes now) or in the frame: either way, the
    // next query starts on a fresh frame.
    if ([...active.sql.keys(), ...active.sent].some(same)) active.stale = true;
    for (const name of [...active.sql.keys()]) if (same(name)) active.sql.delete(name);
    if (gone) for (const name of [...active.registered]) if (same(name)) active.registered.delete(name);
  }

  /**
   * The bytes of the table files a query names, fetched once per call, one after another, each within what is
   * left of the call's SQL budget (a file counted once, however it is named), and checked: a PDF is never handed
   * to DuckDB (it still counts against the call's fetches).
   * @param {Active} active
   * @param {string[]} names as the query names them
   * @returns {Promise<ArrayBuffer[]>}
   */
  async #tableBytes(active, names) {
    /** @type {Promise<ArrayBuffer>[]} */
    const got = []; // this query's own: a change meanwhile may drop the call's entry, never these
    for (const name of names) {
      const held = active.sql.get(name);
      if (held) {
        got.push(held);
        continue;
      }
      const key = pathOf(name);
      const paid = active.sqlCharged.get(key) ?? 0; // what this file (under any name, at any version) was charged
      const cap = MAX_SQL_BYTES - active.sqlBytes + paid;
      const tooMuch = () => new Error(`sql() can use at most ${mib(MAX_SQL_BYTES)} of files in one call; ${name} `
        + "would pass that.");
      if (cap <= 0) throw tooMuch();
      const bytes = this.#bytes(active, name, cap, tooMuch).then((got) => {
        if (isPdf(got)) throw new Error(`${name} is a PDF, not a table: read it with pdf.html().`);
        return got;
      });
      active.sql.set(name, bytes);
      got.push(bytes);
      try {
        const size = (await bytes).byteLength;
        // Charged by its size now (also one the call held already, or a larger version after a write).
        if (size > paid) {
          if (active.sqlBytes + size - paid > MAX_SQL_BYTES) throw tooMuch();
          active.sqlBytes += size - paid;
          active.sqlCharged.set(key, size);
        }
      } catch (error) {
        if (active.sql.get(name) === bytes) active.sql.delete(name);
        throw error;
      }
    }
    return Promise.all(got);
  }

  /**
   * A query in the database frame, over the files it names. One query of a call at a
   * time: each may replace the frame and spend the budget.
   * @param {Active} active
   * @param {string} query
   * @param {string[] | null} files
   */
  #sql(active, query, files) {
    const turn = active.sqlTurn.then(() => this.#query(active, query, files));
    active.sqlTurn = turn.catch(() => {});
    return turn;
  }

  /**
   * The frame allows every table file a query of this page has named (it is replaced, and the
   * call's files sent to it again, when one more is named, once that file's bytes are in hand); only the files a
   * query of this call named are registered in it. Each goes to the frame once per call, with the first query that
   * needs it.
   * @param {Active} active
   * @param {string} query
   * @param {string[] | null} files
   */
  async #query(active, query, files) {
    if (this.active !== active) throw new Error("The call has ended.");
    if (active.stale) { // a file it holds changed: no query runs now (they take turns), so it goes here
      active.stale = false;
      active.sent.clear();
      if (this.database && !this.database.dead) this.database.destroy("a file it held changed");
    }
    // Without files, the table files the query names in quotes ('data.csv', 'report/sales.xlsx') are its files.
    const named = [...query.matchAll(/'([^']+\.(?:csv|tsv|xlsx))'/gi)].map((m) => m[1]);
    const wanted = [...new Set(files ?? named)];
    for (const name of wanted) {
      pathOf(name); // a path of the session's files
      if (!TABLE.test(name)) throw new Error(`${JSON.stringify(name)} is not a table file (CSV, TSV or Excel).`);
    }
    const needed = [...new Set([...wanted, ...active.registered])];
    const bytes = await this.#tableBytes(active, needed); // before the frame changes for them
    if (this.active !== active) throw new Error("The call has ended.");
    const fresh = needed.filter((name) => !this.tableNames.has(name));
    if (fresh.length) {
      if (this.tableNames.size + fresh.length > MAX_TABLE_NAMES) {
        this.tableNames = new Set(needed); // start over with what this call needs
      }
      for (const name of fresh) this.tableNames.add(name);
    }
    const names = [...this.tableNames].join("\n");
    if (this.database && !this.database.dead && this.database.names !== names) {
      this.database.destroy("its files changed"); // its allowed paths are locked when it starts
    }
    if (!this.database || this.database.dead) {
      this.database = new Frame(`${this.assets}/frames/duckdb.html`,
        Promise.resolve({ names: names.split("\n") }), () => {});
      this.database.names = names;
      this.#starts(this.database);
      active.sent.clear(); // a frame made during the call has none of its files: they go to it again
    }
    const database = this.database;
    active.used(); // from here on the call has the database: a stop while it starts replaces it
    await database.ready.catch((/** @type {Error} */ error) => {
      throw new Error(`The database could not start: ${error.message}`);
    });
    if (this.active !== active || database.dead) throw new Error("The call has ended.");
    /** @type {Record<string, ArrayBuffer>} */
    const given = {};
    needed.forEach((name, i) => {
      if (active.sent.has(name)) return; // an earlier query of this call brought it
      active.sent.add(name);
      active.registered.add(name);
      given[name] = bytes[i].slice(0);
    });
    database.watch(true);
    const reply = await database.request({ type: "sql", job: active.job, query, files: given }, Object.values(given))
      .catch((/** @type {Error} */ error) => ({ error: `The database ${error.message}; the next query starts a fresh one.` }));
    if (typeof reply.error === "string") {
      // The files may not have been registered: a later query of the call sends them again (the frame skips
      // the ones it has).
      for (const name of Object.keys(given)) active.sent.delete(name);
      throw new Error(reply.error);
    }
    return reply.rows;
  }

  /**
   * After a call: the PDF frame rests, or is replaced if a read is still under way (digpdf cannot be
   * interrupted, and its answer would belong to no one).
   * @param {boolean} busy
   */
  #tidyReader(busy) {
    const reader = this.reader;
    if (!reader || reader.dead) return;
    reader.watch(false);
    if (busy) reader.destroy("a PDF was still being read");
  }

  /**
   * After a call: the database forgets the call's files and connection, or is replaced if it cannot (a query
   * still running, objects left behind, no answer).
   * @param {number} job
   * @param {boolean} used whether the call ran SQL
   * @param {boolean} busy whether a query was still running
   */
  async #tidy(job, used, busy) {
    const database = this.database;
    if (!used || !database || database.dead) return;
    database.watch(false);
    if (busy) {
      database.destroy("a query was still running");
      return;
    }
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ clean: false }), GRACE_MS));
    const reply = await Promise.race([database.request({ type: "end", job }).catch(() => ({ clean: false })), timeout]);
    if (!(/** @type {{clean?: boolean}} */ (reply).clean)) database.destroy("left objects behind");
  }
}
