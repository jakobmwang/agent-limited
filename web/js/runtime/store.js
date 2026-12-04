// @ts-check
/**
 * Everything the page keeps, in this browser (IndexedDB) and nowhere else: the sessions (title and transcript)
 * and each session's files. It stays until the person deletes it or the browser clears it. The open session's files are
 * also held in memory, so the tools reach them at once.
 *
 * @typedef {{id: string, title: string, created_at: number, updated_at: number, titled?: "words" | "model" | "user",
 *            started?: boolean, level?: 1 | 2 | 3, sites?: string[], told?: import("./state.js").Told | null,
 *            apps?: Record<string, Record<string, string>>, model?: string, effort?: string}} SessionMeta
 *   level, sites: what its agent may do (runtime/rules.js; the defaults there if not set); model, effort: the model it
 *   uses (a connection's id, runtime/connection.js) and that model's effort ("": Default); told: what its agent was
 *   last told of its settings and files (runtime/state.js); apps: each app's localStorage, by its path
 *   times in seconds; titled: who gave the title (the person's own is never replaced); started: false until its
 *   first message (a session made by attaching a file is listed only once something is sent in it)
 * @typedef {{path: string, type: string, size: number, bytes: ArrayBuffer, modified: number, note?: string}} StoredFile
 *   note: what the model is told about it besides its size (an Excel file's sheets)
 * @typedef {import("../core/protocol.js").Item} Item
 */

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** An id (crypto.randomUUID needs https, which a page on a network address may not have). */
export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const now = () => Math.floor(Date.now() / 1000);

export class Store {
  /** @param {IDBDatabase} db @param {SessionMeta[]} sessions */
  constructor(db, sessions) {
    this.db = db;
    /** @type {Map<string, SessionMeta>} */
    this.sessions = new Map(sessions.map((session) => [session.id, session]));
    /** The session shown. @type {string | null} */
    this.sessionId = null;
    /** The files of every session this page has opened (a session at work in the background needs its own).
     * @type {Map<string, Map<string, StoredFile>>} */
    this.cache = new Map();
    /** The files of the session shown changed. @type {() => void} */
    this.onFiles = () => {};
    /** @type {() => void} */
    this.onSessions = () => {};
  }

  /** @param {() => void} [onBlocked] another tab holds the database at an older version */
  static async open(onBlocked) {
    const request = indexedDB.open("store", 3);
    request.onblocked = () => onBlocked?.();
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
      db.createObjectStore("sessions", { keyPath: "id" });
      db.createObjectStore("items", { keyPath: "id" });
      db.createObjectStore("files", { keyPath: ["session", "path"] }).createIndex("session", "session");
    };
    const db = await done(request);
    // a newer version of this page, in another tab, asks for the database: this tab lets go and loads that version
    db.onversionchange = () => {
      db.close();
      location.reload();
    };
    return new Store(db, await done(db.transaction("sessions").objectStore("sessions").getAll()));
  }

  /** The sessions, last used first. */
  listSessions() {
    return [...this.sessions.values()].sort((a, b) => b.updated_at - a.updated_at);
  }

  /** @param {SessionMeta} session */
  async #putSession(session) {
    this.sessions.set(session.id, session);
    this.onSessions();
    await done(this.db.transaction("sessions", "readwrite").objectStore("sessions").put(session));
  }

  /**
   * A new session, shown. @param {string} title
   * @param {Partial<import("./rules.js").Rules> & {model?: string, effort?: string}} [rules] what its agent may do
   *   (runtime/rules.js), and the model it uses
   */
  async newSession(title, rules = {}) {
    const session = { id: newKey(), title, created_at: now(), updated_at: now(), started: false, ...rules };
    this.cache.set(session.id, new Map());
    this.show(session.id);
    await this.#putSession(session);
    return session;
  }

  /** A session's transcript and how its last turn ended, with its files read into memory.
   * @param {string} id @returns {Promise<{items: Item[], outcome: any}>} */
  async load(id) {
    const tx = this.db.transaction(["items", "files"]);
    const saved = await done(tx.objectStore("items").get(id));
    if (!this.cache.has(id)) {
      const files = await done(tx.objectStore("files").index("session").getAll(id));
      this.cache.set(id, new Map(files.map(({ session: _, ...file }) => [file.path, file])));
    }
    return { items: saved?.items ?? [], outcome: saved?.outcome ?? null };
  }

  /** Show a session's files (null: no session). @param {string | null} id */
  show(id) {
    this.sessionId = id;
    this.onFiles();
  }

  /**
   * Change some of a session's fields: in this tab's copy at once, and in the record as the database has it now
   * (another tab may have changed other fields meanwhile, which stay as they are there).
   * @param {string} id @param {(now: SessionMeta) => Partial<SessionMeta>} change
   */
  async #change(id, change) {
    const mine = this.sessions.get(id);
    if (!mine) return;
    this.sessions.set(id, { ...mine, ...change(mine) });
    this.onSessions();
    const store = this.db.transaction("sessions", "readwrite").objectStore("sessions");
    const saved = (await done(store.get(id))) ?? mine;
    const next = { ...saved, ...change(saved) };
    if (this.sessions.has(id)) this.sessions.set(id, next); // deleted meanwhile: it stays deleted here
    this.onSessions();
    await done(store.put(next));
  }

  /** This tab's copy of a session's record, as the database has it now (another tab may have changed it). @param {string} id */
  async refresh(id) {
    const saved = await done(this.db.transaction("sessions").objectStore("sessions").get(id));
    if (!saved || !this.sessions.has(id) || JSON.stringify(saved) === JSON.stringify(this.sessions.get(id))) return;
    this.sessions.set(id, saved);
    this.onSessions(); // drawn again only when it changed (a redraw takes the focus from the list)
  }

  /**
   * Keep a session's transcript, and how its last turn ended (so Continue is there after a reload).
   * @param {string} id @param {Item[]} items @param {object | null} [outcome]
   */
  async saveItems(id, items, outcome = null) {
    if (!this.sessions.has(id)) return;
    await done(this.db.transaction("items", "readwrite").objectStore("items").put({ id, items, outcome }));
    await this.#change(id, (session) => ({ updated_at: now(), started: session.started || items.length > 0 }));
  }

  /** Keep (part of) what a session's agent may do (runtime/rules.js). @param {string} id @param {Partial<import("./rules.js").Rules>} change */
  async setRules(id, change) {
    await this.#change(id, () => change);
  }

  /** Keep the model a session uses and its effort. @param {string} id @param {{model?: string, effort?: string}} change */
  async setModel(id, change) {
    await this.#change(id, () => change);
  }

  /** Another session's files, as kept (read by the agent, which may read other sessions). @param {string} id @returns {Promise<StoredFile[]>} */
  async filesOf(id) {
    const loaded = this.cache.get(id);
    return loaded ? [...loaded.values()] : this.keptFiles(id);
  }

  /** A session's files as the database keeps them now (another tab may have changed them). @param {string} id @returns {Promise<StoredFile[]>} */
  async keptFiles(id) {
    const files = await done(this.db.transaction("files").objectStore("files").index("session").getAll(id));
    return files.map(({ session: _, ...file }) => file);
  }

  /** A session's transcript only (another session's, read by the agent): its files stay where they are. @param {string} id */
  async transcript(id) {
    const saved = await done(this.db.transaction("items").objectStore("items").get(id));
    return /** @type {Item[]} */ (saved?.items ?? []);
  }

  /** An app's localStorage as it was left (the app frame has none of its own). @param {string} id @param {string} path */
  appStorage(id, path) {
    return this.sessions.get(id)?.apps?.[path] ?? {};
  }

  /** @param {string} id @param {string} path @param {Record<string, string>} items */
  async keepAppStorage(id, path, items) {
    await this.#change(id, (session) => ({ apps: { ...(session.apps ?? {}), [path]: items } }));
  }

  /** What a session's agent was last told of its settings and files (runtime/state.js). @param {string} id */
  toldOf(id) {
    return this.sessions.get(id)?.told ?? null;
  }

  /** @param {string} id @param {import("./state.js").Told | null} told */
  async setTold(id, told) {
    await this.#change(id, () => ({ told }));
  }

  /** @param {string} id @param {string} title @param {"words" | "model" | "user"} [by] */
  async rename(id, title, by = "user") {
    await this.#change(id, () => ({ title, titled: by }));
  }

  /** Delete a session and its files. @param {string} id */
  async deleteSession(id) {
    this.sessions.delete(id);
    this.cache.delete(id);
    if (this.sessionId === id) this.show(null);
    this.onSessions();
    const tx = this.db.transaction(["sessions", "items", "files"], "readwrite");
    tx.objectStore("sessions").delete(id);
    tx.objectStore("items").delete(id);
    for (const key of await done(tx.objectStore("files").index("session").getAllKeys(id))) tx.objectStore("files").delete(key);
  }

  /** Delete every session and file this browser keeps for this site. */
  async deleteAll() {
    const tx = this.db.transaction(["sessions", "items", "files"], "readwrite");
    for (const name of ["sessions", "items", "files"]) tx.objectStore(name).clear();
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    this.sessions.clear();
    this.cache.clear();
  }

  // A session's files (by default the session shown)

  /** @param {string | null} session */
  #files(session) {
    return (session && this.cache.get(session)) || new Map();
  }

  /** Newest first. @param {string | null} [session] */
  list(session = this.sessionId) {
    return [...this.#files(session).values()].sort((a, b) => b.modified - a.modified);
  }

  /** @param {string} path @param {string | null} [session] */
  get(path, session = this.sessionId) {
    return this.#files(session).get(path) ?? null;
  }

  /**
   * The path asked for, or a numbered one beside it if it is taken ("data (2).csv").
   * @param {string} path @param {string | null} [session]
   */
  freePath(path, session = this.sessionId) {
    const files = this.#files(session);
    if (!files.has(path)) return path;
    const dot = path.lastIndexOf(".");
    const [stem, ext] = dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
    for (let n = 2; ; n++) if (!files.has(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
  }

  /** @param {string} path @param {ArrayBuffer} bytes @param {string} [type] @param {string | null} [session] */
  async put(path, bytes, type = "", session = this.sessionId) {
    const files = session ? this.cache.get(session) : null;
    if (!session || !files) throw new Error("No session is open.");
    const file = { path, type: type || typeOf(path), size: bytes.byteLength, bytes, modified: Date.now() };
    files.set(path, file);
    if (session === this.sessionId) this.onFiles();
    await done(this.db.transaction("files", "readwrite").objectStore("files").put({ session, ...file }));
    return file;
  }

  /** Note what the model should know about a file (kept with it). @param {string} path @param {string} note @param {string | null} [session] */
  async annotate(path, note, session = this.sessionId) {
    const file = session ? this.cache.get(session)?.get(path) : null;
    if (!session || !file) return;
    file.note = note;
    await done(this.db.transaction("files", "readwrite").objectStore("files").put({ session, ...file }));
  }

  /** @param {string} path @param {string | null} [session] */
  async remove(path, session = this.sessionId) {
    if (!session) return;
    this.#files(session).delete(path);
    if (session === this.sessionId) this.onFiles();
    await done(this.db.transaction("files", "readwrite").objectStore("files").delete([session, path]));
  }
}

const TYPES = /** @type {Record<string, string>} */ ({
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", json: "application/json",
  csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain", md: "text/markdown", svg: "image/svg+xml",
  xml: "application/xml", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
});

/** @param {string} path */
export function typeOf(path) {
  return TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

/**
 * Whether a file is text (read and edited as text): by its name, or by the type it came with (a page saved from the
 * web as "notes.rst" is text/plain).
 * @param {string} path @param {string} [type]
 */
export function isText(path, type = "") {
  return /\.(html?|css|m?js|json|csv|tsv|txt|md|svg|xml|py|sql|ya?ml|toml|ini|log)$/i.test(path)
    || /^(text\/|application\/(json|xml|javascript|x-ndjson|[\w.+-]+\+(json|xml))\b)/i.test(type);
}
