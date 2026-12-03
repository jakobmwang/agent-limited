// @ts-check
/**
 * The page, as people know it from ChatGPT and Claude: the chats on the left (titled by the model),
 * the chat shown in the middle (the transcript, the composer, the agent loop and the model adapter), and on the right the
 * chat's files and the app it runs. Everything is kept in this browser (runtime/store.js) and nowhere else.
 *
 * Each chat has its own reply at work, its own files and its own app panel: the person can open another chat while
 * the agent works on, and come back to it. The chat list marks the chats at work.
 */

import { addMessage, applyEvent, endStep, failStep, messagesOf, pendingCalls, showToolPhase, startStep, stopTools } from "../core/chat.js";
import { CHARS_PER_TOKEN, estimate, tokensText } from "../core/context.js";
import { runTools, runTurn } from "../core/loop.js";
import { buildRequest } from "../core/openai.js";
import { focusLimit, summarize } from "../runtime/compact.js";
import { allow, allowed, onAllowed } from "../runtime/prefs.js";
import { COMPACT_AT, activeConnection, chooseEffort, connectShared, connections, effortBody, effortName, effortOf, keyOf, modelKey,
  offered, refreshShared, removeConnection, useConnection } from "../runtime/connection.js";
import { credentials, onCredentials } from "../runtime/credentials.js";
import { onAsk } from "../runtime/secrets.js";
import { credentialSites, onRefused, relayed, webFor } from "../runtime/net.js";
import { DEFAULT_RULES, rulesOf, setRules, siteAllowed, siteOf, sitesIn } from "../runtime/rules.js";
import { cleanReport, removedText } from "../core/report.js";
import { withBase } from "../core/fetched.js";
import { sha256 } from "../core/sha256.js";
import { runModelStep, setConnection } from "../runtime/model.js";
import { Sandbox } from "../runtime/sandbox.js";
import { stateOf, told } from "../runtime/state.js";
import { Store, isText } from "../runtime/store.js";
import { NOTES, browserTools, offeredTools, size, systemPrompt } from "../runtime/tools.js";
import { looksBlank, makeImage } from "../runtime/vision.js";
import { sheetNames } from "../runtime/xlsx.js";
import { ComposerView } from "./composer.js";
import { connectForm, connectPage } from "./connect.js";
import { askDialog } from "./dialogs.js";
import { chooseTheme, savedTheme } from "./theme.js";
import { setToastHost, toast } from "./toast.js";
import { askSecretDialog, credentialsDialog } from "./secrets.js";
import { answerView, copyText, el, icon } from "./dom.js";
import { renderMarkdown } from "./markdown-view.js";
import { Menus } from "./menu.js";
import { RailView } from "./rail.js";
import { text } from "./strings.js";
import { TranscriptView } from "./transcript.js";

const MODEL_ID = "model";
const TEST_MS = 45_000; // a test script's time in the app, before the app is stopped (a bot playing a level needs it)
const LOAD_MS = 3_000; // an app that never says it loaded is tested anyway this long after its page is written
const PREPARE_MS = 60_000; // what an app's page names by address (scripts, modules, styles) may take this long to load
const RENDER_MS = 8_000; // a site's page (read_url at Full web) is read at the latest this long after it is written
const QUIET_MS = 800; // … or once it has asked the web for nothing this long
const RENDER_START_MS = 30_000; // … and given up if it is not written (what it names loaded) within this long
const TITLE_PROMPT = "Write a short, specific title (two to six words) for a chat with an AI agent, from what is below. "
  + "Name the actual thing it is about (as \"Snake game with high score\" names a game), never something "
  + "general (\"Help request\", \"New chat\", \"Question\"). Use the language of the user's message. Reply with the title "
  + "only, without quotes or a full stop.";
/** How a turn that was at work when the page closed is shown after: Continue goes on. */
const INTERRUPTED = Object.freeze({ kind: "interrupted", code: "interrupted", retryable: true,
  message: "The page was closed or reloaded while the agent was working. It can go on from where it was." });
const PDF_PAGES_SEEN = 3; // the pages of an attached PDF the model sees as images with the message
const MAX_IMAGES = 8; // images one message shows the model
const NARROW = "(max-width: 760px)";
const COVERS = "(max-width: 959px)";
const MAX_ATTACH = 50 * 1024 * 1024; // one attached file // below this, the files and the app cover the chat when they are open
const HINT = "What the agent builds runs here, in a sandbox.";

/** The person closed the panel last (it stays closed until they open it, or something new is shown to them). */
function sideClosed() {
  try {
    return localStorage.getItem("side") === "closed";
  } catch {
    return false;
  }
}

/** @param {boolean} open */
/** Whether the person closed the file list (it stays closed in every chat until opened). */
function filesClosed() {
  try {
    return localStorage.getItem("files") === "closed";
  } catch {
    return false;
  }
}

/** @param {boolean} open */
function rememberFiles(open) {
  try {
    if (open) localStorage.removeItem("files");
    else localStorage.setItem("files", "closed");
  } catch { /* not remembered */ }
}

/** @param {boolean} open */
function rememberSide(open) {
  try {
    if (open) localStorage.removeItem("side");
    else localStorage.setItem("side", "closed");
  } catch { /* not remembered */ }
}

/** Keep what is being written in a chat, so a reload finds it. @param {string | null} id @param {string} draft */
function keepDraft(id, draft) {
  try {
    if (!id) return;
    if (draft.trim()) localStorage.setItem(`draft.${id}`, draft.slice(0, 100_000));
    else localStorage.removeItem(`draft.${id}`);
  } catch { /* not kept */ }
}

/** @param {string} id */
function savedDraft(id) {
  try {
    return localStorage.getItem(`draft.${id}`) ?? "";
  } catch {
    return "";
  }
}

/** A popover placed under the button that opened it, within the window. @param {HTMLElement} panel @param {HTMLElement} button */
function below(panel, button) {
  const at = button.getBoundingClientRect();
  const width = panel.offsetWidth;
  panel.style.setProperty("top", `${Math.round(at.bottom + 6)}px`);
  panel.style.setProperty("left", `${Math.round(Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8)))}px`);
  panel.style.setProperty("right", "auto");
}

/** Put a popover above its button, its right edge at the button's (the model menu, beside Send). @param {HTMLElement} panel @param {HTMLElement} button */
function above(panel, button) {
  const at = button.getBoundingClientRect();
  const width = panel.offsetWidth;
  panel.style.setProperty("top", "auto");
  panel.style.setProperty("bottom", `${Math.round(window.innerHeight - at.top + 6)}px`);
  panel.style.setProperty("left", `${Math.round(Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8)))}px`);
  panel.style.setProperty("right", "auto");
}

/** About how many tokens images take (28 x 28 pixels each). @param {{width: number, height: number}[]} images */
function imageTokens(images) {
  return images.reduce((sum, image) => sum + (image.width * image.height) / 784, 0);
}

/** An element with one style property set (the page's policy allows no style attributes). @param {HTMLElement} node @param {string} name @param {string} value */
function sized(node, name, value) {
  node.style.setProperty(name, value);
  return node;
}

/** The address an app runs at: /frames/app/<its path in the chat> (its relative addresses are of its folder). @param {string} path */
function appAddress(path) {
  return `/frames/app/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Whether two paths of addresses are the same, however their characters are escaped. @param {string} a @param {string} b */
function samePath(a, b) {
  const plain = (/** @type {string} */ text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  return plain(a) === plain(b);
}

/** What each level lets a chat's agent do (the person chooses it for each chat; a new chat is at 2). */
const LEVELS = /** @type {const} */ ([
  { level: 1, name: "Offline", says: "Nothing leaves this browser." },
  { level: 2, name: "Limited web", says: "Only the sites you allow." },
  { level: 3, name: "Full web", says: "Any site. Apps run their scripts, which can send data out." },
]);

/** What a model is, in a line: its model name, where it is, its context, what it can. @param {import("../runtime/connection.js").Connection} c */
function modelNote(c) {
  let host = c.url;
  try {
    host = new URL(c.url).host;
  } catch { /* as it is */ }
  return [c.model, c.preset ? "shared here" : host, c.api === "responses" ? "Responses API" : "",
    `${Math.round(c.context / 1000)}k`, c.vision ? "sees images" : "",
    c.keyed && !keyOf(c) ? "key asked for when needed" : ""].filter(Boolean).join(" · ");
}

/** The first words of a message: a chat's title until the model has written one. @param {string} message */
function firstWords(message) {
  return message.trim().split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "New chat";
}

/** The page: the chats with the model connected last, or first the form to connect one. @param {HTMLElement} root */
export async function start(root) {
  onAsk(askSecretDialog); // a key or credential this page does not have: the person is asked for it
  const store = await Store.open();
  const go = (/** @type {import("../runtime/connection.js").Connection} */ connection) => {
    setConnection(connection);
    new App(root, store, connection);
  };
  const active = activeConnection();
  if (active) return go(active);
  // No model yet: the one the installation shares with everyone (its default), connected at once; else the form.
  const shared = (await offered()).filter((one) => one.shared);
  const first = shared.find((one) => one.default) ?? (shared.length === 1 ? shared[0] : null);
  if (first) {
    root.replaceChildren(el("p", { class: "ui-connecting" }, `Connecting to ${first.name}…`));
    try {
      return go(await connectShared(first));
    } catch { /* not reachable now: the form says what there is */ }
  }
  connectPage(root, go);
}

/**
 * What the page needs of a connection. The short side calls (titles, summaries) think at the
 * first of the model's levels (least thinking first), then take what the person added for them (extra).
 * @param {import("../runtime/connection.js").Connection} c
 */
function configOf(c) {
  const effort = effortOf(c);
  const least = effort ? { field: effort.field, value: effort.values[0] } : null;
  return { model: c.model, reasoning_field: c.reasoningField, vision: c.vision, context_window: c.context,
    effort, side_extra: { ...effortBody(least), ...c.extra } };
}

let ids = 0;
const newId = () => `${Date.now().toString(36)}${(ids++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * @typedef {{key: string, name: string, size: number, state: "uploading" | "ready" | "failed", path?: string}} Chip
 * @typedef {{host: HTMLElement, frame: HTMLIFrameElement | null, shown: string | null, errors: string[], code?: boolean,
 *            testing?: boolean, resting?: boolean, tested?: boolean, webLog?: string[] | null, editor?: boolean,
 *            shownAt?: number}} Panel
 *   testing: the agent is testing in it (the person's clicks wait); resting: its app was stopped when the person left
 *   the chat (it runs again on return); shownAt: when the file shown was last changed, as shown
 * @typedef {{id: string | null, state: import("../core/chat.js").ChatState, controller: AbortController | null,
 *            chips: Chip[], draft: string, panel: Panel, tools: Map<string, import("../core/loop.js").ToolRunner> | null,
 *            scroll?: number, side?: boolean, queue: Queued[], sendAll?: boolean, asks?: string[], ratio?: number, sent?: number,
 *            progress?: import("../core/protocol.js").Item[], compacting?: boolean, busy?: boolean,
 *            editing?: {id: string, files: import("../core/protocol.js").AttachedFile[]}, starting?: boolean,
 *            rules?: import("../runtime/rules.js").Rules,
 *            finished?: Promise<void>}} Chat
 *   ratio: the model's tokens per counted token (core/context.js), from its last step; sent: the count of the
 *   request it was sent; progress: the items of the turn at work
 * @typedef {{chat: Chat, pending: number, requests: number, failed: number, last: number, signal: AbortSignal}} Rendering
 *   a site's page being read (#render): its requests under way, made, failed, and when the last one ended
 * @typedef {{id: string, text: string, files: import("../core/protocol.js").AttachedFile[]}} Queued
 *   a message written while the agent worked: sent when it is done, or all of them at once with "send now" (sendAll);
 *   asks: the sites the agent was refused at Limited web, which the person may allow (above the message box)
 *   side: the person opened (true) or closed (false) the panel in this chat; the agent's work then leaves it so
 *   One chat as this page holds it: what it shows, the reply at work (controller), what is attached to the message
 *   being written, and its app panel. id is null for a new chat until its first message or file.
 */

class App {
  /**
   * @param {HTMLElement} root @param {Store} store
   * @param {import("../runtime/connection.js").Connection} connection the model connected
   */
  constructor(root, store, connection) {
    this.store = store;
    this.connection = connection;
    /** @type {{model?: string, reasoning_field?: string | null, vision?: boolean, context_window?: number, side_extra?: object,
     *          effort?: import("../runtime/connection.js").Effort | null}} */
    this.config = configOf(connection);
    this.sandbox = new Sandbox(new URL("../..", import.meta.url).href.replace(/\/$/, ""));
    /** The chats this page has opened, by id. @type {Map<string, Chat>} */
    this.open = new Map();
    /** Images whose note could not be written: not asked for again before every step. @type {Set<string>} */
    /** The web for apps (frames/netshim.js), as text: handed to each app frame. @type {Promise<string>} */
    this.netText = Promise.all(["scan.js", "netshim.js"].map((name) => fetch(new URL(`../../frames/${name}`, import.meta.url))
      .then((r) => r.text()))).then((texts) => texts.join("\n")).catch(() => "");

    this.scroller = el("div", { class: "scroller" });
    this.transcript = new TranscriptView(this.scroller, {
      openFile: (file) => {
        this.#openSide(true);
        void this.#show(this.chat, file.path);
      },
      editMessage: (id) => this.#editMessage(this.chat, id),
      retry: () => void this.#retry(this.chat),
      runs: () => this.#level(this.chat) === 3,
      system: () => ({ prompt: systemPrompt(), tools: offeredTools(this.config).map((tool) => {
        const fn = /** @type {any} */ (tool).function;
        const args = Object.entries(fn.parameters.properties).map(([name, p]) => `  ${name}: ${/** @type {any} */ (p).description}`);
        return `${fn.name}: ${fn.description}\n${args.join("\n")}`;
      }) }) });
    // While the chat shown is written, the card of a call being written counts its seconds.
    setInterval(() => {
      if (this.chat.controller && this.chat.state.run) this.transcript.update(this.chat.state, "live");
    }, 1000);
    this.empty = el("div", { class: "empty" }, el("h2", { class: "empty-title" }, text.emptyTitle));
    this.scroller.append(this.transcript.element, this.empty);
    this.notices = el("div", { class: "notices" });
    this.queueView = el("ul", { class: "ui-queue", "aria-label": "Messages waiting to be sent" });
    this.asksView = el("ul", { class: "ui-asks", "aria-label": "Sites the agent asks to reach" });
    // A site the agent was refused at Limited web: asked of the person above the message box, until allowed or ignored.
    onRefused((id, host) => {
      const chat = [...this.open.values(), this.chat].find((one) => one.id === id);
      if (!chat || (chat.asks ??= []).includes(host)) return;
      chat.asks.push(host);
      if (chat === this.chat) this.#drawAsks();
    });

    this.composer = new ComposerView({
      maxChars: 100_000,
      signal: new AbortController().signal,
      onSend: (message) => this.#send(message),
      onStop: () => this.#stop(),
      onSendNow: () => this.#sendNow(this.chat),
      onDraft: (draft) => {
        this.chat.draft = draft;
        keepDraft(this.chat.id, draft);
      },
      onFiles: (files) => void this.#attach(files),
      onRemoveChip: (key) => {
        const chip = this.chat.chips.find((one) => one.key === key);
        this.chat.chips = this.chat.chips.filter((one) => one.key !== key);
        this.composer.setChips(this.chat.chips);
        if (chip?.path && this.chat.id) void this.#removeFile(this.chat, chip.path); // (one still being read is dropped when read)
      },
    });

    this.menus = new Menus(new AbortController().signal, () => this.rail.menuClosed());
    this.rail = new RailView({
      menus: this.menus,
      onOpen: (id) => {
        if (id) location.hash = id;
        else if (location.hash) location.hash = "";
        else void this.#openChat(null);
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open");
      },
      onRename: async (id, title) => {
        await this.store.rename(id, title);
        return true;
      },
      onDelete: (chat) => askDialog(document.body, { title: `Delete "${chat.title}"?`, confirm: "Delete", danger: true,
        body: "The chat and every file in it are deleted from this browser.",
        onConfirm: async () => {
          const held = this.open.get(chat.id);
          keepDraft(chat.id, "");
          held?.controller?.abort();
          held?.panel.host.remove();
          this.open.delete(chat.id);
          await this.store.deleteChat(chat.id);
          if (chat.id === this.chat.id) location.hash = "";
        },
        afterClose: () => this.rail.menuClosed() }),
    });
    this.title = el("h1", { class: "chat-title" });
    const railToggle = el("button", { type: "button", class: "rail-toggle", "aria-label": "Show or hide the chats",
      "aria-expanded": String(!window.matchMedia(NARROW).matches) },
      icon("sidebar"));
    railToggle.addEventListener("click", () => {
      const narrow = window.matchMedia(NARROW).matches;
      const on = this.shell.classList.toggle(narrow ? "rail-open" : "rail-collapsed");
      railToggle.setAttribute("aria-expanded", String(narrow ? on : !on));
      if (!narrow) {
        try {
          localStorage.setItem("rail-collapsed", on ? "1" : "");
        } catch { /* not remembered */ }
      }
    });
    this.sideToggle = el("button", { type: "button", class: "files-toggle", "aria-expanded": "false",
      title: "Show or hide the chat's files" }, icon("file"), el("span", { class: "files-label" }, "Files"),
      el("span", { class: "files-count" }));
    this.sideToggle.addEventListener("click", () => {
      const open = !this.shell.classList.contains("files-open");
      rememberFiles(open);
      this.#openFiles(open);
    });
    // The model connected: its name beside Send, and on click the others, to use one, change one or add one.
    this.modelPanel = el("div", { class: "ui-context-panel ui-model-panel", id: "ui-models", popover: "auto" });
    this.modelButton = el("button", { type: "button", class: "ui-model", popovertarget: "ui-models",
      title: "The model the agent thinks with: choose, change or add one" });
    this.modelPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillModels();
        above(this.modelPanel, this.modelButton);
      }
    });
    // How much the model thinks before each step: beside the model, for that model (where its form gives a field and levels).
    this.effortPanel = el("div", { class: "ui-context-panel ui-level-panel", id: "ui-effort", popover: "auto" });
    this.effortButton = el("button", { type: "button", class: "ui-model ui-effort", popovertarget: "ui-effort",
      title: "How much the model thinks before each step" });
    this.effortPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillEffort();
        above(this.effortPanel, this.effortButton);
      }
    });
    this.#drawModel();
    // the installation's models as models.json says them now (their effort values)
    void offered().then((list) => {
      const now = refreshShared(list).find((c) => c.id === this.connection.id);
      if (now) this.#changedModel(now);
    });
    // What the chat's agent may do (its level): beside the model, for this chat only.
    this.levelPanel = el("div", { class: "ui-context-panel ui-level-panel", id: "ui-level", popover: "auto" });
    this.levelButton = el("button", { type: "button", class: "ui-model ui-level", popovertarget: "ui-level",
      title: "How far this chat's agent may reach: Offline, Limited web or Full web" });
    this.levelPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillLevels();
        above(this.levelPanel, this.levelButton);
      }
    });
    this.composer.addControl(this.levelButton);
    this.composer.addControl(this.modelButton);
    this.composer.addControl(this.effortButton);
    // How full the model's context is: a ring in the header, and what fills it (and Compact) on click.
    this.contextPanel = el("div", { class: "ui-context-panel", id: "ui-context", popover: "auto" });
    this.contextButton = el("button", { type: "button", class: "ui-context", popovertarget: "ui-context" });
    this.contextPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillContext();
        below(this.contextPanel, this.contextButton);
      }
    });
    // The sites the chat may reach, at Limited web: beside Files, for this chat.
    this.sitesButton = el("button", { type: "button", class: "files-toggle ui-sites-toggle",
      title: "The sites this chat may reach at Limited web" }, icon("globe"), el("span", { class: "files-label" }, "Sites"),
    el("span", { class: "files-count" }));
    this.sitesButton.addEventListener("click", () => this.#sitesDialog(this.chat));
    this.chatView = el("div", { class: "chat-view" },
      el("header", { class: "chat-header" }, railToggle, this.title, this.contextButton, this.sitesButton, this.sideToggle),
      el("div", { class: "scroll-area" }, this.scroller, this.transcript.jump),
      this.dock = el("div", { class: "dock" }, this.asksView, this.queueView, this.notices, this.composer.element));
    setToastHost(this.dock);

    // The side: the chat's files, and its app (or the file shown).
    this.fileRows = el("ul", { class: "ui-files" });
    this.shownName = el("span", { class: "ui-shown-name" }, "Nothing shown yet");
    this.reload = el("button", { type: "button", class: "button button-small button-quiet", title: "Run the app again" }, "Run");
    this.reload.addEventListener("click", () => this.chat.panel.shown && void this.#show(this.chat, this.chat.panel.shown));
    // What goes wrong while the person uses the app: counted, and sent to the agent with one click.
    this.errorButton = el("button", { type: "button", class: "button button-small ui-errors", title: "Send the app's errors to the agent" });
    this.errorButton.addEventListener("click", () => {
      const { panel } = this.chat;
      if (this.chat.controller || !panel.shown || !panel.errors.length) return;
      this.#expand(false); // the person sees the agent take it up
      if (window.matchMedia(COVERS).matches) this.#openSide(false);
      const errors = [...new Set(panel.errors)].slice(0, 10).join("\n");
      void this.#continue(this.chat, `Fix these errors in ${panel.shown}:\n\n${errors}`);
    });
    this.copyCode = el("button", { type: "button", class: "button button-small button-quiet", title: "Copy the code" }, "Copy");
    this.copyCode.addEventListener("click", () => {
      const file = this.chat.panel.shown ? this.store.get(this.chat.panel.shown) : null;
      if (!file) return;
      copyText(new TextDecoder().decode(file.bytes)).then(() => toast("Copied."), () => toast("The browser did not copy.", { error: true }));
    });
    this.downloadShown = el("button", { type: "button", class: "button button-small button-quiet", title: "Download this file",
      "aria-label": "Download this file" }, icon("download"));
    this.downloadShown.addEventListener("click", () => this.chat.panel.shown && this.#download(this.chat.panel.shown));
    this.expand = el("button", { type: "button", class: "button button-small button-quiet", "aria-pressed": "false" }, "Expand");
    this.expand.addEventListener("click", () => this.#expand(!this.shell.classList.contains("ui-expanded")));
    // Preview or the file's own text (to read, or copy, what the agent wrote).
    this.codeButton = el("button", { type: "button", class: "button button-small button-quiet", "aria-pressed": "false",
      title: "Show the file's code" }, "Code");
    this.codeButton.addEventListener("click", () => {
      const { panel } = this.chat;
      if (!panel.shown) return;
      if (panel.testing) {
        toast("The agent is testing the app. Try again when the test is done.");
        return;
      }
      if (panel.code) void this.#show(this.chat, panel.shown);
      else this.#showCode(this.chat, panel.shown);
    });
    // The person's own change to a text file (the chat's NOTES.md, a CSV, the agent's HTML): its text in a field.
    this.editButton = el("button", { type: "button", class: "button button-small button-quiet", title: "Change the file's text" }, "Edit");
    this.editButton.addEventListener("click", () => {
      const { panel } = this.chat;
      if (!panel.shown) return;
      if (panel.testing || this.chat.controller) {
        toast("The agent is working in this chat. Try again when it is done.");
        return;
      }
      this.#editFile(this.chat, panel.shown);
    });
    // Where an app went when it left its page: an address elsewhere is named by the page's own policy (frame-src),
    // one of this site's own by the page the server answers it with ("arrived", server/serve.mjs).
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective === "frame-src") this.leftFor = { url: event.blockedURI, at: Date.now() };
    });
    /** Sites' pages being read (read_url at Full web, #render), by their frame's window. @type {Map<Window, Rendering>} */
    this.renders = new Map();
    addEventListener("message", (event) => {
      if (event.data?.frameApp !== 1) return;
      if (event.data.type === "net") return void this.#appRequest(event);
      if (event.data.type === "open") return void this.#appOpens(event, String(event.data.url ?? ""));
      if (event.data.type === "arrived") this.leftFor = { url: String(event.data.url ?? ""), at: Date.now() };
      if (event.data.type === "ready" && typeof event.data.path === "string") { // a page of the chat the app went to
        const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
        if (chat?.panel.shown && !samePath(event.data.path, appAddress(chat.panel.shown))) {
          this.leftFor = { url: location.origin + event.data.path, at: Date.now() };
        }
      }
      if (event.data.type === "download") return void this.#appDownloads(event);
      if (event.data.type === "storage") return void this.#appKeeps(event);
      // An app the person uses left its page (location.href = …): it goes where the address leads (a file of the
      // chat shows in the panel; an address elsewhere opens in a new tab), and the app runs again meanwhile.
      if (event.data.type === "leaving") {
        const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
        if (!chat || chat.panel.testing || !chat.panel.shown) return;
        const path = chat.panel.shown;
        setTimeout(() => {
          const url = this.leftFor && Date.now() - this.leftFor.at < 2000 ? this.leftFor.url : "";
          if (url) this.#appGoes(chat, url);
          else toast(`${path} went to an unknown address.`);
          // the app runs again, unless what it went to is a file of the chat now shown in its place
          if (!url || !this.#isOwn(url) || !this.#appFile(chat, new URL(url)).file) void this.#show(chat, path);
        }, 600);
        return;
      }
      if (event.data.type !== "error") return;
      const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
      if (!chat || chat.panel.errors.length >= 50) return;
      chat.panel.errors.push(String(event.data.text ?? "").slice(0, 2000));
      if (chat === this.chat) this.#drawAppBar();
    });
    this.appArea = el("div", { class: "ui-app" });
    const closeSide = el("button", { type: "button", class: "rail-toggle ui-side-close", "aria-label": "Close the preview",
      title: "Close the preview" }, icon("close"));
    closeSide.addEventListener("click", () => {
      this.chat.side = false;
      rememberSide(false);
      this.#openSide(false);
    });
    const grip = el("div", { class: "ui-grip", role: "separator", "aria-orientation": "vertical",
      title: "Drag to make the panel wider or narrower" });
    this.#resizable(grip);
    this.filesFold = el("h2", { class: "ui-files-title" }, "Files", el("span", { class: "ui-count" }));
    const closeFiles = el("button", { type: "button", class: "rail-toggle ui-files-close", "aria-label": "Close the files",
      title: "Close the files" }, icon("close"));
    closeFiles.addEventListener("click", () => {
      rememberFiles(false);
      this.#openFiles(false);
    });
    const addFiles = el("button", { type: "button", class: "button button-small button-quiet", title: "Add files to this chat" },
      icon("plus"), "Add");
    addFiles.addEventListener("click", () => this.composer.picker.click());
    // The chat's files, a narrow list beside the chat: it opens nothing by itself; a file clicked opens in the preview.
    // Both panes are focusable, so a click anywhere in them keeps the focus there (typing stays out of the message box).
    this.filesPane = el("aside", { class: "ui-files-pane", "aria-label": "Files", tabindex: "-1", inert: true },
      el("div", { class: "ui-side-head" }, this.filesFold, addFiles, closeFiles), this.fileRows);
    // The preview: the file shown, or the app running, as wide as the grip makes it.
    this.side = el("aside", { class: "viewer ui-side", "aria-label": "Preview", tabindex: "-1" }, grip,
      el("div", { class: "ui-app-bar" }, this.shownName, this.errorButton, this.reload, this.codeButton, this.editButton, this.copyCode, this.downloadShown,
        this.expand, closeSide),
      this.appArea);

    // Settings, for every chat: one button at the bottom of the chat list, opening a menu upward. First what opens a
    // dialog (›), then the switch, then the theme on one line; the switch and the theme leave the menu open.
    const themes = /** @type {const} */ ([["system", "System"], ["light", "Light"], ["dark", "Dark"]]);
    /** @param {string} label @param {string} count @param {() => void} action */
    const item = (label, count, action) => {
      const button = el("button", { type: "button", role: "menuitem", "aria-haspopup": "dialog" }, el("span", {}, label),
        el("span", { class: "menu-count" }, count), el("span", { class: "menu-go", "aria-hidden": "true" }, "›"));
      button.addEventListener("click", () => {
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open"); // the dialog over the chat, not the drawer
        action();
      });
      return button;
    };
    const settingsButton = el("button", { type: "button", class: "rail-settings" }, icon("settings"), el("span", {}, "Settings"));
    const settingsMenu = el("div", { class: "menu", role: "menu" });
    settingsMenu.hidden = true;
    const fillSettings = () => {
      // reading the person's other chats: one switch for every chat, here (green on, red off)
      const others = el("button", { type: "button", role: "menuitemcheckbox", class: "menu-switch", "data-stay": "",
        "aria-checked": String(allowed("others")),
        title: "Let the agent search and read your other chats in this browser: a chat reads those at its own web level or more open." },
      el("span", {}, "Read other chats"), el("span", { class: "ui-switch", "aria-hidden": "true" }));
      others.addEventListener("click", () => {
        try {
          allow("others", !allowed("others"));
          others.setAttribute("aria-checked", String(allowed("others")));
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), { error: true });
        }
      });
      const theme = savedTheme();
      const picks = themes.map(([value, label]) => {
        const pick = el("button", { type: "button", role: "menuitemradio", "data-stay": "", "aria-checked": String(theme === value) }, label);
        pick.addEventListener("click", () => {
          chooseTheme(value);
          for (const other of picks) other.setAttribute("aria-checked", String(other === pick));
        });
        return pick;
      });
      settingsMenu.replaceChildren(
        item("Models", String(connections().length || ""), () => this.#modelsDialog()),
        item("Credentials", String(credentials().length || ""), () => credentialsDialog(() => this.rail.menuClosed())),
        item("Storage", "", () => void this.#storageDialog()),
        el("div", { class: "menu-line" }, others),
        el("div", { class: "menu-line menu-theme", role: "group", "aria-label": "Theme" },
          el("span", { class: "menu-theme-label" }, "Theme"), el("span", { class: "menu-segments" }, ...picks)));
    };
    settingsButton.addEventListener("click", fillSettings, { capture: true }); // filled anew before it opens
    this.menus.wire(settingsButton, settingsMenu);
    onAllowed(() => {
      if (this.chat) this.#drawContext(); // reading other chats is on or off
    });
    onCredentials(() => {
      if (!this.chat) return;
      this.#drawContext(); // the instructions name them
      this.#drawLevel(); // and the sites they allow
    });
    this.rail.element.append(el("div", { class: "rail-bottom" }, settingsButton, settingsMenu));
    const backdrop = el("div", { class: "rail-backdrop" });
    backdrop.addEventListener("click", () => this.shell.classList.remove("rail-open"));
    document.body.append(this.contextPanel, this.modelPanel, this.levelPanel, this.effortPanel);
    this.shell = el("div", { class: "shell" },
      el("aside", { class: "rail", "aria-label": text.chats }, this.rail.element), backdrop,
      el("main", { class: "main" }, el("div", { class: "workspace" }, this.chatView, this.filesPane, this.side)));
    root.className = "app";
    root.replaceChildren(this.shell);

    /** The chat shown. @type {Chat} */
    this.chat = this.#newChat(null, []);
    this.chat.panel.host.classList.remove("is-away");
    this.chat.panel.host.inert = false;
    try {
      const width = localStorage.getItem("side-width");
      if (width) this.shell.style.setProperty("--side-width", width);
      if (localStorage.getItem("rail-collapsed") && !window.matchMedia(NARROW).matches) this.shell.classList.add("rail-collapsed");
    } catch { /* the default width */ }
    store.onFiles = () => {
      this.#drawFiles();
      this.#refreshShown();
    };
    store.onChats = () => this.#drawRail();
    this.#listenForDrops();
    // Typing while nothing that takes text has the focus (after a click in the chat, say) writes in the message
    // box; not while the panel has it (a game there takes keys), nor in a dialog or a menu.
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const outside = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && this.chat.queue.length && outside !== this.composer.input
          && !outside?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), .ui-side, .ui-files-pane, dialog, [role=menu]")
          && !document.querySelector("dialog[open], :popover-open")) {
        event.preventDefault(); // send now (the message box does it itself)
        this.#sendNow(this.chat);
        return;
      }
      const typing = !event.ctrlKey && !event.metaKey && event.key.length === 1;
      const pasting = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v";
      if (!typing && !pasting) return;
      const at = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
      if (at?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), .ui-side, .ui-files-pane, dialog, [role=menu], :popover-open")) return;
      if (event.key === " " && at?.closest("button, summary, a[href], [role=button]")) return; // Space presses what has the focus
      if (document.querySelector("dialog[open], :popover-open") || this.composer.input.disabled) return;
      this.composer.focus(); // the key (or the paste) lands there
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], :popover-open")) return;
      if (this.menus.closeOpen()) event.preventDefault();
      else if (this.shell.classList.contains("ui-expanded")) this.#expand(false);
      else if (this.shell.classList.contains("rail-open")) this.shell.classList.remove("rail-open");
      else if (this.shell.classList.contains("side-open") && window.matchMedia(COVERS).matches) {
        this.chat.side = false;
        this.#openSide(false);
      } else if (this.shell.classList.contains("files-open") && window.matchMedia(COVERS).matches) this.#openFiles(false);
      else if (this.chat.controller) this.#stop();
    });
    addEventListener("hashchange", () => void this.#openChat(location.hash.slice(1) || null));
    void this.#openChat(location.hash.slice(1) || null);
  }

  /** @param {string | null} id @param {import("../core/protocol.js").Item[]} items @returns {Chat} */
  #newChat(id, items) {
    const host = el("div", { class: "ui-host is-away", inert: true }, el("p", { class: "ui-hint" }, HINT));
    this.appArea.append(host);
    return { id, controller: null, chips: [], draft: "", tools: null, queue: [],
      state: { chat: /** @type {any} */ ({ id: id ?? "", title: "" }), items, length: 0, messages: messagesOf(items),
        unsaved: [], run: null, outcome: null },
      panel: { host, frame: null, shown: null, errors: [] } };
  }

  /** The tools of a chat (its own files, its own app panel). @param {Chat} chat */
  #toolsOf(chat) {
    chat.tools ??= browserTools({ store: this.store, chat: /** @type {string} */ (chat.id), sandbox: this.sandbox,
      vision: Boolean(this.config.vision),
      resultChars: () => Math.floor(((this.#window() / 4) * CHARS_PER_TOKEN) / (chat.ratio ?? 1)),
      panel: {
        run: (path, html, script, signal, options) => this.#runApp(chat, path, html, script, signal, options),
        show: (path) => void this.#show(chat, path),
        page: (path, html) => this.#showPage(chat, path, html),
        open: () => chat === this.chat && this.shell.classList.contains("side-open"),
        render: (html, url, signal) => this.#render(chat, html, url, signal),
      } });
    return chat.tools;
  }

  /** What a chat's agent may do (runtime/rules.js): a new chat's own until it exists. @param {Chat} chat */
  #rules(chat) {
    return chat.id ? rulesOf(chat.id) : chat.rules ?? DEFAULT_RULES;
  }

  /** @param {Chat} chat */
  #level(chat) {
    return this.#rules(chat).level;
  }

  /**
   * Change what a chat's agent may do: kept with the chat, and in force from its next step (closing the web stops
   * what it has under way at once). @param {Chat} chat @param {Partial<import("../runtime/rules.js").Rules>} change
   */
  async #changeRules(chat, change) {
    const before = this.#rules(chat);
    if (chat.id) {
      setRules(chat.id, change);
      await this.store.setRules(chat.id, change);
    } else chat.rules = { ...before, ...change };
    chat.tools = null; // what is offered follows the rules
    if (chat === this.chat) {
      this.#drawLevel();
      this.#drawContext();
      if (change.level !== undefined || change.sites) this.#drawAsks(); // an allowed site is asked for no more
      if (this.levelPanel.matches(":popover-open")) this.#fillLevels();
    }
    const shown = chat.panel.shown;
    if (change.level !== undefined && change.level !== before.level && shown && /\.(html?|svg)$/i.test(shown) && !chat.panel.testing) {
      void this.#show(chat, shown); // as a page, or as an app
    }
  }

  #drawLevel() {
    const level = this.#level(this.chat);
    this.sitesButton.hidden = level !== 2;
    const reach = this.#sitesOf(this.chat).length;
    /** @type {HTMLElement} */ (this.sitesButton.querySelector(".files-count")).textContent = reach ? String(reach) : "";
    const one = LEVELS.find((x) => x.level === level) ?? LEVELS[1];
    this.levelButton.replaceChildren(el("span", {}, one.name), el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
    this.levelButton.classList.toggle("is-apps", level === 3);
    this.levelButton.classList.toggle("is-closed", level === 1);
  }

  /** The chat's level: the three to choose from, and nothing else. */
  #fillLevels() {
    const chat = this.chat;
    const now = this.#level(chat);
    this.levelPanel.replaceChildren(el("div", { class: "ui-model-list" }, ...LEVELS.map((one) => {
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": one.level === now ? "true" : undefined },
        el("span", { class: "ui-model-name" }, one.name), el("span", { class: `ui-note ui-level-says${one.level === 3 ? " is-warning" : ""}` }, one.says));
      pick.addEventListener("click", () => {
        this.levelPanel.hidePopover();
        void this.#chooseLevel(chat, one.level);
      });
      return el("div", { class: `ui-model-row${one.level === now ? " is-current" : ""}` }, pick);
    })));
  }

  /** The sites a chat may reach at Limited web: its own, and those a credential names. @param {Chat} chat */
  #sitesOf(chat) {
    return [...new Set([...this.#rules(chat).sites, ...credentialSites()])];
  }

  /** Let a chat reach a site its agent was refused. @param {Chat} chat @param {string} host */
  async #allowSite(chat, host) {
    const site = siteOf(host);
    const rules = this.#rules(chat);
    if (!rules.sites.includes(site)) await this.#changeRules(chat, { sites: [...rules.sites, site] });
    // An agent that stopped (to ask for the site) goes on: it is told the site is allowed ([Environment]), and no
    // message is made up; one still at work is told before its next step.
    const idle = chat.id && !chat.controller && !chat.busy && !chat.starting && !chat.compacting && chat.state.items.length;
    if (chat === this.chat) toast(`This chat may now reach ${site}.${idle ? " The agent goes on." : ""}`);
    if (idle) await this.#turn(chat, []);
  }

  /**
   * The sites a chat may reach at Limited web, to see, add and remove: those of the chat (written in its messages, or
   * added here), and those a credential names (allowed in every chat; changed under Settings › Credentials).
   * @param {Chat} chat
   */
  #sitesDialog(chat) {
    const body = el("div", { class: "dialog-form ui-sites-dialog" });
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog ui-wide-dialog", "aria-labelledby": "ui-sites-title" }, body));
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
    });
    const draw = () => {
      const rules = this.#rules(chat);
      const named = credentialSites().filter((site) => !rules.sites.includes(site));
      const input = /** @type {HTMLInputElement} */ (el("input", { type: "text", class: "ui-site-input", placeholder: "example.org",
        spellcheck: "false", "aria-label": "A site this chat may reach" }));
      const error = el("p", { class: "form-error", role: "alert" });
      error.hidden = true;
      const form = el("form", { class: "ui-site-add" }, input, el("button", { type: "submit", class: "button button-small" }, "Add"));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const site = siteOf(input.value.replace(/^\s*[a-z]+:\/\//i, "").replace(/[/?#:].*$/, ""));
        if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/.test(site)) {
          error.textContent = `"${input.value}" is not a site (as example.org).`;
          error.hidden = false;
          return;
        }
        if (!this.#rules(chat).sites.includes(site)) await this.#changeRules(chat, { sites: [...this.#rules(chat).sites, site] });
        draw();
        /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
      });
      const own = rules.sites.map((site) => {
        const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": `Remove ${site}`, title: `Remove ${site}` }, icon("close"));
        remove.addEventListener("click", async () => {
          await this.#changeRules(chat, { sites: this.#rules(chat).sites.filter((one) => one !== site) });
          draw();
        });
        return el("li", { class: "ui-site" }, el("span", {}, site), remove);
      });
      const manage = el("button", { type: "button", class: "link-button ui-note" }, "Change them under Settings › Credentials");
      manage.addEventListener("click", () => {
        dialog.close();
        credentialsDialog();
      });
      const done = el("button", { type: "button", class: "button button-primary" }, "Done");
      done.addEventListener("click", () => dialog.close());
      body.replaceChildren(...[el("h2", { id: "ui-sites-title" }, "Allowed sites"),
        el("p", { class: "ui-connect-lead" }, "At Limited web this chat's agent reaches only these sites (and the "
          + "addresses under them). A site you write in a message is added when you send it."),
        form, error,
        el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "This chat"),
          own.length ? el("ul", { class: "ui-site-list" }, ...own) : el("p", { class: "ui-note" }, "None yet.")),
        named.length ? el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "From your credentials, in every chat"),
          el("ul", { class: "ui-site-list" }, ...named.map((site) => el("li", { class: "ui-site is-credential" }, el("span", {}, site)))),
          manage) : null,
        el("div", { class: "form-actions" }, done)].filter((part) => part !== null));
    };
    draw();
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
  }

  /** @param {Chat} chat @param {1 | 2 | 3} level */
  async #chooseLevel(chat, level) {
    if (this.#level(chat) === level) return;
    await this.#changeRules(chat, { level });
    toast(`${LEVELS[level - 1].name}: ${LEVELS[level - 1].says}`);
  }

  /** The report stylesheet of pages, and its hash (core/report.js). @returns {Promise<{css: string, hash: string}>} */
  #reportStyle() {
    this.pageStyle ??= fetch(new URL("../../css/report.css", import.meta.url)).then(async (response) => {
      if (!response.ok) throw new Error("The page stylesheet could not be loaded.");
      const css = (await response.text()).replace(/\r\n?/g, "\n"); // as the HTML parser gives it, so its hash matches
      return { css, hash: `sha256-${btoa(String.fromCharCode(...sha256(new TextEncoder().encode(css))))}` };
    });
    this.pageStyle.catch(() => { this.pageStyle = null; });
    return this.pageStyle;
  }

  /**
   * An HTML file shown as a page, in a chat without apps: cleaned (core/report.js) and shown with no scripts, loading
   * nothing. @param {Chat} chat @param {string} path @param {string} html
   * @returns {Promise<{title: string, tables: number, charts: number, left: string, empty: boolean}>}
   */
  async #showPage(chat, path, html) {
    const cleaned = cleanReport(html, await this.#reportStyle());
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame ui-page", title: path }));
    frame.setAttribute("sandbox", ""); // no scripts, no origin, no forms, no navigation of anything else
    frame.srcdoc = cleaned.document;
    this.#setShown(chat, path, frame);
    if (frame.classList.contains("is-arriving")) {
      chat.panel.host.append(frame);
      frame.addEventListener("load", () => {
        frame.classList.remove("is-arriving");
        frame.dispatchEvent(new Event("ui-arrived"));
      }, { once: true });
    } else chat.panel.host.replaceChildren(frame);
    if (chat === this.chat) this.#drawAppBar();
    return { title: cleaned.title, tables: cleaned.tables, charts: cleaned.charts, emptyCharts: cleaned.emptyCharts,
      emptyTables: cleaned.emptyTables, left: removedText(cleaned.removed), empty: cleaned.empty };
  }

  #drawRail() {
    const working = new Set([...this.open.values()].filter((chat) => chat.controller).map((chat) => /** @type {string} */ (chat.id)));
    const listed = this.store.listChats().filter((chat) => chat.started !== false || chat.id === this.chat.id);
    this.rail.update(/** @type {any} */ (listed), this.chat.id, working);
    const meta = this.chat.id ? this.store.chats.get(this.chat.id) : null;
    this.title.textContent = meta?.title ?? "";
    document.title = meta ? `${meta.title} · ${text.appName}` : text.appName;
  }

  /** Show a chat (or a new one: it starts with the first message or file). The chat left keeps working. @param {string | null} id */
  async #openChat(id) {
    const asked = (this.asked = (this.asked ?? 0) + 1);
    if (id && id === this.chat.id) return;
    /** @type {Chat} */
    let chat;
    if (id && this.open.has(id)) {
      chat = /** @type {Chat} */ (this.open.get(id));
    } else if (id && this.store.chats.has(id)) {
      const { items, outcome } = await this.store.load(id);
      if (asked !== this.asked) return; // another chat was asked for meanwhile
      const meta = this.store.chats.get(id);
      setRules(id, { level: meta?.level ?? DEFAULT_RULES.level,
        sites: meta?.sites ?? [...new Set(items.flatMap((item) => (item.type === "user" ? sitesIn(item.text) : [])))] });
      chat = this.open.get(id) ?? this.#newChat(id, items);
      if (outcome && !chat.state.outcome) chat.state.outcome = outcome;
      if (!chat.draft) chat.draft = savedDraft(id); // what was being written when the page closed
      this.open.set(id, chat);
    } else {
      if (id) history.replaceState(null, "", location.pathname);
      if (!this.chat.id) { // already a new chat
        this.#redraw();
        if (!window.matchMedia(NARROW).matches) this.composer.focus();
        return;
      }
      chat = this.blank ?? this.#newChat(null, []); // the new chat left unsent keeps its draft
      this.blank = null;
    }
    const left = this.chat;
    this.#expand(false);
    left.scroll = this.scroller.scrollTop;
    if (!left.id) this.blank = left;
    left.panel.host.classList.add("is-away");
    left.panel.host.inert = true;
    // An app the person leaves stops (no sound, no keys taken) unless the agent is testing it; it runs again on return.
    if (left.panel.frame && !left.panel.testing) {
      left.panel.frame.remove();
      left.panel.frame = null;
      left.panel.resting = true;
    }
    this.chat = chat;
    chat.panel.host.classList.remove("is-away");
    chat.panel.host.inert = false;
    this.store.show(chat.id);
    this.transcript.forget();
    this.composer.reset();
    this.composer.setText(chat.draft);
    this.composer.setChips(chat.chips);
    this.#redraw();
    if (chat.scroll === undefined) this.transcript.stickToBottom();
    else {
      this.scroller.scrollTop = chat.scroll;
      this.transcript.stick = this.scroller.scrollHeight - chat.scroll - this.scroller.clientHeight < 48;
    }
    this.transcript.jump.hidden = this.transcript.stick || !chat.state.messages.length;
    if (!window.matchMedia(NARROW).matches) this.composer.focus();
    if (chat.panel.resting && chat.panel.shown) {
      chat.panel.resting = false;
      void this.#show(chat, chat.panel.shown);
    } else if (!chat.panel.shown) { // the newest app the agent made runs at once (not a page it fetched)
      const app = this.store.list().find((file) => /\.html?$/i.test(file.path) && !file.path.startsWith("fetched/"));
      if (app) void this.#show(chat, app.path);
    }
    this.#openSide(chat.side ?? (!sideClosed() && Boolean(chat.panel.shown) && !window.matchMedia(COVERS).matches));
    this.#openFiles(!filesClosed() && this.store.list().length > 0 && !window.matchMedia(COVERS).matches);
  }

  /** Show or hide the preview beside the chat (over it on a narrow screen, in place of the file list). @param {boolean} open */
  #openSide(open) {
    this.side.inert = !open;
    this.shell.classList.toggle("side-open", open);
    if (open && window.matchMedia(COVERS).matches) this.#openFiles(false);
  }

  /** Show or hide the chat's file list beside the chat (over it on a narrow screen). @param {boolean} open */
  #openFiles(open) {
    this.filesPane.inert = !open;
    this.shell.classList.toggle("files-open", open);
    this.sideToggle.setAttribute("aria-expanded", String(open));
    if (open && window.matchMedia(COVERS).matches) this.#openSide(false);
  }

  /** The panel's width follows the grip, and is remembered. @param {HTMLElement} grip */
  #resizable(grip) {
    grip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      this.shell.classList.add("is-resizing"); // the app's frame must not swallow the pointer meanwhile
      const move = (/** @type {PointerEvent} */ e) => {
        const room = (this.side.parentElement?.clientWidth ?? window.innerWidth) - 360; // the chat keeps 360 px
        const width = Math.max(320, Math.min(window.innerWidth - e.clientX, room));
        this.shell.style.setProperty("--side-width", `${Math.round(width)}px`);
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        this.shell.classList.remove("is-resizing");
        try {
          localStorage.setItem("side-width", this.shell.style.getPropertyValue("--side-width"));
        } catch { /* not remembered */ }
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("lostpointercapture", up, { once: true }); // up, cancelled, or the window left
    });
  }

  #redraw() {
    this.#drawLevel();
    this.#drawRail();
    this.#drawFiles();
    this.#drawAppBar();
    this.#draw();
  }

  /** The chat shown, made now if it is new (its first message or file starts it). @param {string} title */
  async #started(title) {
    const chat = this.chat;
    if (chat.id) return chat;
    const rules = { ...this.#rules(chat) };
    const meta = await this.store.newChat(title, rules);
    setRules(meta.id, rules); // what its agent may do, from now on by its id
    chat.id = meta.id;
    chat.state.chat.id = meta.id;
    this.open.set(meta.id, chat);
    if (this.chat === chat) history.replaceState(null, "", `#${meta.id}`); // no hashchange: it is shown already
    this.#drawRail();
    return chat;
  }

  /**
   * A better title than the first words, written by the model in the background.
   * @param {string} id @param {string} message what the chat is about (the first message, or more)
   */
  async #writeTitle(id, message) {
    const first = this.store.chats.get(id)?.title;
    try {
      const result = await runModelStep({ callPrefix: "title",
        request: { ...buildRequest({ model: this.config.model || MODEL_ID, system: TITLE_PROMPT, tools: [], maxTokens: 1024,
          items: [{ id: "title", type: "user", text: message.slice(0, 6000) }] }), ...(this.config.side_extra ?? {}) } });
      const line = result.text.split("\n").map((one) => one.trim()).find(Boolean) ?? "";
      const title = line.replace(/[*_`#>]+/g, "").replace(/^(title|titel)\s*:\s*/i, "")
        .replace(/^["'“”«»\s]+|["'“”«»\s.]+$/g, "").slice(0, 80);
      const now = this.store.chats.get(id);
      if (title && now && now.titled !== "user" && (now.title === first || now.titled === "model")) await this.store.rename(id, title, "model");
    } catch { /* the first words stay the title */ }
  }

  /** @param {"all" | "live"} [change] */
  #draw(change = "all") {
    const { state, controller } = this.chat;
    this.transcript.update(state, change);
    this.empty.hidden = state.messages.length > 0;
    this.composer.update({ running: Boolean(controller), stopping: Boolean(controller?.signal.aborted), disabled: false });
    this.errorButton.disabled = Boolean(controller); // the agent is at work: it takes errors when it is done
    this.#drawQueue();
    this.#drawAsks();
    if (change === "all") this.#drawContext();
    const outcome = state.outcome;
    this.notices.replaceChildren();
    if (this.chat.busy) {
      this.notices.append(el("div", { class: "notice-inline ui-compacting", role: "status" },
        el("span", { class: "dots", "aria-hidden": "true" }), el("span", {}, "Preparing the attached images for the model…")));
    }
    if (this.chat.editing) {
      const cancel = el("button", { type: "button", class: "button button-small button-quiet" }, "Cancel");
      cancel.addEventListener("click", () => {
        this.chat.editing = undefined;
        this.chat.draft = "";
        this.chat.chips = [];
        keepDraft(this.chat.id, "");
        this.composer.setText("");
        this.composer.setChips([]);
        this.#draw();
      });
      this.notices.append(el("div", { class: "notice-inline", role: "status" },
        el("span", {}, controller ? "Editing your message: sending it stops the agent, and replaces the message and "
          + "everything after it." : "Editing your message: sending it replaces it and everything after it."), cancel));
    }
    if (this.chat.compacting) {
      this.notices.append(el("div", { class: "notice-inline ui-compacting", role: "status" },
        el("span", { class: "dots", "aria-hidden": "true" }),
        el("span", {}, "Compacting: the model is summarizing the conversation so far, so the chat can go on…")));
    }
    if (outcome && !controller) {
      // the person's message has no answer yet (after it only notes to the agent and compactions)
      const last = state.items.findLast((item) => item.type !== "note");
      const unanswered = ["user", "compaction"].includes(last?.type ?? "") && outcome.kind !== "stopped";
      const again = el("button", { type: "button", class: "button button-small" }, unanswered ? "Try again" : "Continue");
      again.addEventListener("click", () => void this.#continue(this.chat, outcome.code === "max_tokens"
        ? "Your last answer was cut off at the length limit before it finished. Do it in smaller steps: write a small "
          + "working version first, then add to it with edit_file."
        : "Continue where you stopped.", true));
      const said = outcome.code === "steps" ? "The agent has taken many steps in a row. It can go on from where it is."
        : outcome.kind === "stopped" ? "The agent was stopped. It can go on from where it was."
          : outcome.message || "Something went wrong.";
      this.notices.append(el("div", { class: "notice-inline", role: outcome.kind === "stopped" ? "status" : "alert" },
        outcome.answer ? answerView(said, outcome.answer) : el("span", {}, said), outcome.retryable ? again : null));
    }
  }

  /** Continue a chat: a message of its own, which leaves what the person is writing alone. @param {Chat} chat @param {string} message */
  async #continue(chat, message, resume = false) {
    if (chat.controller || !chat.id) return;
    // Continue: calls a Stop left unrun run first; then the model goes on with their results.
    const calls = resume ? pendingCalls(chat.state) : [];
    if (calls.length) {
      await this.#turn(chat, [], calls);
      return;
    }
    const last = chat.state.items.findLast((item) => item.type !== "note"); // a note to the agent is not an answer
    if (resume && (last?.type === "user" || last?.type === "tool_result" || last?.type === "compaction")) {
      await this.#turn(chat, []); // the model answers again from where it was: no message is made up
      return;
    }
    /** @type {import("../core/protocol.js").UserItem} */
    const item = { id: newId(), type: "user", text: message };
    addMessage(chat.state, item.id, message, []);
    this.transcript.stickToBottom();
    await this.#turn(chat, [item]);
  }

  /** What the person wrote: sent at once, or put in the chat's queue while its agent works. @param {string} message */
  async #send(message) {
    const chat = this.chat;
    if (!message.trim() && !chat.chips.some((chip) => chip.state === "ready")) return;
    const files = chat.chips.filter((chip) => chip.state === "ready" && chip.path)
      .map((chip) => ({ wid: "", workspace: "", path: /** @type {string} */ (chip.path), size: chip.size }));
    // A message that does not fit in the context window on its own is not sent: the words stay.
    const alone = estimate(this.#request("", [{ id: "", type: "user", text: message, files }]), chat.ratio ?? 1).total;
    if (alone > this.#window()) {
      toast(`Too long to send: about ${tokensText(alone)} tokens with the instructions, and the context window is `
        + `${tokensText(this.#window())}. Attach it as a file instead; the agent reads files in parts.`, { error: true });
      return;
    }
    const command = /^\/compact\b\s*([\s\S]*)$/i.exec(message.trim());
    if (command) {
      if (await this.#compactNow(chat, command[1].trim())) this.composer.sent(message); // refused: the words stay
      return;
    }
    chat.chips = [];
    chat.draft = "";
    keepDraft(chat.id, "");
    this.composer.sent(message);
    this.composer.setChips([]);
    if (chat.editing) {
      const editing = chat.editing;
      chat.editing = undefined;
      if (chat.controller) { // the agent at work stops first; what it did is kept until the edit replaces it
        chat.controller.abort();
        this.#draw();
        await chat.finished;
      }
      const at = chat.state.items.findIndex((item) => item.id === editing.id);
      const kept = editing.files;
      if (at >= 0) {
        chat.state.items = chat.state.items.slice(0, at);
        chat.state.messages = messagesOf(chat.state.items);
        chat.state.outcome = null;
        await this.store.saveItems(/** @type {string} */ (chat.id), chat.state.items, null);
        void this.#post(chat, message, [...kept.filter((file) => !files.some((one) => one.path === file.path)), ...files]);
        return;
      }
    }
    if (chat.controller || chat.busy || chat.starting || chat.compacting) {
      chat.queue.push({ id: newId(), text: message, files });
      this.#drawQueue();
      return;
    }
    void this.#post(chat, message, files); // the composer is free at once
  }

  /**
   * The sites the agent of the chat shown asks to reach (it was refused them at Limited web), each with Allow (the
   * chat may reach it, and a stopped agent goes on) and Ignore. One allowed meanwhile, or another level, ends it.
   */
  #drawAsks() {
    const chat = this.chat;
    const sites = this.#sitesOf(chat);
    chat.asks = this.#level(chat) === 2 ? (chat.asks ?? []).filter((host) => !siteAllowed(host, sites)) : [];
    this.asksView.hidden = !chat.asks.length;
    this.asksView.replaceChildren(...chat.asks.map((host) => {
      const allow = el("button", { type: "button", class: "button button-small" }, "Allow");
      allow.addEventListener("click", () => void this.#allowSite(chat, host));
      const ignore = el("button", { type: "button", class: "button button-small button-quiet" }, "Ignore");
      ignore.addEventListener("click", () => {
        chat.asks = (chat.asks ?? []).filter((one) => one !== host);
        this.#drawAsks();
      });
      return el("li", { class: "ui-ask" }, el("span", { class: "ui-ask-text" }, "The agent asks to reach ", el("strong", {}, host)),
        allow, ignore);
    }));
  }

  /** Send the queue now: the agent stops, and every message waiting goes at once, as one. @param {Chat} chat */
  #sendNow(chat) {
    if (!chat.queue.length) return;
    if (chat.controller) {
      chat.sendAll = true; // sent as soon as the stopped turn has ended
      chat.controller.abort();
      this.#draw();
    } else if (!chat.busy && !chat.starting && !chat.compacting) {
      const all = this.#takeQueue(chat);
      void this.#post(chat, all.text, all.files);
    }
  }

  /** Every message of a chat's queue, as one (in the order written), and the queue emptied. @param {Chat} chat */
  #takeQueue(chat) {
    const queued = chat.queue;
    chat.queue = [];
    if (this.chat === chat) this.#drawQueue();
    const files = queued.flatMap((one) => one.files).filter((file, i, all) => all.findIndex((other) => other.path === file.path) === i);
    return { text: queued.map((one) => one.text).filter((text) => text.trim()).join("\n\n"), files };
  }

  /** The queue of the chat shown: each message with remove, and under the last one how to send it now. */
  #drawQueue() {
    const chat = this.chat;
    this.queueView.hidden = !chat.queue.length;
    const now = el("button", { type: "button", class: "ui-queue-now" }, `${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter to send now`);
    now.addEventListener("click", () => this.#sendNow(chat));
    this.queueView.replaceChildren(...chat.queue.map((queued) => {
      const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": "Remove from the queue",
        title: "Remove from the queue" }, icon("close"));
      remove.addEventListener("click", () => {
        chat.queue = chat.queue.filter((one) => one !== queued);
        this.#drawQueue();
      });
      return el("li", { class: "ui-queued" }, el("span", { class: "ui-queued-label" }, "Queued"),
        el("span", { class: "ui-queued-text", title: queued.text }, queued.text),
        queued.files.length ? el("span", { class: "ui-queued-files" }, `${queued.files.length} file${queued.files.length === 1 ? "" : "s"}`) : null,
        remove);
    }), ...(chat.queue.length ? [el("li", { class: "ui-queue-foot" }, now)] : []));
  }

  /**
   * Send a message of a chat now: it starts its turn.
   * @param {Chat} chat @param {string} message @param {import("../core/protocol.js").AttachedFile[]} files
   */
  async #post(chat, message, files) {
    const first = !chat.state.items.length;
    if (!chat.id) {
      chat.starting = true; // until the chat exists: a second send in it meanwhile waits in its queue
      const started = await this.#started(firstWords(message)).finally(() => (chat.starting = false));
      if (started !== chat) return;
    }
    // The sites the message names: this chat may reach them at Limited web from now on.
    const rules = this.#rules(chat);
    const found = sitesIn(message).filter((site) => !rules.sites.includes(site));
    if (found.length) {
      await this.#changeRules(chat, { sites: [...rules.sites, ...found] });
      if (rules.level === 2 && chat === this.chat) {
        toast(`This chat may now reach ${found.join(", ")}.`, { action: { label: "Edit", run: () => this.#sitesDialog(chat) } });
      }
    }
    /** @type {import("../core/protocol.js").ImageRef[]} */
    const images = [];
    // The message shows at once; the images the model will see join it as they are made (before the turn starts).
    const seeing = this.config.vision && files.some((file) => /\.(png|jpe?g|gif|webp|svg|bmp|pdf)$/i.test(file.path));
    /** @type {import("../core/protocol.js").UserItem} */
    const item = { id: newId(), type: "user", text: message, ...(files.length ? { files } : {}), ...(seeing ? { images } : {}) };
    addMessage(chat.state, item.id, message, files, images);
    if (chat === this.chat) {
      this.transcript.stickToBottom();
      this.#draw();
    }
    if (seeing) chat.busy = true; // a message sent meanwhile waits in the queue
    if (seeing) { // the images among the files, as the model sees them: as many as fit in 40% of the context window,
      // and with the message in all of it
      const ratio = chat.ratio ?? 1;
      const room = Math.min(this.#window() * 0.4, this.#window() - estimate(this.#request("", [{ ...item, images: [] }]), ratio).total);
      const fits = (/** @type {import("../core/protocol.js").ImageRef} */ image) => imageTokens([...images, image]) * ratio <= room;
      for (const file of files) {
        const stored = this.store.get(file.path, chat.id);
        if (!stored) continue;
        try {
          if (/^image\/(png|jpeg|gif|webp|svg\+xml|bmp)$/.test(stored.type)) {
            const image = await makeImage(stored.bytes, stored.type, file.path, file.path);
            if (!fits(image)) break;
            images.push(image);
          } else if (stored.type === "application/pdf" || /\.pdf$/i.test(file.path)) {
            // The model sees a PDF's first pages as they look, as people do, besides reading its words.
            for (let page = 1; page <= PDF_PAGES_SEEN && images.length < MAX_IMAGES; page++) {
              const png = await this.sandbox.pdfImage(stored.bytes, file.path, page, null).catch(() => null);
              if (!png) break; // no such page
              if (page > 1 && await looksBlank(png, "image/png")) continue; // an empty page shows the model nothing
              const image = await makeImage(png, "image/png", `${file.path}, page ${page}`, `${file.path}#page=${page}`);
              if (!fits(image)) break;
              images.push(image);
            }
          }
        } catch { /* not readable as a picture: it stays a file */ }
        if (images.length >= MAX_IMAGES) break;
        if (chat === this.chat) this.#draw();
      }
      if (!images.length) delete item.images;
      chat.busy = false;
    }
    if (first) {
      const id = /** @type {string} */ (chat.id);
      const named = this.store.chats.get(id)?.title;
      if (message.trim() && chat.chips.length === 0 && files.length && named === (files.length === 1 ? files[0].path : `${files.length} files`)) {
        await this.store.rename(id, firstWords(message), "words");
      }
    }
    await this.#turn(chat, [item]);
    // The title: written by the model after the first message and its answer, and again after the second.
    const exchanges = chat.state.items.filter((one) => one.type === "user").length;
    if (chat.id && exchanges <= 2) void this.#writeTitle(chat.id, this.#conversation(chat));
  }

  /** The chat so far, short, for its title: each message, the agent's answer to it, and the files. @param {Chat} chat */
  #conversation(chat) {
    const parts = [];
    let answer = "";
    for (const item of chat.state.items) {
      if (item.type === "user") {
        if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
        answer = "";
        const attached = (item.files ?? []).map((file) => file.path);
        parts.push(`The user wrote: ${item.text.slice(0, 2000)}${attached.length ? `\n[Attached files: ${attached.join(", ")}]` : ""}`);
      } else if (item.type === "assistant" && item.text) answer = item.text;
    }
    if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
    const made = chat.id ? this.store.list(chat.id).map((file) => file.path).slice(0, 8) : [];
    if (made.length) parts.push(`Files in the chat: ${made.join(", ")}`);
    return parts.join("\n\n");
  }

  /**
   * One turn of a chat, which goes on whichever chat is shown.
   * @param {Chat} chat @param {import("../core/protocol.js").Item[]} begin
   * @param {{call_id: string, name: string, input: Record<string, unknown>}[]} [rerun] calls to run first (Continue)
   */
  async #turn(chat, begin, rerun = []) {
    const chatId = /** @type {string} */ (chat.id);
    const state = chat.state;
    const draw = (/** @type {"all" | "live"} */ change = "all") => {
      if (this.chat === chat) this.#draw(change);
    };
    const controller = new AbortController();
    chat.controller = controller;
    /** @type {() => void} */
    let ended = () => {};
    chat.finished = new Promise((resolve) => (ended = resolve));
    state.outcome = null;
    this.#drawRail();
    draw();
    const history = state.items;
    const progress = [...history, ...begin];
    chat.progress = progress;
    // Saved as interrupted while it works: a reload or a closed tab finds Continue there (the end saves how it ended).
    const keep = () => void this.store.saveItems(chatId, [...progress], INTERRUPTED);
    keep();
    /** @type {import("../core/loop.js").ToolListener} */
    const onTool = (callId, phase, done) => {
      if (phase === "done" && done) {
        progress.push(done);
        keep();
      }
      showToolPhase(state, callId, phase, done);
      draw();
    };
    if (rerun.length) {
      try {
        await runTools(this.#toolsOf(chat), rerun, controller.signal, onTool, newId, begin);
      } catch { /* Stopped again: what finished is kept, the model is not asked */ }
    }
    const result = controller.signal.aborted
      ? { status: /** @type {const} */ ("stopped"), items: [...begin], usage: null, error: null }
      : await runTurn({
      history, start: begin, tools: this.#toolsOf(chat), offered: offeredTools(this.config), modelId: this.config.model || MODEL_ID, newId,
      signal: controller.signal,
      prepare: (all, signal) => this.#prepare(chat, all, signal),
      onItem: (item) => {
        progress.push(item);
        keep();
        state.messages.push(...messagesOf([item]));
        draw();
      },
      onUsage: (usage) => {
        if (chat.sent && usage.input_tokens > 0) chat.ratio = Math.min(3, Math.max(0.3, usage.input_tokens / chat.sent));
        if (this.chat === chat) this.#drawContext();
      },
      step: async (items, signal, onEvent) => {
        const request = this.#request(chatId, items);
        chat.sent = estimate(request).total;
        return runModelStep({ request, callPrefix: `call_${newId()}`, signal, onEvent });
      },
      onStepStart: () => {
        startStep(state);
        draw();
      },
      onEvent: (event) => {
        if (applyEvent(state, event)) draw("live");
      },
      onStepEnd: (item) => {
        if (item.text || item.thinking || item.tool_calls.length) {
          progress.push(item);
          keep();
        }
        endStep(state, item);
        draw();
      },
      onTool,
      onFailure: (error) => {
        failStep(state, error);
        draw();
      },
    }).catch((error) => ({ status: /** @type {const} */ ("failed"), items: [], usage: null,
      error: { code: "failed", message: String(error?.message || error), retryable: true } }));
    const items = [...history, ...result.items];
    chat.controller = null;
    chat.progress = undefined;
    const outcome = state.outcome;
    state.items = items;
    state.messages = messagesOf(items);
    state.run = null;
    if (result.status === "stopped") stopTools(state); // marks the calls that never ran (and sets an outcome, replaced below)
    state.outcome = result.status === "failed" ? (outcome ?? { kind: "failed", ...result.error })
      : result.status === "stopped" ? { kind: "stopped", code: controller.signal.aborted ? "stopped" : "steps", message: "",
        retryable: true } : null;
    await this.store.saveItems(chatId, items, state.outcome);
    ended();
    this.#drawRail();
    draw();
    // The app as the person will use it, not as the agent's last test left it.
    if (chat.panel.tested && chat.panel.shown && chat.panel.frame && /\.(html?|svg)$/i.test(chat.panel.shown)) {
      chat.panel.tested = false;
      void this.#show(chat, chat.panel.shown);
    }
    if (chat.sendAll && chat.queue.length) { // send now: all of the queue, as one message
      chat.sendAll = false;
      const all = this.#takeQueue(chat);
      void this.#post(chat, all.text, all.files);
      return;
    }
    chat.sendAll = false;
    const next = result.status === "done" ? chat.queue[0] : undefined;
    if (next) {
      chat.queue = chat.queue.filter((one) => one !== next);
      if (this.chat === chat) this.#drawQueue();
      void this.#post(chat, next.text, next.files);
      return;
    }
    if (this.chat !== chat && !controller.signal.aborted) {
      const title = this.store.chats.get(chatId)?.title ?? "A chat";
      toast(result.status === "failed" ? `"${title}" stopped with a problem`
        : result.status === "stopped" ? `"${title}" paused after many steps` : `"${title}" is done`,
        { error: result.status === "failed" });
    }
  }

  #stop() {
    this.chat.controller?.abort();
    this.#draw();
  }

  /**
   * Put a message of the chat back in the composer, to change and send again. While the agent works it goes on until
   * the changed message is sent (sending it stops the agent); Cancel leaves it at work.
   * @param {Chat} chat @param {string} id
   */
  #editMessage(chat, id) {
    const item = (chat.progress ?? chat.state.items).find((one) => one.id === id); // the turn at work holds its message
    if (item?.type !== "user") return;
    chat.editing = { id, files: [] };
    chat.chips = (item.files ?? []).filter((file) => this.store.get(file.path, chat.id))
      .map((file) => ({ key: newId(), name: file.path, size: file.size, state: /** @type {const} */ ("ready"), path: file.path }));
    this.composer.setChips(chat.chips);
    this.composer.setText(item.text);
    chat.draft = item.text;
    this.composer.focus();
    this.#draw();
  }

  /** The last answer written again: the turn after the last message runs anew. @param {Chat} chat */
  async #retry(chat) {
    if (chat.controller || !chat.id) return;
    const at = chat.state.items.findLastIndex((item) => item.type === "user");
    if (at < 0) return;
    chat.state.items = chat.state.items.slice(0, at + 1);
    chat.state.messages = messagesOf(chat.state.items);
    chat.state.outcome = null;
    await this.store.saveItems(chat.id, chat.state.items, null);
    this.transcript.stickToBottom();
    await this.#turn(chat, []);
  }

  #drawModel() {
    this.modelButton.replaceChildren(el("span", {}, this.connection.name), el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
    const effort = effortOf(this.connection);
    this.effortButton.hidden = !effort;
    if (!effort) {
      if (this.effortPanel.matches(":popover-open")) this.effortPanel.hidePopover();
      return;
    }
    this.effortButton.replaceChildren(el("span", {}, `Effort: ${effortName(effort.value)}`),
      el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
  }

  /** The model's levels: choose one, for this model, from the agent's next step. */
  #fillEffort() {
    const c = this.connection;
    const effort = effortOf(c);
    if (!effort) return;
    this.effortPanel.replaceChildren(el("p", { class: "ui-note ui-effort-lead" },
      `How much ${c.name} thinks before each step (${effort.field}). A change counts from the agent's next step.`),
    el("div", { class: "ui-model-list" }, ...effort.choices.map((value) => {
      const current = value === effort.value;
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": current ? "true" : undefined },
        el("span", { class: "ui-model-name" }, effortName(value)),
        value === "" ? el("span", { class: "ui-note" }, "Sends nothing: the model's own default.") : null);
      pick.addEventListener("click", () => {
        this.effortPanel.hidePopover();
        this.#chooseEffort(value);
      });
      return el("div", { class: `ui-model-row${current ? " is-current" : ""}` }, pick);
    })));
  }

  /** Think this much with the model in use, from the agent's next step (kept for that model). @param {string} value */
  #chooseEffort(value) {
    const c = this.connection;
    if (effortOf(c)?.value === value) return;
    chooseEffort(c.id, value);
    this.#changedModel({ ...c, effortChoice: value });
  }

  /**
   * The model in use, changed (not another chosen): its menus and what the next step sends.
   * @param {import("../runtime/connection.js").Connection} c
   */
  #changedModel(c) {
    this.connection = c;
    setConnection(c);
    Object.assign(this.config, configOf(c));
    this.#drawModel();
    if (this.modelPanel.matches(":popover-open")) this.#fillModels();
  }

  /** The models connected in this browser: use one, change one (or remove it there), add one. */
  #fillModels() {
    const kept = connections();
    const rows = kept.map((c) => {
      const current = c.id === this.connection.id;
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": current ? "true" : undefined },
        el("span", { class: "ui-model-name" }, c.name), el("span", { class: "ui-note" }, modelNote(c)));
      pick.addEventListener("click", () => {
        this.modelPanel.hidePopover();
        if (!current) this.#useModel(c);
      });
      return el("div", { class: `ui-model-row${current ? " is-current" : ""}` }, pick);
    });
    const manage = el("button", { type: "button", class: "button button-small button-quiet" }, "Add or change models…");
    manage.addEventListener("click", () => {
      this.modelPanel.hidePopover();
      this.#modelsDialog();
    });
    // the effort of the model in use, here too: a narrow screen has no room for its own menu beside the model
    const effort = effortOf(this.connection);
    const line = effort ? el("div", { class: "ui-effort-line", role: "group", "aria-label": `How much ${this.connection.name} thinks` },
      el("span", {}, "Effort"),
      el("div", { class: "ui-segments" }, ...effort.choices.map((value) => {
        const pick = el("button", { type: "button", "aria-pressed": String(value === effort.value), "data-effort": value },
          effortName(value));
        pick.addEventListener("click", () => this.#chooseEffort(value));
        return pick;
      }))) : null;
    // drawn again after a choice here: the focus stays on the level chosen (keyboard)
    const focusOn = /** @type {HTMLElement | null} */ (document.activeElement)?.closest?.(".ui-segments") ? effort?.value ?? null : null;
    this.modelPanel.replaceChildren(...[el("div", { class: "ui-model-list" }, ...rows), line, el("div", { class: "ui-model-add" }, manage)]
      .filter((node) => node !== null));
    if (focusOn !== null) /** @type {HTMLElement | null} */ (this.modelPanel.querySelector(`[data-effort="${CSS.escape(focusOn)}"]`))?.focus();
  }

  /**
   * Settings › Models: the models this browser has connected (change or remove one), those this installation offers
   * that are not connected yet, and Add a model.
   */
  #modelsDialog() {
    const body = el("div", { class: "dialog-form ui-models" });
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog ui-credentials-dialog", "aria-labelledby": "ui-models-title" }, body));
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
      this.rail.menuClosed();
    });
    const problem = el("p", { class: "form-error", role: "alert" });
    problem.hidden = true;
    const draw = () => {
      const kept = connections();
      const close = el("button", { type: "button", class: "button button-quiet" }, "Close");
      close.addEventListener("click", () => dialog.close());
      const add = el("button", { type: "button", class: "button button-primary" }, "Add a model");
      add.addEventListener("click", () => showForm(null));
      const offeredList = el("div", {});
      void offered().then((list) => {
        const fresh = list.filter((one) => one.shared && !connections().some((c) => c.preset === one.id));
        if (!fresh.length) return;
        offeredList.replaceChildren(el("p", { class: "ui-presets-label" }, "Offered by this installation"),
          el("ul", { class: "ui-credential-list" }, ...fresh.map((one) => {
            const connect = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "button button-small" }, "Connect"));
            connect.addEventListener("click", async () => {
              connect.disabled = true;
              problem.hidden = true;
              try {
                this.#useModel(await connectShared(one));
                draw();
              } catch (error) {
                problem.textContent = `Could not connect ${one.name}: ${error instanceof Error ? error.message : error}`;
                problem.hidden = false;
                connect.disabled = false;
              }
            });
            return el("li", { class: "ui-credential" }, el("div", { class: "ui-credential-text" },
              el("span", { class: "ui-model-name" }, one.name), el("span", { class: "ui-note" }, one.note ?? "No key needed.")), connect);
          })));
      });
      body.replaceChildren(el("h2", { id: "ui-models-title" }, "Models"),
        el("p", { class: "ui-connect-lead" }, "The models this browser can think with. Choose the one a chat uses beside Send."),
        el("ul", { class: "ui-credential-list" }, ...kept.map((c) => {
          const edit = c.preset ? null : el("button", { type: "button", class: "button button-small button-quiet",
            "aria-label": `Change ${c.name}` }, "Edit");
          edit?.addEventListener("click", () => showForm(c));
          // one the installation offers stays (removed, it would only be connected again): only one added here goes
          const remove = c.preset ? null : el("button", { type: "button", class: "button button-small button-quiet button-danger-text",
            "aria-label": `Remove ${c.name}` }, "Remove");
          remove?.addEventListener("click", () => this.#removeModel(c, () => (connections().length ? draw() : dialog.close())));
          return el("li", { class: "ui-credential" }, el("div", { class: "ui-credential-text" },
            el("span", { class: "ui-model-name" }, c.name + (c.id === this.connection.id ? " · in use" : "")),
            el("span", { class: "ui-note" }, modelNote(c))), edit, remove);
        })), offeredList, problem, el("div", { class: "form-actions" }, close, add));
    };
    /** Add a model (null) or change one, in the dialog; Cancel goes back to the list. @param {import("../runtime/connection.js").Connection | null} c */
    const showForm = (c) => {
      const { form, focus } = connectForm({ initial: c, onCancel: draw,
        onDone: (made) => {
          this.#useModel(made, Boolean(c) && c?.id !== this.connection.id);
          draw();
        },
        onRemove: c ? () => this.#removeModel(c, () => (connections().length ? draw() : dialog.close())) : undefined });
      body.replaceChildren(form);
      focus();
    };
    draw();
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLElement | null} */ (body.querySelector(".form-actions .button-primary"))?.focus();
  }

  /**
   * Remove a connected model, once the person confirms. @param {import("../runtime/connection.js").Connection} c
   * @param {() => void} [after] once it is removed (the Models dialog draws itself again)
   */
  #removeModel(c, after) {
    askDialog(document.body, { title: `Remove ${c.name}?`, confirm: "Remove", danger: true,
      body: "This browser forgets its address and settings (your password manager keeps what it kept). Your chats stay.",
      onConfirm: async () => {
        removeConnection(c.id);
        after?.();
        if (c.id !== this.connection.id) return;
        const next = activeConnection();
        if (next) this.#useModel(next);
        else location.reload(); // no model left: the page asks for one
      } });
  }

  /**
   * Think with another model from now on (a turn at work goes on with it from its next step). Its key, if it needs
   * one this page does not have, is asked for now.
   * @param {import("../runtime/connection.js").Connection} c @param {boolean} [quiet] a change to another model: no toast
   */
  #useModel(c, quiet = false) {
    if (quiet) { // another model changed, not chosen: the one in use stays in use
      useConnection(this.connection.id);
      return;
    }
    const same = c.id === this.connection.id;
    this.connection = c;
    useConnection(c.id);
    setConnection(c);
    Object.assign(this.config, configOf(c));
    for (const chat of [...this.open.values(), this.chat]) chat.tools = null; // view_image comes and goes with vision
    this.#drawModel();
    this.#draw();
    toast(same ? `${c.name} is saved.` : `The agent now thinks with ${c.name}.`);
    void modelKey(c);
  }

  /**
   * A request of an app (frames/netshim.js): an address of this site's own (a relative one, as "data.csv") is
   * the chat's file beside the app; any other goes through the web relay while the web is on.
   * @param {MessageEvent} event
   */
  async #appRequest(event) {
    const rendering = this.renders.get(/** @type {Window} */ (event.source));
    const chat = rendering?.chat ?? [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
    if (!chat) return;
    const { id, request } = event.data;
    const reply = (/** @type {object} */ body, /** @type {Transferable[]} */ transfer = []) =>
      /** @type {Window} */ (event.source).postMessage({ frameNet: 1, id, ...body }, "*", transfer);
    const method = String(request?.method || "GET").toUpperCase();
    let url;
    try {
      url = new URL(String(request?.url));
    } catch {
      return reply({ error: "That is not a web address." });
    }
    if (rendering) { // a site's page being read: everything it asks for is of its site, through the relay
      if (url.origin === location.origin) return reply({ error: "Not a file of the site." });
      rendering.pending++;
      rendering.requests++;
      try {
        const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
          body: request?.body instanceof ArrayBuffer ? request.body : null }, rendering.signal, /** @type {string} */ (chat.id));
        reply({ answer }, [answer.bytes]);
      } catch (error) {
        rendering.failed++;
        reply({ error: error instanceof Error ? error.message : String(error) });
      } finally {
        rendering.pending--;
        rendering.last = Date.now();
      }
      return;
    }
    if (url.origin === location.origin) { // relative to the app: a file of the chat
      const { path, file } = this.#appFile(chat, url);
      const empty = (/** @type {number} */ status, /** @type {string} */ statusText) =>
        reply({ answer: { status, statusText, url: url.href, headers: {}, bytes: new ArrayBuffer(0) } });
      if (method !== "GET" && method !== "HEAD") {
        chat.panel.webLog?.push(`${method} ${path} (a chat file) 405: an app cannot change files`);
        return empty(405, "Method Not Allowed");
      }
      chat.panel.webLog?.push(`${method} ${path} (a chat file) ${file ? 200 : 404}`);
      if (!file) return empty(404, "Not Found");
      const bytes = method === "HEAD" ? new ArrayBuffer(0) : file.bytes.slice(0);
      return reply({ answer: { status: 200, statusText: "OK", url: url.href, headers: { "content-type": file.type }, bytes } }, [bytes]);
    }
    try {
      if (this.#level(chat) < 3) throw new Error("This chat has no apps.");
      const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
        body: request?.body instanceof ArrayBuffer ? request.body : null }, undefined, /** @type {string} */ (chat.id));
      chat.panel.webLog?.push(`${method} ${answer.url} ${answer.status}`);
      reply({ answer }, [answer.bytes]);
    } catch (error) {
      chat.panel.webLog?.push(`${method} ${url.href} failed: ${error instanceof Error ? error.message : error}`);
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** What an app keeps in its localStorage (frames/app.html), kept with the chat for that file. @param {MessageEvent} event */
  #appKeeps(event) {
    const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
    const items = event.data.items;
    if (!chat?.id || !chat.panel.shown || !items || typeof items !== "object") return;
    if (chat.panel.testing || chat.panel.frame?.dataset.agent) { // what a test does to it is not kept: the person's app stays as they left it
      const note = "localStorage changed by the test: not kept (the user's app keeps what the user saved)";
      if (chat.panel.webLog && !chat.panel.webLog.includes(note)) chat.panel.webLog.push(note);
      return;
    }
    const kept = Object.fromEntries(Object.entries(items).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    if (JSON.stringify(kept).length > 6_000_000) return;
    void this.store.keepAppStorage(chat.id, chat.panel.shown, kept);
  }

  /**
   * A file an app downloads (an export it made): saved on the person's computer as any download is; during the
   * agent's test, noted in the report instead.
   * @param {MessageEvent} event
   */
  #appDownloads(event) {
    const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
    const { name, mime, bytes } = event.data;
    if (!chat || !(bytes instanceof ArrayBuffer)) return;
    const file = String(name || "download").replace(/[\\/]/g, "_").slice(0, 200);
    if (chat.panel.testing) {
      chat.panel.webLog?.push(`downloaded ${file} (${size(bytes.byteLength)}; not saved during a test, for the user it is)`);
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: String(mime || "application/octet-stream") }));
    const link = el("a", { href: url, download: file });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** An app opens an address (a link, window.open): see #appGoes. @param {MessageEvent} event @param {string} url */
  #appOpens(event, url) {
    const chat = [...this.open.values(), this.chat].find((one) => one.panel.frame?.contentWindow === event.source);
    if (chat && /^https?:\/\//i.test(url)) this.#appGoes(chat, url);
  }

  /**
   * Where an app sends the person (a link, window.open, location.href): a file of the chat (a relative address, as
   * "about.html") shows in the panel; an address elsewhere opens in a new tab while the web is on. During the agent's
   * test, it is noted in the report instead.
   * @param {Chat} chat @param {string} url
   */
  #appGoes(chat, url) {
    if (this.#isOwn(url)) {
      const { path, file } = this.#appFile(chat, new URL(url));
      if (chat.panel.testing) {
        chat.panel.webLog?.push(file ? `went to ${path} (a chat file; the panel shows it to the user, `
          + "not during a test: test it with its own open_page)" : `went to ${path}, which is not a chat file`);
      } else if (file) void this.#show(chat, path);
      else toast(`The app links to ${path}, which is not a file in this chat.`);
      return;
    }
    if (chat.panel.testing) chat.panel.webLog?.push(`opened ${url} (it opens in a new tab for the user; not during a test)`);
    else if (webFor(chat.id)) window.open(url, "_blank", "noopener,noreferrer");
    else toast(`The app tried to open ${url}, but this chat has no web.`);
  }

  /** An address of this site's own (an app's relative address resolves to one). @param {string} url */
  #isOwn(url) {
    try {
      return new URL(url).origin === location.origin;
    } catch {
      return false;
    }
  }

  /**
   * The chat's file an app names by a relative address. The app's page is at /frames/app/<its path>, so "data.csv"
   * of "site/index.html" arrives as /frames/app/site/data.csv: site/data.csv, or else (written as if from the top of
   * the chat's files) data.csv.
   * @param {Chat} chat @param {URL} url @returns {{path: string, file: ReturnType<Store["get"]>}}
   */
  #appFile(chat, url) {
    let asked = url.pathname.replace(/^\/frames\/app\//, "").replace(/^\/frames\//, "").replace(/^\//, "");
    try {
      asked = decodeURIComponent(asked);
    } catch { /* as it is */ }
    const exact = this.store.get(asked, chat.id);
    if (exact) return { path: asked, file: exact };
    const shown = chat.panel.shown ?? "";
    const folder = shown.includes("/") ? shown.slice(0, shown.lastIndexOf("/") + 1) : "";
    const top = folder && asked.startsWith(folder) ? this.store.get(asked.slice(folder.length), chat.id) : null;
    return top ? { path: asked.slice(folder.length), file: top } : { path: asked, file: null };
  }

  /** The model's context window, in tokens. */
  #window() {
    return Number(this.config.context_window) || 32_768;
  }

  /** The request of a chat's next step. @param {string} chatId @param {import("../core/protocol.js").Item[]} items */
  #request(chatId, items) {
    return { ...buildRequest({ model: this.config.model || MODEL_ID, system: systemPrompt(), items,
      tools: offeredTools(this.config), reasoningField: this.config.reasoning_field ?? null, modelId: this.config.model || MODEL_ID,
      vision: Boolean(this.config.vision), apiItems: this.connection.api === "responses" }), ...effortBody(this.config.effort) };
  }

  /** How full a chat's context is now. @param {Chat} chat */
  #fill(chat) {
    const items = chat.progress ?? chat.state.items;
    return estimate(this.#request(/** @type {string} */ (chat.id), items), chat.ratio ?? 1);
  }

  /**
   * Before each step of a turn: a context that is nearly full is compacted, and what changed is told (a note). The
   * compaction and the note are the turn's next items.
   * @param {Chat} chat @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #prepare(chat, all, signal) {
    const compaction = await this.#compactIfDue(chat, all, signal);
    const note = await this.#note(chat, compaction ? [...all, compaction] : all);
    return [compaction, note];
  }

  /**
   * What the agent is told before its next step (runtime/state.js): everything at a chat's start and
   * after a compaction, else what the user changed since it was last told; null when nothing did.
   * @param {Chat} chat @param {import("../core/protocol.js").Item[]} all
   * @returns {Promise<import("../core/protocol.js").NoteItem | null>}
   */
  async #note(chat, all) {
    const id = /** @type {string} */ (chat.id);
    const now = stateOf(this.store, id);
    const { text, label } = told(this.store.toldOf(id), now, this.store, id);
    await this.store.setTold(id, now);
    return text ? { id: newId(), type: "note", text, label } : null;
  }

  /**
   * A compaction, when the context is full enough, else null.
   * @param {Chat} chat @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #compactIfDue(chat, all, signal) {
    const since = all.findLastIndex((item) => item.type === "compaction");
    const fresh = all.slice(since + 1);
    // Only once the model has taken a step since the last compaction, and has seen the images tools showed since its
    // last step (a message's images go on after the summary with the message: core/openai.js).
    if (!fresh.some((item) => item.type === "assistant")) return null;
    const unseen = all.slice(all.findLastIndex((item) => item.type === "assistant") + 1);
    if (unseen.some((item) => item.type === "tool_result" && item.images?.length)) return null;
    const { total } = estimate(this.#request(/** @type {string} */ (chat.id), all), chat.ratio ?? 1);
    if (total < this.#window() * COMPACT_AT) return null;
    return this.#compaction(chat, all, signal, { auto: true });
  }

  /**
   * The conversation so far summarized, as a compaction item.
   * @param {Chat} chat @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   * @param {{auto: boolean, focus?: string}} how
   * @returns {Promise<import("../core/protocol.js").CompactionItem>}
   */
  async #compaction(chat, all, signal, { auto, focus = "" }) {
    chat.compacting = true;
    if (this.chat === chat) this.#draw();
    try {
      const before = estimate(this.#request(/** @type {string} */ (chat.id), all), chat.ratio ?? 1).total;
      // The person's latest message without an answer is not summarized: it goes on after the summary as it was
      // written (core/openai.js).
      const last = all.findLast((item) => item.type === "user");
      const answered = all.at(-1)?.type === "assistant" && /** @type {any} */ (all.at(-1)).tool_calls.length === 0;
      const keep = last && !answered ? last.id : "";
      const reserve = estimate(this.#request("", last && keep ? [last] : []), chat.ratio ?? 1).total;
      const summary = await summarize({ items: all.filter((item) => item.id !== keep), model: this.config.model || MODEL_ID,
        extra: this.config.side_extra, signal, focus, contextWindow: this.#window(), ratio: chat.ratio ?? 1, reserve });
      await this.store.setTold(/** @type {string} */ (chat.id), null); // after it, the agent is told everything again
      return { id: newId(), type: "compaction", summary, tokens_before: Math.round(before), auto, ...(keep ? { keep } : {}) };
    } finally {
      chat.compacting = false;
      if (this.chat === chat) this.#draw();
    }
  }

  /**
   * Compact a chat now (the Compact button, or /compact). Says whether it started.
   * @param {Chat} chat @param {string} focus @returns {Promise<boolean>}
   */
  async #compactNow(chat, focus = "") {
    const limit = focusLimit(this.#window(), chat.ratio ?? 1);
    if (focus.length > limit) {
      toast(`The text after /compact is too long: ${focus.length.toLocaleString("en")} characters, at most `
        + `${limit.toLocaleString("en")} here.`, { error: true });
      return false;
    }
    if (chat.controller || chat.busy) {
      toast("The agent is at work: it compacts by itself when the context fills up. Try again when it is done.");
      return false;
    }
    if (!chat.id || !chat.state.items.length) {
      toast("There is nothing to compact yet.");
      return false;
    }
    if (chat.state.items.at(-1)?.type === "compaction") {
      toast("The chat was just compacted.");
      return false;
    }
    if (chat.editing) {
      chat.editing = undefined;
      chat.chips = [];
      if (this.chat === chat) this.composer.setChips([]);
    }
    const controller = new AbortController();
    chat.controller = controller;
    this.#drawRail();
    try {
      const item = await this.#compaction(chat, chat.state.items, controller.signal, { auto: false, focus });
      chat.state.items = [...chat.state.items, item];
      chat.state.messages = messagesOf(chat.state.items);
      await this.store.saveItems(/** @type {string} */ (chat.id), chat.state.items, chat.state.outcome);
      if (this.chat === chat) this.transcript.stickToBottom();
    } catch (error) {
      if (!controller.signal.aborted) toast(`Could not compact: ${error instanceof Error ? error.message : error}`, { error: true });
    } finally {
      chat.controller = null;
      this.#drawRail();
      if (this.chat === chat) this.#draw();
    }
    const next = controller.signal.aborted ? undefined : chat.queue[0]; // what was written meanwhile goes now
    if (next) {
      chat.queue = chat.queue.slice(1);
      if (this.chat === chat) this.#drawQueue();
      void this.#post(chat, next.text, next.files);
    }
    return true;
  }

  /** The ring in the header: how full the chat's context is. */
  #drawContext() {
    const chat = this.chat;
    const items = chat.progress ?? chat.state.items;
    this.contextButton.hidden = !chat.id || !items.length;
    if (this.contextButton.hidden) return;
    const { total } = this.#fill(chat);
    const share = Math.min(1, total / this.#window());
    const percent = Math.round(share * 100);
    const level = share >= COMPACT_AT ? "is-full" : share >= 0.5 ? "is-half" : "";
    this.contextButton.className = `ui-context ${level}`.trim();
    this.contextButton.style.setProperty("--fill", String(share));
    this.contextButton.title = `Context: ${tokensText(total)} of ${tokensText(this.#window())} tokens (${percent}%). Click for details.`;
    this.contextButton.setAttribute("aria-label", this.contextButton.title);
    this.contextButton.replaceChildren(el("span", { class: "ui-ring", "aria-hidden": "true" }), el("span", {}, `${percent}%`));
    if (this.contextPanel.matches(":popover-open")) this.#fillContext();
  }

  /** What fills the context, and Compact. */
  #fillContext() {
    const chat = this.chat;
    const items = chat.progress ?? chat.state.items;
    const { total, parts, imageCount } = this.#fill(chat);
    const window = this.#window();
    const share = (/** @type {number} */ n) => `${Math.max(0, (n / window) * 100).toFixed(1)}%`;
    const rows = /** @type {[string, number, string][]} */ ([
      ["Instructions and tools", parts.instructions, "a"],
      ...(parts.notes ? /** @type {const} */ ([["Chat notes (NOTES.md)", parts.notes, "f"]]) : []), ["Messages", parts.messages, "c"],
      ["Tool results", parts.results, "d"], [`Images (${imageCount} in view)`, parts.images, "e"]]);
    const compactions = items.filter((item) => item.type === "compaction").length;
    const compact = el("button", { type: "button", class: "button button-small" }, "Compact now");
    const models = el("button", { type: "button", class: "link-button ui-note", title: "Settings › Models" },
      `${this.connection.name}${this.config.vision ? " · sees images" : ""}`);
    models.addEventListener("click", () => {
      this.contextPanel.hidePopover();
      this.#modelsDialog();
    });
    compact.disabled = Boolean(chat.controller);
    compact.addEventListener("click", () => {
      this.contextPanel.hidePopover();
      void this.#compactNow(chat);
    });
    this.contextPanel.replaceChildren(
      el("h2", {}, "Context"),
      el("p", { class: "ui-context-total" }, `${tokensText(total)} of ${tokensText(window)} tokens`,
        el("span", {}, ` · ${share(total)}`)),
      el("div", { class: "ui-context-bar", role: "img", "aria-label": `${share(total)} of the context is used` },
        ...rows.map(([, n, key]) => sized(el("span", { class: `ui-seg ui-seg-${key}` }), "width", share(n))),
        sized(el("span", { class: "ui-seg-limit", title: "Compacts by itself here" }), "left", `${COMPACT_AT * 100}%`)),
      el("ul", { class: "ui-context-rows" }, ...rows.map(([label, n, key]) => el("li", {},
        el("span", { class: `ui-dot ui-seg-${key}` }), el("span", {}, label), el("span", {}, tokensText(n))))),
      el("p", { class: "ui-note" }, `What the model reads with each step. At ${COMPACT_AT * 100}% the chat is compacted by `
        + "itself: the earlier part is summarized for the model (you still see all of it here). "
        + (this.config.vision ? "Images: sent in the next step only; later steps get their path. " : "")
        + (compactions ? `Compacted ${compactions === 1 ? "once" : `${compactions} times`} so far. ` : "")
        + "Type /compact to compact now, optionally with what to keep (\"/compact keep the measurements\")."),
      el("div", { class: "ui-context-actions" }, models, compact));
  }

  /** What this browser keeps, and deleting all of it. */
  async #storageDialog() {
    let used = "";
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      used = `${size(usage)} of the ${size(quota)} this browser allows`;
    } catch { /* not known */ }
    const chats = this.store.chats.size;
    const kept = `${chats ? `This browser keeps ${chats === 1 ? "1 chat and its files" : `${chats} chats and their files`}`
      : "This browser keeps no chats yet"}${used ? ` (${used} in all)` : ""}. Nothing is kept anywhere else.`;
    const apart = "Your models and credentials are kept apart: deleting the chats leaves them.";
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    const close = el("button", { type: "button", class: chats ? "button button-quiet" : "button button-primary" }, "Close");
    const wipe = chats ? el("button", { type: "button", class: "button button-danger" }, "Delete all chats") : null;
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog", "aria-labelledby": "ui-storage-title" },
      el("div", { class: "dialog-form" }, el("h2", { id: "ui-storage-title" }, "Storage"), el("p", {}, kept), el("p", {}, apart),
        el("div", { class: "form-actions" }, close, wipe))));
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => event.target === dialog && dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
      this.rail.menuClosed();
    });
    wipe?.addEventListener("click", () => askDialog(document.body, { title: `Delete all ${chats === 1 ? "1 chat" : `${chats} chats`}?`,
      confirm: "Delete all chats", danger: true, body: "Their files go with them. This cannot be undone.",
      onConfirm: async () => {
        for (const chat of this.open.values()) chat.controller?.abort();
        await this.store.deleteAll();
        try {
          for (const key of Object.keys(localStorage)) if (key.startsWith("draft.")) localStorage.removeItem(key);
        } catch { /* nothing kept */ }
        location.replace(location.pathname); // a fresh page, with nothing in it
      } }));
    document.body.append(dialog);
    dialog.showModal();
    close.focus();
  }

  /** @param {File[]} files */
  async #attach(files) {
    for (const file of files.filter((one) => one.size > MAX_ATTACH)) {
      toast(`${file.name} is too large (${size(file.size)}; at most ${size(MAX_ATTACH)}).`, { error: true });
    }
    files = files.filter((one) => one.size <= MAX_ATTACH);
    if (!files.length) return;
    const chat = await this.#started(files.length === 1 ? files[0].name : `${files.length} files`);
    const chatId = /** @type {string} */ (chat.id);
    if (!filesClosed() && !window.matchMedia(COVERS).matches) this.#openFiles(true);
    const drawChips = () => {
      if (this.chat === chat) this.composer.setChips(chat.chips);
    };
    for (const file of files) {
      const chip = { key: newId(), name: file.name, size: file.size, state: /** @type {const} */ ("uploading"), path: "" };
      chat.chips = [...chat.chips, chip];
      drawChips();
      try {
        const path = this.store.freePath(file.name.replace(/[\\/]/g, "_"), chatId);
        const bytes = await file.arrayBuffer();
        await this.store.put(path, bytes, file.type, chatId);
        if (/\.xlsx$/i.test(path)) { // the model is told its sheets (read_xlsx reads the first unless told)
          const sheets = await sheetNames(bytes);
          if (sheets.length) await this.store.annotate(path, `sheets: ${sheets.map((name) => JSON.stringify(name)).join(", ")}`, chatId);
        }
        if (!chat.chips.some((one) => one.key === chip.key)) { // removed while it was read
          await this.store.remove(path, chatId);
          continue;
        }
        chat.chips = chat.chips.map((one) => (one.key === chip.key ? { ...one, state: "ready", path } : one));
      } catch {
        chat.chips = chat.chips.map((one) => (one.key === chip.key ? { ...one, state: "failed" } : one));
      }
      drawChips();
    }
  }

  #listenForDrops() {
    const view = this.shell;
    view.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      view.classList.add("is-dropping");
    });
    view.addEventListener("dragleave", (event) => {
      if (!view.contains(/** @type {Node | null} */ (event.relatedTarget))) view.classList.remove("is-dropping");
    });
    view.addEventListener("drop", (event) => {
      view.classList.remove("is-dropping");
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      void this.#attach([...event.dataTransfer.files]);
    });
    document.addEventListener("paste", (event) => {
      if (event.defaultPrevented) return; // the composer took it
      const files = [...(event.clipboardData?.files ?? [])];
      if (event.clipboardData?.getData("text/plain")) return; // text, even when a picture of it comes along
      if (files.length) {
        event.preventDefault();
        void this.#attach(files);
      }
    });
  }

  #drawFiles() {
    const files = this.store.list();
    /** @type {HTMLElement} */ (this.sideToggle.querySelector(".files-count")).textContent = files.length ? String(files.length) : "";
    /** @type {HTMLElement} */ (this.filesFold.querySelector(".ui-count")).textContent = files.length ? ` (${files.length})` : "";
    // the chat's notes (NOTES.md) first: the agent always reads it
    const ordered = [...files.filter((file) => file.path === NOTES), ...files.filter((file) => file.path !== NOTES)];
    this.fileRows.replaceChildren(...(files.length ? ordered.map((file) => {
      const notes = file.path === NOTES;
      const open = el("button", { type: "button", class: "link-button ui-file-name", title: notes
        ? "This chat's notes: the agent keeps what must be remembered here, and reads it at every step" : `Show ${file.path}` },
      file.path, notes ? el("span", { class: "ui-file-tag" }, "notes for this chat") : null);
      open.addEventListener("click", () => {
        this.chat.side = true;
        this.#openSide(true);
        void this.#show(this.chat, file.path);
      });
      const download = el("button", { type: "button", class: "button button-small button-quiet", title: "Download",
        "aria-label": `Download ${file.path}` }, icon("download"));
      download.addEventListener("click", () => this.#download(file.path));
      const remove = el("button", { type: "button", class: "button button-small button-quiet", title: "Delete",
        "aria-label": `Delete ${file.path}` }, icon("close"));
      remove.addEventListener("click", () => this.chat.panel.testing && this.chat.panel.shown === file.path
        ? toast("The agent is testing this file. Try again when the test is done.")
        : askDialog(document.body, { title: `Delete ${file.path}?`, confirm: "Delete",
        danger: true, onConfirm: () => this.#removeFile(this.chat, file.path) }));
      return el("li", { class: `ui-file${file.path === this.chat.panel.shown ? " is-shown" : ""}` }, open,
        el("span", { class: "ui-file-size" }, size(file.size)), download, remove);
    }) : [el("li", { class: "ui-note" }, "No files yet: attach some (paperclip, paste or drop), or let the agent make them.")]));
  }

  /** @param {string} path */
  #download(path) {
    const file = this.store.get(path);
    if (!file) return;
    const url = URL.createObjectURL(new Blob([file.bytes], { type: file.type || "application/octet-stream" }));
    const link = el("a", { href: url, download: path.split("/").pop() || "file" });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** The bar above the app: what the chat shown shows, and its app's errors. */
  #drawAppBar() {
    const { panel } = this.chat;
    const n = new Set(panel.errors).size;
    this.errorButton.hidden = !n;
    this.errorButton.textContent = `${n} ${n === 1 ? "error" : "errors"} · Fix`;
    this.shownName.textContent = panel.shown ?? "Nothing shown yet";
    this.downloadShown.hidden = !panel.shown;
    this.reload.hidden = !panel.frame;
    const pages = this.#level(this.chat) < 3; // a chat without apps shows pages: shown again, not run
    this.reload.textContent = pages ? "Show" : "Run";
    this.reload.title = pages ? "Show the page again" : "Run the app again";
    this.codeButton.hidden = !panel.shown || panel.editor || !/\.(html?|svg|md)$/i.test(panel.shown);
    this.editButton.hidden = !panel.shown || panel.editor || !isText(panel.shown);
    this.expand.hidden = !panel.shown;
    this.copyCode.hidden = !panel.code;
    this.codeButton.textContent = panel.code ? "Preview" : "Code";
    this.codeButton.setAttribute("aria-pressed", String(Boolean(panel.code)));
    this.#drawFiles();
  }

  /** Expand: the app takes the whole window; the chat and the chat list step aside. @param {boolean} on */
  #expand(on) {
    // Back from the whole window on a narrow screen: back to the chat (the panel would cover it).
    if (!on && this.shell.classList.contains("ui-expanded") && window.matchMedia(COVERS).matches) {
      this.chat.side = false;
      this.#openSide(false);
    }
    this.shell.classList.toggle("ui-expanded", on);
    this.expand.textContent = on ? "Back to chat" : "Expand";
    this.expand.setAttribute("aria-pressed", String(on));
  }

  /** A file's own text in the panel (the app stops meanwhile; Preview runs it again). @param {Chat} chat @param {string} path */
  #showCode(chat, path) {
    const file = this.store.get(path, chat.id);
    if (!file) return;
    this.#setShown(chat, path, null);
    chat.panel.code = true;
    chat.panel.host.replaceChildren(el("pre", { class: "viewer-text ui-code" }, new TextDecoder().decode(file.bytes).slice(0, 500_000)));
    if (chat === this.chat) this.#drawAppBar();
  }

  /**
   * The person changes a text file of the chat: its text in a field in the panel; Save keeps it (the agent reads the
   * file as it is then), Cancel shows the file again.
   * @param {Chat} chat @param {string} path
   */
  #editFile(chat, path) {
    const file = this.store.get(path, chat.id);
    if (!file) return;
    this.#setShown(chat, path, null);
    chat.panel.editor = true;
    const area = /** @type {HTMLTextAreaElement} */ (el("textarea", { class: "ui-editor-text", spellcheck: "false", "aria-label": `The text of ${path}` }));
    area.value = new TextDecoder().decode(file.bytes);
    const cancel = el("button", { type: "button", class: "button button-small button-quiet" }, "Cancel");
    const save = el("button", { type: "submit", class: "button button-small button-primary" }, "Save");
    const form = el("form", { class: "ui-editor" }, area, el("div", { class: "ui-editor-actions" },
      el("span", { class: "ui-note" }, path === NOTES ? "The agent reads these notes at every step in this chat." : ""), cancel, save));
    const leave = () => {
      chat.panel.editor = false;
      void this.#show(chat, path);
    };
    cancel.addEventListener("click", leave);
    area.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (chat.controller) return void toast("The agent is working in this chat. Save again when it is done.");
      try {
        await this.store.put(path, new TextEncoder().encode(area.value).buffer, file.type, /** @type {string} */ (chat.id));
        toast(`${path} is saved.`);
        leave();
      } catch (error) {
        toast(`${path} could not be saved: ${error instanceof Error ? error.message : error}`, { error: true });
      }
    });
    chat.panel.host.replaceChildren(form);
    if (chat === this.chat) this.#drawAppBar();
    area.focus();
  }

  /**
   * The file the panel shows, shown again once it changed (the agent edited it, or the person did elsewhere), so the
   * panel never shows an old version: not while a test runs in it or the person edits it there.
   */
  #refreshShown() {
    const chat = this.chat;
    const path = chat.panel.shown;
    if (!chat.id || !path || chat.panel.testing || chat.panel.editor || chat.panel.code) return;
    const file = this.store.get(path, chat.id);
    if (!file || file.modified === chat.panel.shownAt) return;
    chat.panel.shownAt = file.modified;
    void this.#show(chat, path);
  }

  /** Delete a chat's file; the panel lets go of it if it showed it. @param {Chat} chat @param {string} path */
  async #removeFile(chat, path) {
    if (chat.chips.some((chip) => chip.path === path)) {
      chat.chips = chat.chips.filter((chip) => chip.path !== path);
      if (chat === this.chat) this.composer.setChips(chat.chips);
    }
    if (chat.panel.shown === path) {
      this.#setShown(chat, null, null);
      chat.panel.host.replaceChildren(el("p", { class: "ui-hint" }, HINT));
    }
    await this.store.remove(path, chat.id);
  }

  /** @param {Chat} chat @param {string | null} path @param {HTMLIFrameElement | null} frame */
  #setShown(chat, path, frame) {
    // Something new to show opens the panel, unless the person closed it in this chat.
    if (chat === this.chat && path && chat.side === undefined && !window.matchMedia(COVERS).matches) this.#openSide(true);
    chat.panel.code = false;
    chat.panel.editor = false;
    const before = chat.panel.frame;
    if (frame && before && before.isConnected) {
      // The app shown until now stays in view until the new one has drawn itself (then it goes, see #runApp).
      frame.classList.add("is-arriving");
      frame.addEventListener("ui-arrived", () => before.remove(), { once: true });
    } else {
      before?.remove();
    }
    chat.panel.frame = frame;
    chat.panel.shown = path;
    chat.panel.shownAt = path ? this.store.get(path, chat.id)?.modified ?? 0 : 0; // the version shown
    chat.panel.errors = [];
    if (chat === this.chat) this.#drawAppBar();
  }

  /** Show a chat's file: an HTML or SVG file runs; text is shown as text, Markdown as Markdown. @param {Chat} chat @param {string} path */
  async #show(chat, path) {
    const file = this.store.get(path, chat.id);
    if (!file) {
      toast(`${path} is no longer in this chat.`);
      return;
    }
    if (chat.panel.testing) {
      toast("The agent is testing the app. Try again when the test is done.");
      return;
    }
    if (/\.(html?|svg)$/i.test(path)) {
      const html = new TextDecoder().decode(file.bytes);
      if (this.#level(chat) < 3) { // a chat without apps: the page, cleaned
        try {
          await this.#showPage(chat, path, html);
        } catch (error) {
          toast(`${path} could not be shown: ${error instanceof Error ? error.message : error}`, { error: true });
        }
        return;
      }
      await this.#runApp(chat, path, html, "", undefined);
      return;
    }
    this.#setShown(chat, path, null);
    if (/\.pdf$/i.test(path) || file.type === "application/pdf") { // its pages as digpdf draws them, ten at a time
      const pages = el("div", { class: "ui-pdf" }, el("p", { class: "ui-hint ui-pdf-wait" }, "Drawing the pages…"));
      chat.panel.host.replaceChildren(pages);
      const token = (this.shownToken = (this.shownToken ?? 0) + 1);
      const more = async (/** @type {number} */ from) => {
        for (let page = from; page < from + 10; page++) {
          const png = await this.sandbox.pdfImage(file.bytes, path, page, null).catch(() => null);
          if (this.shownToken !== token || chat.panel.shown !== path) return; // something else is shown now
          pages.querySelector(".ui-pdf-wait")?.replaceWith();
          if (!png) {
            if (page === 1) pages.append(el("p", { class: "ui-hint" }, `${path} could not be drawn.`));
            return;
          }
          if (page === from + 9) { // a tenth page: is there an eleventh? (no button for nothing)
            const next = await this.sandbox.pdfImage(file.bytes, path, page + 1, null).catch(() => null);
            if (!next) {
              pages.append(el("img", { class: "ui-pdf-page", alt: `${path}, page ${page}`,
                src: URL.createObjectURL(new Blob([png], { type: "image/png" })) }));
              return;
            }
          }
          pages.append(el("img", { class: "ui-pdf-page", alt: `${path}, page ${page}`,
            src: URL.createObjectURL(new Blob([png], { type: "image/png" })) }));
        }
        const button = el("button", { type: "button", class: "button button-small ui-pdf-more" }, "Show more pages");
        button.addEventListener("click", () => {
          button.replaceWith(); // the next pages come where it was
          void more(from + 10);
        });
        pages.append(button);
      };
      void more(1);
      return;
    }
    const body = new TextDecoder().decode(file.bytes);
    const host = chat.panel.host;
    if (/\.md$/i.test(path)) {
      host.replaceChildren(el("div", { class: "viewer-markdown markdown prose" }, renderMarkdown(body)));
    } else if (isText(path)) {
      host.replaceChildren(el("pre", { class: "viewer-text" }, body.slice(0, 500_000)));
    } else if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type)) {
      host.replaceChildren(el("img", { class: "ui-image", alt: path,
        src: URL.createObjectURL(new Blob([file.bytes], { type: file.type })) }));
    } else {
      const download = el("button", { type: "button", class: "button button-small" }, "Download");
      download.addEventListener("click", () => this.#download(path));
      host.replaceChildren(el("p", { class: "ui-hint" }, `${path} (${size(file.size)}) cannot be shown here. `), download);
    }
  }

  /**
   * A site's page as it shows once its scripts have run (read_url, at Full web): run in a hidden app frame with the
   * page's own address as its base, so what it loads comes from its site through the relay, and read when its requests
   * have gone quiet (or RENDER_MS after it was written). Nothing of it reaches the person: its links, downloads and
   * windows go nowhere.
   * @param {Chat} chat @param {string} html @param {string} url @param {AbortSignal | undefined} signal
   * @returns {Promise<{html: string, requests: number, failed: number} | null>} null: it could not be read
   */
  #render(chat, html, url, signal) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "ui-render", title: "", "aria-hidden": "true", tabindex: "-1" }));
    frame.setAttribute("sandbox", "allow-scripts");
    frame.inert = true;
    const stopAll = new AbortController();
    /** @type {Rendering} */
    const state = { chat, pending: 0, requests: 0, failed: 0, last: Date.now(),
      signal: signal ? AbortSignal.any([signal, stopAll.signal]) : stopAll.signal };
    return new Promise((resolve) => {
      let over = false;
      let asked = false;
      let written = 0;
      /** @param {{html: string, requests: number, failed: number} | null} value */
      const finish = (value) => {
        if (over) return;
        over = true;
        clearInterval(tick);
        clearTimeout(deadline);
        removeEventListener("message", heard);
        signal?.removeEventListener("abort", stop);
        stopAll.abort(new DOMException("Stopped", "AbortError"));
        if (frame.contentWindow) this.renders.delete(frame.contentWindow);
        frame.remove();
        resolve(value);
      };
      const read = () => {
        if (asked || over) return;
        if (!written) return finish(null); // never written: nothing of it to read
        asked = true;
        frame.contentWindow?.postMessage({ frameTest: 1, script: "return document.documentElement.outerHTML" }, "*");
        setTimeout(() => finish(null), 5000);
      };
      /** @param {MessageEvent} event */
      const heard = (event) => {
        if (event.source !== frame.contentWindow || !event.data?.frameApp) return;
        const { type } = event.data;
        if (type === "ready") {
          void this.netText.then((net) => frame.contentWindow?.postMessage({ html: withBase(html, url), net, web: true }, "*"));
        } else if (type === "written") {
          written = Date.now();
          clearTimeout(deadline);
          deadline = setTimeout(read, RENDER_MS);
        }
        else if (type === "leaving") finish(null); // it went to another page (a consent wall, a redirect by script)
        else if (type === "tested") {
          finish(typeof event.data.value === "string" ? { html: event.data.value, requests: state.requests, failed: state.failed } : null);
        }
      };
      const tick = setInterval(() => {
        const now = Date.now();
        if (written && state.pending === 0 && now - Math.max(written, state.last) > QUIET_MS) read();
      }, 200);
      let deadline = setTimeout(read, RENDER_START_MS);
      const stop = () => finish(null);
      addEventListener("message", heard);
      signal?.addEventListener("abort", stop, { once: true });
      frame.src = new URL(`../..${appAddress("page.html")}`, import.meta.url).href;
      document.body.append(frame);
      if (frame.contentWindow) this.renders.set(frame.contentWindow, state);
    });
  }

  /**
   * Run an HTML file in a fresh app frame in the chat's panel, and test it: what it logged and threw, what it tried
   * to load, then the script (if any) and the page's visible text. A chat not shown runs its app out of sight.
   * @param {Chat} chat @param {string} path @param {string} html @param {string} script
   * @param {AbortSignal | undefined} signal
   * @param {{shot?: boolean}} [options] shot: a screenshot at the end, for the model
   * @returns {Promise<object>}
   */
  #runApp(chat, path, html, script, signal, options = {}) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame", title: path }));
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    this.#setShown(chat, path, frame);
    /** @type {{path: string, title: string, loaded: boolean, errors: string[], console: string[], blocked: string[],
     *          result?: string, script_error?: string, text?: string, stopped?: boolean, failed?: string,
     *          layout?: object, problems?: string[], asserts?: number, shot?: string, shot_error?: string, web: string[],
     *          opened?: string[]}} */
    const report = { path, title: "", loaded: false, errors: [], console: [], blocked: [], web: [] };
    chat.panel.webLog = signal ? report.web : null; // what the app asks of the web, while the agent tests it
    chat.panel.testing = Boolean(signal); // a call of the agent (the person's own Run has no signal)
    chat.panel.tested = Boolean(signal); // the app shows what a test left: it starts afresh when the turn ends
    if (signal) frame.classList.add("is-testing");
    if (signal) frame.dataset.agent = "1"; // the agent's: what it writes to localStorage is never kept
    return new Promise((resolve) => {
      let tested = false;
      let over = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      const finish = () => {
        if (over) return;
        over = true;
        arrive();
        clearTimeout(timer);
        clearTimeout(loadTimer);
        removeEventListener("message", heard);
        signal?.removeEventListener("abort", stopped);
        if (signal) chat.panel.testing = false;
        chat.panel.webLog = null;
        if (!report.web.length) delete /** @type {any} */ (report).web;
        frame.classList.remove("is-testing");
        if (chat !== this.chat && chat.panel.frame === frame) {
          frame.remove();
          chat.panel.frame = null;
          chat.panel.resting = true;
        }
        resolve(report);
      };
      /** The new frame takes the old one's place, once it has something to show. */
      const arrive = () => {
        if (!frame.classList.contains("is-arriving")) return;
        frame.classList.remove("is-arriving");
        frame.dispatchEvent(new Event("ui-arrived"));
      };
      const drop = () => {
        arrive();
        frame.remove();
        if (chat.panel.frame === frame) chat.panel.frame = null;
        if (chat === this.chat) this.#drawAppBar();
      };
      const test = () => {
        if (tested || over) return;
        tested = true;
        arrive(); // the person sees the test run
        frame.contentWindow?.postMessage({ frameTest: 1, script, shot: Boolean(options.shot) }, "*");
        timer = setTimeout(() => {
          report.script_error = `The app did not finish the test within ${TEST_MS / 1000} s; it was stopped.`;
          drop();
          finish();
        }, TEST_MS);
      };
      /** @param {MessageEvent} event */
      const heard = (event) => {
        if (event.source !== frame.contentWindow || !event.data?.frameApp) return;
        const data = event.data;
        const line = String(data.text ?? "").slice(0, 2000);
        if (data.type === "ready") {
          if (typeof data.path === "string" && !samePath(data.path, appAddress(path))) { // it went to another page
            this.leftFor = { url: location.origin + data.path, at: Date.now() };
            return;
          }
          void this.netText.then((net) => frame.contentWindow?.postMessage({ html, net, web: webFor(chat.id),
            storage: chat.id ? this.store.appStorage(chat.id, path) : {} }, "*"));
          clearTimeout(loadTimer);
          loadTimer = setTimeout(() => {
            report.failed = `The app's scripts, modules and styles did not finish loading within ${PREPARE_MS / 1000} s.`;
            drop();
            finish();
          }, PREPARE_MS);
        } else if (data.type === "written") {
          clearTimeout(loadTimer);
          loadTimer = setTimeout(test, LOAD_MS); // the harness is in the page now; its load event may not come
        } else if (data.type === "console" && report.console.length < 100) report.console.push(`${data.level}: ${line}`);
        else if (data.type === "error" && report.errors.length < 50) report.errors.push(line);
        else if (data.type === "blocked" && report.blocked.length < 50) report.blocked.push(line);
        else if (data.type === "leaving" && !over) { // it left its page (location.href = …): its test ends there
          setTimeout(() => { // where it went is known a moment later (see the constructor)
            if (over) return;
            const url = this.leftFor && Date.now() - this.leftFor.at < 2000 ? this.leftFor.url : "";
            const own = url && this.#isOwn(url) ? this.#appFile(chat, new URL(url)) : null;
            report.failed = own ? `The app went to ${own.path} (location.href, location.assign or a form)`
              + (own.file ? ": for the user, the panel shows that file then. The test ended there: test that page with "
                + "its own open_page." : ", which is not a chat file. The test ended there.")
              : `The app left its page${url ? ` for ${url}` : ""} (location.href, location.assign or a form). An app `
                + "stays on its page here: for the user, an address elsewhere opens in a new tab (as a link or "
                + "window.open does). The test ended there.";
            drop();
            finish();
          }, 600);
        }
        else if (data.type === "loaded") {
          arrive();
          report.loaded = true;
          report.title = String(data.title ?? "");
          test();
        } else if (data.type === "tested") {
          if (script) {
            if (typeof data.error === "string") report.script_error = data.error.slice(0, 4000);
            else if (data.nothing) report.result = "(the script ran and returned nothing: return what you want to see)";
            else report.result = String(data.value ?? "").slice(0, 20_000);
            if (typeof data.asserts === "number") report.asserts = data.asserts;
            if (Array.isArray(data.failures) && data.failures.length && !report.script_error) {
              report.script_error = `Assertion failed: ${String(data.failures[0]).slice(0, 2000)}`;
            }
          }
          report.text = String(data.text ?? "");
          if (typeof data.shot === "string" && data.shot.length < 12_000_000) report.shot = data.shot;
          if (typeof data.shot_error === "string") report.shot_error = data.shot_error.slice(0, 500);
          if (data.looks && typeof data.looks === "object") {
            const { problems = [], ...layout } = data.looks;
            report.layout = layout;
            if (Array.isArray(problems) && problems.length) report.problems = problems.map(String).slice(0, 10);
          }
          clearTimeout(timer);
          setTimeout(finish, 300); // what the test set off may still log or throw
        }
      };
      const stopped = () => {
        report.stopped = true;
        drop(); // an app stuck in a loop stops with the call
        finish();
      };
      let loadTimer = setTimeout(() => {
        report.failed = "The app frame did not start.";
        drop();
        finish();
      }, 10_000);
      addEventListener("message", heard);
      signal?.addEventListener("abort", stopped, { once: true });
      frame.src = new URL(`../..${appAddress(path)}`, import.meta.url).href;
      if (frame.classList.contains("is-arriving")) chat.panel.host.append(frame);
      else chat.panel.host.replaceChildren(frame);
    });
  }
}
