// @ts-check
/**
 * Everything the page keeps, in this browser (IndexedDB) and nowhere else: the chats (title and transcript)
 * and each chat's files. It stays until the person deletes it or the browser clears it. The open chat's files are
 * also held in memory, so the tools reach them at once.
 *
 * @typedef {{id: string, title: string, created_at: number, updated_at: number, titled?: "words" | "model" | "user",
 *            started?: boolean, level?: 1 | 2 | 3, sites?: string[], told?: import("./state.js").Told | null,
 *            apps?: Record<string, Record<string, string>>}} ChatMeta
 *   level, sites: what its agent may do (runtime/rules.js; the defaults there if not set); told: what its agent was
 *   last told of its settings and files (runtime/state.js); apps: each app's localStorage, by its path
 *   times in seconds; titled: who gave the title (the person's own is never replaced); started: false until its
 *   first message (a chat made by attaching a file is listed only once something is sent in it)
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
  /** @param {IDBDatabase} db @param {ChatMeta[]} chats */
  constructor(db, chats) {
    this.db = db;
    /** @type {Map<string, ChatMeta>} */
    this.chats = new Map(chats.map((chat) => [chat.id, chat]));
    /** The chat shown. @type {string | null} */
    this.chatId = null;
    /** The files of every chat this page has opened (a chat at work in the background needs its own).
     * @type {Map<string, Map<string, StoredFile>>} */
    this.cache = new Map();
    /** The files of the chat shown changed. @type {() => void} */
    this.onFiles = () => {};
    /** @type {() => void} */
    this.onChats = () => {};
  }

  static async open() {
    const request = indexedDB.open("store", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
      db.createObjectStore("chats", { keyPath: "id" });
      db.createObjectStore("items", { keyPath: "id" });
      db.createObjectStore("files", { keyPath: ["chat", "path"] }).createIndex("chat", "chat");
    };
    const db = await done(request);
    return new Store(db, await done(db.transaction("chats").objectStore("chats").getAll()));
  }

  /** The chats, last used first. */
  listChats() {
    return [...this.chats.values()].sort((a, b) => b.updated_at - a.updated_at);
  }

  /** @param {ChatMeta} chat */
  async #putChat(chat) {
    this.chats.set(chat.id, chat);
    this.onChats();
    await done(this.db.transaction("chats", "readwrite").objectStore("chats").put(chat));
  }

  /**
   * A new chat, shown. @param {string} title
   * @param {Partial<import("./rules.js").Rules>} [rules] what its agent may do (runtime/rules.js)
   */
  async newChat(title, rules = {}) {
    const chat = { id: newKey(), title, created_at: now(), updated_at: now(), started: false, ...rules };
    this.cache.set(chat.id, new Map());
    this.show(chat.id);
    await this.#putChat(chat);
    return chat;
  }

  /** A chat's transcript and how its last turn ended, with its files read into memory.
   * @param {string} id @returns {Promise<{items: Item[], outcome: any}>} */
  async load(id) {
    const tx = this.db.transaction(["items", "files"]);
    const saved = await done(tx.objectStore("items").get(id));
    if (!this.cache.has(id)) {
      const files = await done(tx.objectStore("files").index("chat").getAll(id));
      this.cache.set(id, new Map(files.map(({ chat: _, ...file }) => [file.path, file])));
    }
    return { items: saved?.items ?? [], outcome: saved?.outcome ?? null };
  }

  /** Show a chat's files (null: no chat). @param {string | null} id */
  show(id) {
    this.chatId = id;
    this.onFiles();
  }

  /**
   * Keep a chat's transcript, and how its last turn ended (so Continue is there after a reload).
   * @param {string} id @param {Item[]} items @param {object | null} [outcome]
   */
  async saveItems(id, items, outcome = null) {
    if (!this.chats.has(id)) return;
    await done(this.db.transaction("items", "readwrite").objectStore("items").put({ id, items, outcome }));
    const chat = this.chats.get(id); // as it is now: deleted or renamed meanwhile stays so
    if (chat) await this.#putChat({ ...chat, updated_at: now(), started: chat.started || items.length > 0 });
  }

  /** Keep (part of) what a chat's agent may do (runtime/rules.js). @param {string} id @param {Partial<import("./rules.js").Rules>} change */
  async setRules(id, change) {
    const chat = this.chats.get(id);
    if (chat) await this.#putChat({ ...chat, ...change });
  }

  /** Another chat's files, as kept (read by the agent, which may read other chats). @param {string} id @returns {Promise<StoredFile[]>} */
  async filesOf(id) {
    const loaded = this.cache.get(id);
    if (loaded) return [...loaded.values()];
    const files = await done(this.db.transaction("files").objectStore("files").index("chat").getAll(id));
    return files.map(({ chat: _, ...file }) => file);
  }

  /** A chat's transcript only (another chat's, read by the agent): its files stay where they are. @param {string} id */
  async transcript(id) {
    const saved = await done(this.db.transaction("items").objectStore("items").get(id));
    return /** @type {Item[]} */ (saved?.items ?? []);
  }

  /** An app's localStorage as it was left (the app frame has none of its own). @param {string} id @param {string} path */
  appStorage(id, path) {
    return this.chats.get(id)?.apps?.[path] ?? {};
  }

  /** @param {string} id @param {string} path @param {Record<string, string>} items */
  async keepAppStorage(id, path, items) {
    const chat = this.chats.get(id);
    if (chat) await this.#putChat({ ...chat, apps: { ...(chat.apps ?? {}), [path]: items } });
  }

  /** What a chat's agent was last told of its settings and files (runtime/state.js). @param {string} id */
  toldOf(id) {
    return this.chats.get(id)?.told ?? null;
  }

  /** @param {string} id @param {import("./state.js").Told | null} told */
  async setTold(id, told) {
    const chat = this.chats.get(id);
    if (chat) await this.#putChat({ ...chat, told });
  }

  /** @param {string} id @param {string} title @param {"words" | "model" | "user"} [by] */
  async rename(id, title, by = "user") {
    const chat = this.chats.get(id);
    if (chat) await this.#putChat({ ...chat, title, titled: by });
  }

  /** Delete a chat and its files. @param {string} id */
  async deleteChat(id) {
    this.chats.delete(id);
    this.cache.delete(id);
    if (this.chatId === id) this.show(null);
    this.onChats();
    const tx = this.db.transaction(["chats", "items", "files"], "readwrite");
    tx.objectStore("chats").delete(id);
    tx.objectStore("items").delete(id);
    for (const key of await done(tx.objectStore("files").index("chat").getAllKeys(id))) tx.objectStore("files").delete(key);
  }

  /** Delete every chat and file this browser keeps for this site. */
  async deleteAll() {
    const tx = this.db.transaction(["chats", "items", "files"], "readwrite");
    for (const name of ["chats", "items", "files"]) tx.objectStore(name).clear();
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    this.chats.clear();
    this.cache.clear();
  }

  // A chat's files (by default the chat shown)

  /** @param {string | null} chat */
  #files(chat) {
    return (chat && this.cache.get(chat)) || new Map();
  }

  /** Newest first. @param {string | null} [chat] */
  list(chat = this.chatId) {
    return [...this.#files(chat).values()].sort((a, b) => b.modified - a.modified);
  }

  /** @param {string} path @param {string | null} [chat] */
  get(path, chat = this.chatId) {
    return this.#files(chat).get(path) ?? null;
  }

  /**
   * The path asked for, or a numbered one beside it if it is taken ("data (2).csv").
   * @param {string} path @param {string | null} [chat]
   */
  freePath(path, chat = this.chatId) {
    const files = this.#files(chat);
    if (!files.has(path)) return path;
    const dot = path.lastIndexOf(".");
    const [stem, ext] = dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
    for (let n = 2; ; n++) if (!files.has(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
  }

  /** @param {string} path @param {ArrayBuffer} bytes @param {string} [type] @param {string | null} [chat] */
  async put(path, bytes, type = "", chat = this.chatId) {
    const files = chat ? this.cache.get(chat) : null;
    if (!chat || !files) throw new Error("No chat is open.");
    const file = { path, type: type || typeOf(path), size: bytes.byteLength, bytes, modified: Date.now() };
    files.set(path, file);
    if (chat === this.chatId) this.onFiles();
    await done(this.db.transaction("files", "readwrite").objectStore("files").put({ chat, ...file }));
    return file;
  }

  /** Note what the model should know about a file (kept with it). @param {string} path @param {string} note @param {string | null} [chat] */
  async annotate(path, note, chat = this.chatId) {
    const file = chat ? this.cache.get(chat)?.get(path) : null;
    if (!chat || !file) return;
    file.note = note;
    await done(this.db.transaction("files", "readwrite").objectStore("files").put({ chat, ...file }));
  }

  /** @param {string} path @param {string | null} [chat] */
  async remove(path, chat = this.chatId) {
    if (!chat) return;
    this.#files(chat).delete(path);
    if (chat === this.chatId) this.onFiles();
    await done(this.db.transaction("files", "readwrite").objectStore("files").delete([chat, path]));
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
