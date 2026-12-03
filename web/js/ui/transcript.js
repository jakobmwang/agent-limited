// @ts-check
/**
 * The conversation: saved messages, the reply being written, and what went wrong if something did.
 * Saved messages are drawn once and kept (keyed by id); the live reply is redrawn at most once per animation
 * frame, and less often when a long reply makes drawing it slow. The view follows the newest text only while
 * the reader is at the bottom: scrolling up to read stops it, and a "Jump to latest" button appears. Folded
 * parts (reasoning, tool calls) that the reader opened stay open while the reply is redrawn and after it is
 * saved. Reasoning watched live says how long it took ("Thought for 3 s"); from history it just says "Thought".
 *
 * A tool call is a card that follows the call's real life in this browser: being written, waiting, running,
 * done (with its time), failed or stopped. Its code and output are folded; a chart it returned is shown below
 * the fold as an image (an SVG in an <img> runs no script and loads nothing), live and after a reload. What a
 * call did with the session's files (read or wrote a file) is listed on its card, each file a button that opens it; a
 * file a call wrote gets a line with Run or Show.
 */

import { hostOf, parseFetch } from "../core/fetched.js";
import { parseResult } from "../core/runjs.js";
import { copyText, el, icon } from "./dom.js";
import { renderMarkdown } from "./markdown-view.js";
import { text } from "./strings.js";

/**
 * @typedef {import("../core/session.js").SessionState} SessionState
 * @typedef {import("../core/session.js").Message} Message
 * @typedef {import("../core/session.js").AssistantMessage} AssistantMessage
 * @typedef {import("../core/session.js").ToolView} ToolView
 */

const AT_BOTTOM_PX = 48;

/**
 * What the person can do from the transcript: open a file of the session, edit their last message, have the last
 * answer written again.
 * @typedef {{openFile?: (file: {path: string}) => void, editMessage?: (id: string) => void, retry?: () => void,
 *            runs?: () => boolean, system?: () => {prompt: string, tools: string[]}}} Actions
 *   runs: whether the session's HTML files run (Unlimited), or are shown as pages; system: the instructions and the tools
 *   (each "name: description") the agent gets at every step, shown first in the session
 * @typedef {{actions: Actions | null}} View
 */

export class TranscriptView {
  /**
   * @param {HTMLElement} scroller the element that scrolls (the transcript's container)
   * @param {Actions} [actions]
   */
  constructor(scroller, actions) {
    this.scroller = scroller;
    this.element = el("div", { class: "transcript" });
    /** @type {View} */
    this.view = { actions: actions ?? null };
    /** @type {Map<string, {node: HTMLElement, key: string}>} */
    this.saved = new Map();
    /** @type {HTMLElement | null} */
    this.liveNode = null;
    this.liveKey = "";
    this.liveIndex = 0;
    this.frame = 0;
    /** @type {ReturnType<typeof setTimeout> | 0} */
    this.timer = 0;
    this.lastDraw = 0;
    this.drawCost = 0;
    this.stick = true;
    /** Keys of the folded parts the reader has opened (see foldKey). @type {Set<string>} */
    this.opened = new Set();
    /** Seconds of reasoning watched live, by the reply's place in the transcript. @type {Map<number, number>} */
    this.thought = new Map();
    this.thinkingSince = 0;
    this.jump = el("button", { type: "button", class: "jump" }, icon("down"), el("span", {}, text.jumpToLatest));
    this.jump.hidden = true;
    this.jump.addEventListener("click", () => this.stickToBottom());
    // Where the reader clicked a fold's summary: the fold opens from there, downward.
    /** @type {{node: Element, top: number} | null} */
    this.clicked = null;
    this.element.addEventListener("click", (event) => {
      const summary = event.target instanceof Element ? event.target.closest("summary") : null;
      this.clicked = summary ? { node: summary, top: summary.getBoundingClientRect().top } : null;
    }, true);
    this.element.addEventListener("toggle", (event) => {
      const details = /** @type {HTMLDetailsElement} */ (event.target);
      const key = details.dataset.fold;
      if (key && details.open) this.opened.add(key);
      else if (key) this.opened.delete(key);
      // The reader opened something: the view stops following at once, and what was clicked stays where it was on
      // the screen, so the fold opens downward. Closed: it follows again only from the bottom.
      const clicked = this.clicked && details.contains(this.clicked.node) ? this.clicked : null;
      this.clicked = null;
      if (clicked) scroller.scrollTop += clicked.node.getBoundingClientRect().top - clicked.top;
      if (details.open) this.stick = false;
      else this.stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < AT_BOTTOM_PX;
      this.#showJump();
    }, true); // toggle does not bubble: listen on the way down
    // A chart gets its height once it has loaded: keep following the newest text.
    this.element.addEventListener("load", () => this.#follow(), true);
    let lastTop = scroller.scrollTop;
    scroller.addEventListener("scroll", () => {
      const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      // the reader moved up (however little): the view stops following; at the bottom again, it follows
      if (scroller.scrollTop < lastTop - 1) this.stick = false;
      else if (gap < AT_BOTTOM_PX) this.stick = true;
      lastTop = scroller.scrollTop;
      this.#showJump();
    }, { passive: true });
  }

  /**
   * @param {SessionState | null} state
   * @param {"all" | "live"} change
   */
  update(state, change) {
    if (change === "live" && state?.run) {
      if (state.run.saved) return; // a replay of what is already on screen
      this.#scheduleLive(state);
      return;
    }
    this.#drawAll(state);
  }

  /**
   * Draw every message anew (none kept as drawn): what they show changed without them (the session's level or sites,
   * which decide whether a refused call offers Allow).
   * @param {SessionState | null} state
   */
  refresh(state) {
    this.saved.clear();
    this.#drawAll(state);
  }

  /** Another session is opened: what was unfolded or timed in this one does not carry over. */
  forget() {
    this.opened.clear();
    this.thought.clear();
    this.thinkingSince = 0;
  }

  /** Follow the newest text from now on (after sending, or "Jump to latest"). */
  stickToBottom() {
    this.stick = true;
    this.jump.hidden = true;
    this.#follow();
  }

  /** @param {SessionState | null} state */
  #drawAll(state) {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.timer);
    this.frame = this.timer = 0;
    if (!state) {
      this.element.replaceChildren();
      this.saved.clear();
      this.liveNode = null;
      return;
    }
    const keep = new Map();
    const nodes = state.messages.map((message, index) => {
      const key = keyOf(message);
      const cached = message.id ? this.saved.get(message.id) : undefined;
      const node = cached && cached.key === key ? cached.node : messageNode(message, index, this.opened, this.thought, this.view);
      node.classList.remove("is-unsaved"); // shown as not saved before, and found saved after all
      if (message.id) keep.set(message.id, { node, key });
      return node;
    });
    if (state.unsaved.length) {
      // Turns that could not be saved (the session changed elsewhere): after the session, marked, until it is read again.
      nodes.push(el("p", { class: "unsaved-label" }, text.notSaved));
      state.unsaved.forEach((message, index) => {
        const key = keyOf(message);
        const cached = this.saved.get(message.id);
        const node = cached && cached.key === key ? cached.node
          : messageNode(message, state.messages.length + index, this.opened, this.thought, this.view);
        node.classList.add("is-unsaved");
        keep.set(message.id, { node, key });
        nodes.push(node);
      });
    }
    this.saved = keep;
    // First in every session: what the agent is given at every step, the instructions and the tools, folded.
    const system = state.messages.length ? this.view.actions?.system?.() : null;
    if (system) {
      const key = `${system.prompt.length}:${system.tools.length}`;
      if (this.systemKey !== key) {
        this.systemKey = key;
        this.systemNode = el("article", { class: "ui-told ui-system", "data-slot": "system" },
          el("details", { "data-fold": "system", open: this.opened.has("system") },
            el("summary", { title: "System prompt and tools" },
              el("span", {}, `System prompt · ${system.tools.length} tools`)),
            el("pre", { class: "ui-told-more" }, `${system.prompt}\n\nTools:\n${system.tools.join("\n\n")}`)));
      }
      nodes.unshift(/** @type {HTMLElement} */ (this.systemNode));
    }
    if (state.run && !state.run.saved) {
      if (!this.liveNode) this.liveNode = el("article", { class: "message message-assistant", "aria-busy": "true" });
      this.liveKey = "";
      this.liveIndex = state.messages.length; // where the reply will sit once it is saved
      this.#drawLive(state.run.live);
      nodes.push(this.liveNode);
    } else {
      this.liveNode = null;
      this.thinkingSince = 0; // no reply under way: a stopped one leaves no clock running for the next
    }
    let cursor = this.element.firstChild;
    for (const node of nodes) {
      if (node === cursor) cursor = cursor.nextSibling;
      else this.element.insertBefore(node, cursor);
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
    this.#follow();
  }

  /** @param {SessionState} state */
  #scheduleLive(state) {
    if (this.frame || this.timer) return;
    // Long replies cost more to draw: wait a few times the last drawing's cost between draws (a quarter of a
    // second at most, so one slow frame never freezes the reply).
    const wait = Math.min(250, Math.max(0, this.lastDraw + 3 * this.drawCost - performance.now()));
    const draw = () => {
      this.frame = 0;
      if (state.run && this.liveNode) {
        this.#drawLive(state.run.live);
        this.#follow();
      }
    };
    if (wait > 16) {
      this.timer = setTimeout(() => {
        this.timer = 0;
        this.frame = requestAnimationFrame(draw);
      }, wait);
    } else {
      this.frame = requestAnimationFrame(draw);
    }
  }

  /** @param {AssistantMessage} live */
  #drawLive(live) {
    const key = keyOf(live);
    if (!this.liveNode || key === this.liveKey) return;
    this.#time(live);
    const started = performance.now();
    patch(this.liveNode, assistantParts(live, this.liveIndex, this.opened, this.thought, this.view));
    this.liveKey = key;
    this.lastDraw = performance.now();
    this.drawCost = this.lastDraw - started;
  }

  /**
   * Time the reasoning while it streams: from its first words to the first words of the answer (or the end).
   * @param {AssistantMessage} live
   */
  #time(live) {
    if (this.thought.has(this.liveIndex) || !live.thinking) return;
    const over = Boolean(live.text || live.tools.length || live.status !== "writing");
    const now = performance.now();
    if (!this.thinkingSince) {
      if (!over) this.thinkingSince = now; // seen only once it was over: not timed ("Thought")
      return;
    }
    if (over) {
      this.thought.set(this.liveIndex, Math.max(1, Math.round((now - this.thinkingSince) / 1000)));
      this.thinkingSince = 0;
    }
  }

  #follow() {
    if (this.stick) this.scroller.scrollTop = this.scroller.scrollHeight;
    this.#showJump();
  }

  /** "Jump to latest" while the view does not follow and there is more below (none when all of it is in view). */
  #showJump() {
    const gap = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight;
    this.jump.hidden = this.stick || gap < AT_BOTTOM_PX;
  }
}

/**
 * Bring `host`'s children up to date with freshly built `parts`, keeping the elements that are already there
 * (matched by data-slot) and only changing what is inside them, so a click on a folded part, focus and the
 * open state survive while a reply streams.
 * @param {HTMLElement} host
 * @param {HTMLElement[]} parts
 */
function patch(host, parts) {
  /** @type {Map<string, Element>} */
  const existing = new Map();
  for (const child of host.children) existing.set(/** @type {HTMLElement} */ (child).dataset.slot || "", child);
  const wanted = parts.map((part) => {
    const slot = part.dataset.slot || "";
    const old = existing.get(slot);
    if (!old || old.tagName !== part.tagName) return part;
    if (old.tagName === "DETAILS") {
      // the summary and body change; the <details> (open or not, perhaps being clicked) stays
      const summary = old.querySelector(":scope > summary");
      const fresh = part.querySelector(":scope > summary");
      if (summary && fresh && summary.textContent !== fresh.textContent) summary.textContent = fresh.textContent;
      const body = [...old.children].filter((child) => child.tagName !== "SUMMARY");
      const freshBody = [...part.children].filter((child) => child.tagName !== "SUMMARY");
      const same = body.length === freshBody.length
        && body.every((child, i) => child.className === freshBody[i].className && child.textContent === freshBody[i].textContent);
      if (!same) { // untouched when unchanged, so a selection in an open fold survives
        for (const child of body) child.remove();
        old.append(...freshBody);
      }
      if (part.className !== old.className) old.className = part.className;
      return old;
    }
    if (slot === "prose") old.replaceChildren(...part.childNodes);
    return old;
  });
  let cursor = host.firstChild;
  for (const node of wanted) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
    } else {
      host.insertBefore(node, cursor);
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

/**
 * @param {Message} message What decides whether a drawn message is still right. A result made here and one
 * the server saved count as different (another tab may have saved its own), so the saved one is drawn anew.
 */
function keyOf(message) {
  if (message.kind === "user") return `u${message.text.length}:${message.files.length}:${message.images.length}`;
  if (message.kind === "compaction") return `c${message.id}`;
  if (message.kind === "note") return `n${message.id}`;
  const result = (/** @type {ToolView} */ t) => (t.result ? (t.unsaved ? "here" : "saved") : "");
  const tools = message.tools.map((t) => `${t.id}:${t.result?.images?.length ?? 0}:${t.preview.length}:${Math.floor((t.received ?? 0) / 1024)}:${t.input ? 1 : 0}:${result(t)}:${t.phase ?? ""}:${!t.input && t.started ? Math.floor((Date.now() - t.started) / 1000) : ""}`).join(",");
  return `a${message.status}:${message.text.length}:${message.thinking.length}:${tools}`;
}

/**
 * A note from before notes had a label: its lines in a few words ("Level: Unlimited (…)." → "Changed to Unlimited").
 * @param {string} text
 */
function noteLabel(text) {
  const lines = text.split("\n");
  const level = lines.map((line) => /^Level: ([^(.]+)/.exec(line)?.[1].trim()).find(Boolean);
  // all of it (a session's start, after a compaction): its settings; else what changed
  if (level && lines.some((line) => line.startsWith("Files: "))) return `Settings: ${level}`;
  const words = lines.map((line) => {
    if (line.startsWith("Level: ")) return `Changed to ${level}`;
    const allowed = /The user allowed (.+)\.$/.exec(line)?.[1];
    if (line.startsWith("Allowed sites: ")) return allowed ? `Allowed ${allowed}` : "Allowed sites changed";
    const others = /^Other sessions: (on|off)/.exec(line);
    if (others) return `Read other sessions: ${others[1]}`;
    if (line.startsWith("Credentials: ")) return "Credentials changed";
    if (line.startsWith("Files: ")) return "Files changed";
    return line.startsWith("Session notes") ? "NOTES.md changed" : "";
  }).filter(Boolean);
  return words.join(" · ") || "Settings";
}

/**
 * @param {Message} message
 * @param {number} index its place in the transcript
 * @param {Set<string>} opened
 * @param {Map<number, number>} thought
 * @param {View} view
 */
function messageNode(message, index, opened, thought, view) {
  if (message.kind === "note") { // what the agent was told, from the person's side: a few words; opened, all of it
    const fold = `note:${message.id}`;
    return el("article", { class: "ui-told" },
      el("details", { "data-fold": fold, open: opened.has(fold) },
        el("summary", { title: "Sent to the agent" }, el("span", {}, message.label || noteLabel(message.text))),
        el("pre", { class: "ui-told-more" }, `[Environment] ${message.text}`)));
  }
  if (message.kind === "compaction") {
    const before = message.tokensBefore ? ` · ${Math.round(message.tokensBefore / 1000)}k tokens summarized` : "";
    return el("article", { class: "ui-compaction" },
      el("details", {},
        el("summary", {}, `${message.auto ? "Context compacted by itself" : "Context compacted"}${before}`),
        el("p", { class: "ui-note" }, "The model reads this summary in place of the above."),
        el("div", { class: "prose" }, renderMarkdown(message.summary))));
  }
  if (message.kind === "user") {
    return el("article", { class: "message message-user" },
      el("h2", { class: "visually-hidden" }, text.you),
      message.images.length ? el("div", { class: "ui-user-images" }, ...message.images.map((image) => thumbnail(image))) : null,
      message.text.trim() ? el("div", { class: "bubble" }, message.text) : null,
      message.files.length ? el("ul", { class: "message-files", "aria-label": text.attachedFiles },
        ...message.files.map((file) => {
          const chip = el("span", { class: "file-chip" }, icon("file"),
            el("span", { class: "file-chip-name" }, file.path), el("span", { class: "file-chip-size" }, text.size(file.size)));
          const open = view.actions?.openFile;
          if (!open) return el("li", { class: "ui-chip-item" }, chip);
          const button = el("button", { type: "button", class: "ui-chip-open", title: `Show ${file.path}` }, chip);
          button.addEventListener("click", () => open({ path: file.path }));
          return el("li", { class: "ui-chip-item" }, button);
        }))
        : null,
      view.actions?.editMessage ? editButton(message.id, view.actions.editMessage) : null);
  }
  return el("article", { class: "message message-assistant" }, ...assistantParts(message, index, opened, thought, view));
}

/**
 * What names a folded part across redraws: a tool call by its id, reasoning by the reply's place in the
 * transcript (the same while it streams and once it is saved).
 * @param {"thinking" | "tool"} kind
 * @param {string | number} what
 */
function foldKey(kind, what) {
  return `${kind}:${what}`;
}

/**
 * @param {AssistantMessage} message
 * @param {number} index
 * @param {Set<string>} opened
 * @param {Map<number, number>} thought seconds of reasoning watched live, by index
 * @returns {HTMLElement[]}
 */
function assistantParts(message, index, opened, thought, view) {
  const writing = message.status === "writing";
  const parts = [el("h2", { class: "visually-hidden", "data-slot": "title" }, text.assistant)];
  if (message.thinking) {
    const fold = foldKey("thinking", index);
    const still = writing && !message.text && !message.tools.length;
    const seconds = thought.get(index);
    const label = still ? text.thinkingNow : seconds ? text.thoughtFor(seconds) : text.thought;
    parts.push(el("details", { class: `thinking${still ? " is-live" : ""}`, "data-fold": fold, "data-slot": fold,
      open: opened.has(fold) },
      el("summary", {}, label),
      el("div", { class: "thinking-text" }, message.thinking)));
  }
  if (message.text) parts.push(el("div", { class: "prose", "data-slot": "prose" }, renderMarkdown(message.text)));
  for (const tool of message.tools) parts.push(...toolParts(tool, index, writing, opened, view));
  // The answer can be copied; a step that only says what it will do next (its tools follow) is not an answer.
  if (message.text && !writing && !message.tools.length) {
    parts.push(copyButton(message.text, view.actions?.retry));
  }
  if (writing && !message.text && !message.thinking && !message.tools.length) {
    parts.push(el("p", { class: "writing", "data-slot": "writing" }, el("span", { class: "dots", "aria-hidden": "true" }),
      el("span", { class: "visually-hidden" }, text.writing)));
  }
  if (message.status === "cancelled") parts.push(el("p", { class: "stopped" }, text.stopped));
  return parts;
}

/**
 * Copy the whole answer as its Markdown source (a check mark once the clipboard has it), and Try again: icons.
 * @param {string} source @param {(() => void) | undefined} retry
 */
function copyButton(source, retry) {
  const button = el("button", { type: "button", class: "answer-copy", "aria-label": text.copyAnswer, title: text.copy }, icon("copy"));
  button.addEventListener("click", () => {
    copyText(source).then(() => {
      button.replaceChildren(icon("check"));
      button.setAttribute("aria-label", text.copied);
      setTimeout(() => {
        button.replaceChildren(icon("copy"));
        button.setAttribute("aria-label", text.copyAnswer);
      }, 1500);
    }, () => {});
  });
  // Another answer to the same message (shown on the last answer only, see layout.css).
  const again = retry ? el("button", { type: "button", class: "answer-copy ui-retry", "aria-label": "Try again", title: "Try again" },
    icon("retry")) : null;
  again?.addEventListener("click", () => retry?.());
  return el("div", { class: "answer-actions", "data-slot": "actions" }, button, again);
}

/**
 * Edit a message and send it again (shown on the last message only, see layout.css).
 * @param {string} id @param {(id: string) => void} onEdit
 */
function editButton(id, onEdit) {
  const button = el("button", { type: "button", class: "answer-copy ui-edit", "aria-label": "Edit", title: "Edit" }, icon("edit"));
  button.addEventListener("click", () => onEdit(id));
  return el("div", { class: "ui-edit-row" }, button);
}

/**
 * A tool call's card, below it the chart the call returned (if any), and for a file it wrote, a line to open it.
 * @param {ToolView} tool
 * @param {number} index the reply's place in the transcript (a call id may come again in a later reply)
 * @param {boolean} writing whether the reply that asked for it is still being written
 * @param {Set<string>} opened
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function toolParts(tool, index, writing, opened, view) {
  if (tool.name === "fetch_url" || tool.name === "read_url") return fetchParts(tool, index, writing, opened, view);
  const parts = cardParts(tool, index, writing, opened, view);
  for (const image of tool.result?.images ?? []) {
    parts.push(el("figure", { class: "ui-seen", "data-slot": `seen:${tool.id}:${image.id}` }, thumbnail(image),
      el("figcaption", {}, `Image: ${image.label}`)));
  }
  const path = typeof tool.input?.path === "string" ? tool.input.path : "";
  const openFile = view.actions?.openFile;
  if (path && openFile && tool.result && !tool.result.isError && tool.name === "write_file") {
    const runs = view.actions?.runs?.() ?? true;
    const button = el("button", { type: "button", class: "button button-small" }, /\.(html?|svg)$/i.test(path) && runs ? "Run" : "Show");
    button.addEventListener("click", () => openFile({ path }));
    parts.push(el("div", { class: "report-line", "data-slot": `file:${tool.id}` }, el("span", {}, path), button));
  }
  return parts;
}

/**
 * What a run_js call did with the session's files: one line each, a file a button that opens it.
 * @param {import("../core/runjs.js").StoredFiles} files
 * @param {View} view
 */
function filesSection(files, view) {
  const openFile = view.actions?.openFile;
  /** @type {HTMLElement[]} */
  const rows = [];
  for (const request of files.web ?? []) rows.push(el("li", {}, request)); // "GET https://… 200"
  for (const [kind, said] of /** @type {const} */ ([["written", text.wroteFile], ["read", text.readFile]])) {
    for (const path of files[kind] ?? []) {
      if (!openFile) {
        rows.push(el("li", {}, said(path)));
        continue;
      }
      const button = el("button", { type: "button", class: "link-button" }, said(path));
      button.addEventListener("click", () => openFile({ path }));
      rows.push(el("li", {}, button));
    }
  }
  if (files.more) rows.push(el("li", {}, text.moreFiles(files.more)));
  return el("div", { class: "tool-section" }, el("div", { class: "tool-label" }, text.toolFiles),
    el("ul", { class: "tool-files" }, ...rows));
}

/**
 * A fetch_url call: its card, with the whole address it fetched (every address the model fetches is shown), and
 * what the model got, where the site sent it on to, or why it failed.
 * @param {ToolView} tool
 * @param {number} index
 * @param {boolean} writing
 * @param {Set<string>} opened
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function fetchParts(tool, index, writing, opened, view) {
  const stored = tool.result ? parseFetch(tool.result.content) : null;
  const url = typeof tool.input?.url === "string" ? tool.input.url : "";
  const host = url ? hostOf(url) : "";
  const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
  const label = stored?.status === "ok" ? text.fetched(hostOf(stored.url ?? url), stored.http_status)
    : stored?.status === "redirect" ? text.fetchRedirected(host)
      : tool.result ? (failed ? text.fetchFailed(stored?.url ? hostOf(stored.url) : host, stored?.http_status) : text.fetched(host, undefined))
        : tool.phase === "running" ? text.fetching(host)
            : tool.phase === "queued" ? text.fetchQueued
              : tool.phase === "stopped" ? text.toolStopped
                : writing ? text.fetchWriting : text.fetchNotRun;
  const state = tool.result ? (failed ? "is-failed" : "is-done") : tool.phase === "running" ? "is-running"
    : tool.phase === "queued" ? "is-waiting"
      : tool.phase === "stopped" || !writing ? "is-stopped" : "is-waiting";
  const from = stored?.status === "ok" && stored.url && stored.url !== url ? stored.url : "";
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const card = el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    section(text.fetchAddress, url || partialCode(tool.preview), "tool-code"),
    from ? section(text.fetchFrom, from, "") : null,
    stored?.status === "ok" ? section(text.fetchGot, stored.text || text.fetchNothing, "") : null,
    stored?.styles?.length ? section(text.fetchStyles, stored.styles.join("\n"), "tool-code") : null,
    stored?.styles_missed?.length ? section(text.fetchStylesMissed, stored.styles_missed.join("\n"), "tool-code") : null,
    stored?.status === "redirect" ? section(text.fetchSentOn, stored.location ?? "", "") : null,
    stored?.error ? section(text.toolError, stored.error, "tool-error-text") : null,
    !stored && tool.result ? section(failed ? text.toolError : text.toolValue, tool.result.content, failed ? "tool-error-text" : "") : null);
  return [card];
}



/**
 * The card itself, and below it the chart the call returned (if any).
 * @param {ToolView} tool
 * @param {number} index
 * @param {boolean} writing
 * @param {Set<string>} opened
 * @param {View} view
 * @returns {HTMLElement[]}
 */
function cardParts(tool, index, writing, opened, view) {
  const name = text.toolNames[tool.name] ?? tool.name;
  const stored = tool.result ? parseResult(tool.result.content) : null;
  const failed = stored ? stored.status === "error" : Boolean(tool.result?.isError);
  // The browser writes every result it makes as JSON; an error in plain text is the server's: the call never
  // ran (broken arguments, or closed when the person wrote again).
  // A call on one file says what it did with it ("Wrote snake.html", "Tested snake.html: problems found");
  // open_page names a file or a web address as its source.
  const path = typeof tool.input?.path === "string" ? tool.input.path : typeof tool.input?.source === "string" ? tool.input.source : "";
  const app = tool.name === "run_app" || tool.name === "open_page";
  const verb = /** @type {Record<string, [string, string]>} */ ({ write_file: ["Wrote", "Could not write"],
    edit_file: ["Edited", "Could not edit"], read_file: ["Read", "Could not read"],
    run_app: ["Tested", "Tested"], open_page: ["Opened", "Could not open"], view_image: ["Looked at", "Could not look at"],
    show_page: ["Showed", "Could not show"] })[tool.name];
  if (tool.name === "view_image" && path) {
    const page = tool.input?.page;
    const box = tool.input?.box;
    const where = `${path}${page ? `, page ${page}` : ""}${box ? " (zoomed in)" : ""}`;
    if (tool.result) return toolCard(tool, index, opened, `${tool.result.isError ? "Could not look at" : "Looked at"} ${where}`, tool.result.isError ? "is-failed" : "is-done");
    if (tool.phase === "running") return toolCard(tool, index, opened, `Looking at ${where}…`, "is-running");
  }
  // run_app without a test only opens the app; with one it passed or found problems.
  const tested = app && typeof tool.input?.script === "string" && tool.input.script.trim();
  let checks = -1; // the asserts a test made (-1: not known)
  try {
    checks = tool.result ? Number(JSON.parse(tool.result.content).asserts ?? -1) : -1;
  } catch { /* not a run_app report */ }
  const verdict = failed ? "problems found" : checks > 0 ? `${checks} ${checks === 1 ? "check" : "checks"} passed` : "ran, checked nothing";
  const ran = verb && path ? (app
    ? (tested ? `Tested ${path}: ${verdict}` : failed ? `Opened ${path}: problems found` : `Opened ${path}`)
    : failed ? `${verb[1]} ${path}` : `${verb[0]} ${path}`)
    : stored ? (failed ? text.toolFailed(name) : text.toolRan(name, stored.seconds))
      : failed ? text.toolFailed(name) : text.toolRan(name, undefined);
  const [label, state] = tool.result ? [ran, failed ? "is-failed" : "is-done"]
    : tool.phase === "running" ? [verb && path ? `${tested ? "Testing" : app ? "Opening" : "Working on"} ${path}…` : text.toolRunning(name), "is-running"]
      : tool.phase === "queued" ? [text.toolQueued(name), "is-waiting"]
        : tool.phase === "stopped" ? [text.toolStopped, "is-stopped"]
          : writing ? [writingLabel(tool, name), "is-waiting"] : [text.toolNotRun(name), "is-stopped"];
  // What the call was given, as people read it: code and file contents as they are, the rest as JSON.
  const given = tool.input ?? null;
  const code = typeof given?.code === "string" ? given.code
    : typeof given?.content === "string" ? `${given.path}\n\n${given.content}`
      : typeof given?.old_text === "string" ? `${given.path}\n\n- ${given.old_text}\n\n+ ${given.new_text}`
        : typeof given?.script === "string" ? `${given.path ?? given.source}\n\n${given.script}`
          : given ? JSON.stringify(given, null, 2) : partialCode(tool.preview);
  /** @type {[string, string | undefined][]} */
  const sections = stored
    ? [[text.toolError, stored.error], [text.toolNote, stored.note], [text.toolConsole, stored.console], [text.toolValue, stored.value]]
    : [[failed ? text.toolError : text.toolValue, tool.result?.content]];
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const card = el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    code ? section(text.toolCode, code, "tool-code") : null,
    stored?.files ? filesSection(stored.files, view) : null,
    ...sections.map(([title, body]) => (body ? section(title, body, title === text.toolError ? "tool-error-text" : "") : null)));
  if (!stored?.svg || !/^<svg\b/.test(stored.svg)) return [card];
  let src;
  try {
    src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(stored.svg.toWellFormed())}`;
  } catch {
    return [card]; // a chart that cannot be shown never stops the rest of the session from being drawn
  }
  return [card, el("img", { class: "tool-chart", "data-slot": `chart:${tool.id}`, alt: text.chartAlt, src })];
}

/**
 * A call the model is still writing, with how much of it has come: "Writing platformer.html… 14 KiB".
 * @param {ToolView} tool @param {string} name
 */
function writingLabel(tool, name) {
  const path = /"path"\s*:\s*"([^"]*)"/.exec(tool.preview)?.[1];
  const what = path && tool.name !== "run_app" && tool.name !== "open_page" && tool.name !== "read_file" ? path : name;
  const seconds = tool.started ? ` · ${Math.floor((Date.now() - tool.started) / 1000)} s` : "";
  return tool.received ? `Writing ${what}… ${text.size(tool.received)}${seconds}` : `${text.toolWriting(what)}${seconds}`;
}

/**
 * @param {string} title
 * @param {string} body
 * @param {string} kind
 */
function section(title, body, kind) {
  return el("div", { class: `tool-section ${kind}`.trim() }, el("div", { class: "tool-label" }, title), el("pre", {}, body));
}

/**
 * The code of a call whose arguments are still arriving (`{"code": "con…`), decoded as far as it has come, so
 * it reads as code while it is written. Anything else is shown as it came.
 * @param {string} preview
 */
export function partialCode(preview) {
  const start = /^\s*\{\s*"code"\s*:\s*"/.exec(preview);
  if (!start) return preview;
  let out = "";
  for (let i = start[0].length; i < preview.length; i++) {
    const char = preview[i];
    if (char === "\"") break;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = preview[++i];
    if (next === undefined) break;
    if (next === "u") {
      const hex = preview.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else {
      out += /** @type {Record<string, string>} */ ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" })[next] ?? next;
    }
  }
  return out;
}

/**
 * A finished call's card with a label of its own (view_image).
 * @param {ToolView} tool @param {number} index @param {Set<string>} opened @param {string} label @param {string} state
 * @returns {HTMLElement[]}
 */
function toolCard(tool, index, opened, label, state) {
  const fold = foldKey("tool", `${index}:${tool.id}`);
  const given = tool.input ? JSON.stringify(tool.input, null, 2) : "";
  return [el("details", { class: `tool ${state}`, "data-fold": fold, "data-slot": fold, open: opened.has(fold) },
    el("summary", {}, label),
    given ? section(text.toolCode, given, "tool-code") : null,
    tool.result ? section(tool.result.isError ? text.toolError : text.toolValue, tool.result.content,
      tool.result.isError ? "tool-error-text" : "") : null)];
}

/**
 * An image the model sees, small; a click shows it whole.
 * @param {import("../core/protocol.js").ImageRef} image
 */
function thumbnail(image) {
  const src = `data:${image.mime};base64,${image.data}`;
  const button = el("button", { type: "button", class: "ui-thumb", title: `${image.label} (${image.width}×${image.height})` },
    el("img", { src, alt: image.label, loading: "lazy" }));
  button.addEventListener("click", () => {
    const close = el("button", { type: "button", class: "button button-small", autofocus: true }, "Close");
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "ui-lightbox", "aria-label": image.label },
      el("div", { class: "ui-lightbox-bar" }, el("span", {}, image.label), close),
      el("img", { src, alt: image.label })));
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => dialog.parentNode?.removeChild(dialog));
    document.body.append(dialog);
    dialog.showModal();
  });
  return button;
}
