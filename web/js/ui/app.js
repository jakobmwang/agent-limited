// @ts-check
/**
 * The page, as people know it from ChatGPT and Claude: the sessions on the left (titled by the model),
 * the session shown in the middle (the transcript, the composer, the agent loop and the model adapter), and on the right the
 * session's files and the app it runs. Everything is kept in this browser (runtime/store.js) and nowhere else.
 *
 * Each session has its own reply at work, its own files and its own app panel: the person can open another session while
 * the agent works on, and come back to it. The session list marks the sessions at work.
 */

import { addMessage, applyEvent, endStep, failStep, messagesOf, pendingCalls, showToolPhase, startStep, stopTools } from "../core/session.js";
import { CHARS_PER_TOKEN, estimate, tokensText } from "../core/context.js";
import { runTools, runTurn } from "../core/loop.js";
import { buildRequest } from "../core/openai.js";
import { toResponses } from "../core/responses.js";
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
import { runModelStep } from "../runtime/model.js";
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
const RENDER_MS = 8_000; // a site's page (read_url at Unlimited) is read at the latest this long after it is written
const QUIET_MS = 800; // … or once it has asked the web for nothing this long
const RENDER_START_MS = 30_000; // … and given up if it is not written (what it names loaded) within this long
const TITLE_PROMPT = "Write a short, specific title (two to six words) for a session with an AI agent, from what is below. "
  + "Name the actual thing it is about (as \"Snake game with high score\" names a game), never something "
  + "general (\"Help request\", \"New session\", \"Question\"). Use the language of the user's message. Reply with the title "
  + "only, without quotes or a full stop.";
/** How a turn that was at work when the page closed is shown after: Continue goes on. */
const INTERRUPTED = Object.freeze({ kind: "interrupted", code: "interrupted", retryable: true,
  message: "Interrupted by a reload." });
const PDF_PAGES_SEEN = 3; // the pages of an attached PDF the model sees as images with the message
const MAX_IMAGES = 8; // images one message shows the model
const NARROW = "(max-width: 760px)";
const COVERS = "(max-width: 959px)";
const MAX_ATTACH = 50 * 1024 * 1024; // one attached file // below this, the files and the app cover the session when they are open
const HINT = "No app open";

/** The person closed the panel last (it stays closed until they open it, or something new is shown to them). */
function sideClosed() {
  try {
    return localStorage.getItem("side") === "closed";
  } catch {
    return false;
  }
}

/** @param {boolean} open */
/** Whether the person closed the file list (it stays closed in every session until opened). */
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

/** Keep what is being written in a session, so a reload finds it. @param {string | null} id @param {string} draft */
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

/** The address an app runs at: /frames/app/<its path in the session> (its relative addresses are of its folder). @param {string} path */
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

/** What each level lets a session's agent do (the person chooses it for each session; a new session is at 2). */
const LEVELS = /** @type {const} */ ([
  { level: 1, name: "Isolated", says: "No web access. Static only." },
  { level: 2, name: "Limited", says: "Allowed sites only. Static only." },
  { level: 3, name: "Unlimited", says: "Full web access. Apps and scripts allowed." },
]);

/**
 * What a model gets at a step, as text, in the order it gets it: the system prompt, the tools (each its name and
 * description, then its parameters), then each message or item under the API's own name for it (Chat Completions:
 * user, assistant, tool <call id>; Responses: user, assistant, reasoning, function_call <call id>, function_call_output
 * <call id>) with what it holds: text, thinking sent back, a call as its name and arguments; an image as [image],
 * encrypted thinking as [encrypted].
 * @param {any} request the request as core/openai.js buildRequest makes it @param {boolean} responses
 * @param {string | null | undefined} field the field thinking is sent back in (Chat Completions)
 */
function contextText(request, responses, field) {
  const partText = (/** @type {any} */ content) => (typeof content === "string" ? content
    : (content ?? []).map((/** @type {any} */ p) => (typeof p.text === "string" ? p.text : "[image]")).join("\n"));
  /** @param {string} name @param {unknown[]} lines */
  const block = (name, lines) => [`${name}:`, ...lines].filter((line) => typeof line === "string" && line).join("\n");
  /** @param {any[]} tools */
  const toolsText = (tools) => block("tools", tools.map((tool) => {
    const f = tool.function ?? tool;
    const required = f.parameters?.required ?? [];
    return [`${f.name}: ${f.description}`, ...Object.entries(f.parameters?.properties ?? {}).map(([name, p]) =>
      `  ${name} (${/** @type {any} */ (p).type ?? "any"}${required.includes(name) ? ", required" : ""}): ${/** @type {any} */ (p).description ?? ""}`)].join("\n");
  }));
  if (responses) {
    const r = /** @type {any} */ (toResponses(request));
    return [...(r.instructions ? [block("instructions", [r.instructions])] : []), toolsText(r.tools ?? []),
      ...r.input.map((/** @type {any} */ item) => (item.type === "reasoning"
        ? block("reasoning", [...(item.summary ?? []).map((/** @type {any} */ s) => s.text), item.encrypted_content ? "[encrypted]" : ""])
        : item.type === "function_call" ? block(`function_call ${item.call_id}`, [`${item.name} ${item.arguments}`])
        : item.type === "function_call_output" ? block(`function_call_output ${item.call_id}`, [item.output])
        : block(item.role, [partText(item.content)])))].join("\n\n");
  }
  const [system, ...rest] = request.messages[0]?.role === "system" ? request.messages : [null, ...request.messages];
  const message = (/** @type {any} */ m) => block(`${m.role}${m.tool_call_id ? ` ${m.tool_call_id}` : ""}`, [field && m[field],
    partText(m.content), ...(m.tool_calls ?? []).map((/** @type {any} */ t) => `${t.function.name} ${t.function.arguments}`)]);
  return [...(system ? [message(system)] : []), toolsText(request.tools ?? []), ...rest.map(message)].join("\n\n");
}

/** A file saved on the person's computer, as a download is. @param {string} name @param {Blob} blob */
function save(name, blob) {
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** What a model is, in a line: its model name, where it is, its context, what it can. @param {import("../runtime/connection.js").Connection} c */
function modelNote(c) {
  let host = c.url;
  try {
    host = new URL(c.url).host;
  } catch { /* as it is */ }
  return [c.model, c.preset ? "" : host, c.api === "responses" ? "Responses API" : "",
    `${Math.round(c.context / 1000)}k`, c.vision ? "sees images" : "",
    c.keyed && !keyOf(c) ? "key asked for when needed" : ""].filter(Boolean).join(" · ");
}

/** The first words of a message: a session's title until the model has written one. @param {string} message */
function firstWords(message) {
  return message.trim().split(/\s+/).slice(0, 8).join(" ").slice(0, 80) || "New session";
}

/** The page: the sessions with the model connected last, or first the form to connect one. @param {HTMLElement} root */
export async function start(root) {
  onAsk(askSecretDialog); // a key or credential this page does not have: the person is asked for it
  // another tab with an older version of this page holds the database: it closes it when asked (below)
  const store = await Store.open(() => root.replaceChildren(el("p", { class: "ui-connecting" }, "Close the other tabs with this page.")));
  const go = (/** @type {import("../runtime/connection.js").Connection} */ connection) => {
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
 *   the session (it runs again on return); shownAt: when the file shown was last changed, as shown
 * @typedef {{id: string | null, state: import("../core/session.js").SessionState, controller: AbortController | null,
 *            chips: Chip[], draft: string, panel: Panel, tools: Map<string, import("../core/loop.js").ToolRunner> | null,
 *            scroll?: number, side?: boolean, queue: Queued[], sendAll?: boolean, asks?: string[], ratio?: number, sent?: number,
 *            progress?: import("../core/protocol.js").Item[], compacting?: boolean, busy?: boolean,
 *            editing?: {id: string, files: import("../core/protocol.js").AttachedFile[]}, starting?: boolean,
 *            rules?: import("../runtime/rules.js").Rules, choice?: {model: string, effort?: string},
 *            finished?: Promise<void>}} Session
 *   ratio: the model's tokens per counted token (core/context.js), from its last step; sent: the count of the
 *   request it was sent; progress: the items of the turn at work; choice: the model (and effort) chosen in a session
 *   not made yet (a made one keeps it in the store)
 * @typedef {{session: Session, pending: number, requests: number, failed: number, last: number, signal: AbortSignal}} Rendering
 *   a site's page being read (#render): its requests under way, made, failed, and when the last one ended
 * @typedef {{id: string, text: string, files: import("../core/protocol.js").AttachedFile[]}} Queued
 *   a message written while the agent worked: sent when it is done, or all of them at once with "send now" (sendAll);
 *   asks: the sites the agent was refused at Limited, which the person may allow (above the message box)
 *   side: the person opened (true) or closed (false) the panel in this session; the agent's work then leaves it so
 *   One session as this page holds it: what it shows, the reply at work (controller), what is attached to the message
 *   being written, and its app panel. id is null for a new session until its first message or file.
 */

class App {
  /**
   * @param {HTMLElement} root @param {Store} store
   * @param {import("../runtime/connection.js").Connection} connection the model connected
   */
  constructor(root, store, connection) {
    this.store = store;
    this.fallback = connection; // the model connected when the page opened: where no other is found
    /** The model and effort chosen last in this tab (at first the browser's, as the tab opened): where a new
     *  session here starts. @type {{model: string, effort: string}} */
    this.lastChoice = this.#choiceOf(activeConnection() ?? connection);
    this.sandbox = new Sandbox(new URL("../..", import.meta.url).href.replace(/\/$/, ""));
    /** The sessions this page has opened, by id. @type {Map<string, Session>} */
    this.open = new Map();
    /** The web for apps (frames/netshim.js), as text: handed to each app frame. @type {Promise<string>} */
    this.netText = Promise.all(["scan.js", "netshim.js"].map((name) => fetch(new URL(`../../frames/${name}`, import.meta.url))
      .then((r) => r.text()))).then((texts) => texts.join("\n")).catch(() => "");

    this.scroller = el("div", { class: "scroller" });
    this.transcript = new TranscriptView(this.scroller, {
      openFile: (file) => {
        this.#openSide(true);
        void this.#show(this.session, file.path);
      },
      editMessage: (id) => this.#editMessage(this.session, id),
      retry: () => void this.#retry(this.session),
      runs: () => this.#level(this.session) === 3,
      system: () => ({ prompt: systemPrompt(), tools: offeredTools(this.config).map((tool) => {
        const fn = /** @type {any} */ (tool).function;
        const args = Object.entries(fn.parameters.properties).map(([name, p]) => `  ${name}: ${/** @type {any} */ (p).description}`);
        return `${fn.name}: ${fn.description}\n${args.join("\n")}`;
      }) }) });
    // While the session shown is written, the card of a call being written counts its seconds.
    setInterval(() => {
      if (this.session.controller && this.session.state.run) this.transcript.update(this.session.state, "live");
    }, 1000);
    this.empty = el("div", { class: "empty" }, el("h2", { class: "empty-title" }, text.emptyTitle));
    this.scroller.append(this.transcript.element, this.empty);
    this.notices = el("div", { class: "notices" });
    this.queueView = el("ul", { class: "ui-queue", "aria-label": "Messages waiting to be sent" });
    this.asksView = el("ul", { class: "ui-asks", "aria-label": "Requested sites" });
    // A site the agent was refused at Limited: asked of the person above the message box, until allowed or ignored.
    onRefused((id, host) => {
      const session = [...this.open.values(), this.session].find((one) => one.id === id);
      if (!session || (session.asks ??= []).includes(host)) return;
      session.asks.push(host);
      if (session === this.session) this.#drawAsks();
    });

    this.composer = new ComposerView({
      maxChars: 100_000,
      signal: new AbortController().signal,
      onSend: (message) => this.#send(message),
      onStop: () => this.#stop(),
      onSendNow: () => this.#sendNow(this.session),
      onDraft: (draft) => {
        this.session.draft = draft;
        keepDraft(this.session.id, draft);
      },
      onFiles: (files) => void this.#attach(files),
      onRemoveChip: (key) => {
        const chip = this.session.chips.find((one) => one.key === key);
        this.session.chips = this.session.chips.filter((one) => one.key !== key);
        this.composer.setChips(this.session.chips);
        if (chip?.path && this.session.id) void this.#removeFile(this.session, chip.path); // (one still being read is dropped when read)
      },
    });

    this.menus = new Menus(new AbortController().signal, () => this.rail.menuClosed());
    this.rail = new RailView({
      menus: this.menus,
      onOpen: (id) => {
        if (id) location.hash = id;
        else if (location.hash) location.hash = "";
        else void this.#openSession(null);
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open");
      },
      onRename: async (id, title) => {
        await this.store.rename(id, title);
        return true;
      },
      onExport: (session, kind) => void this.#export(session, kind),
      onDelete: (session) => askDialog(document.body, { title: `Delete "${session.title}"?`, confirm: "Delete", danger: true,
        body: "Its files are deleted too.",
        onConfirm: async () => {
          const held = this.open.get(session.id);
          keepDraft(session.id, "");
          held?.controller?.abort();
          held?.panel.host.remove();
          this.open.delete(session.id);
          await this.store.deleteSession(session.id);
          if (session.id === this.session.id) location.hash = "";
        },
        afterClose: () => this.rail.menuClosed() }),
    });
    this.title = el("h1", { class: "session-title" });
    const railToggle = el("button", { type: "button", class: "rail-toggle", "aria-label": "Show or hide the sessions",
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
      title: "Files" }, icon("file"), el("span", { class: "files-label" }, "Files"),
      el("span", { class: "files-count" }));
    this.sideToggle.addEventListener("click", () => {
      const open = !this.shell.classList.contains("files-open");
      rememberFiles(open);
      this.#openFiles(open);
    });
    // The model connected: its name beside Send, and on click the others, to use one, change one or add one.
    this.modelPanel = el("div", { class: "ui-context-panel ui-model-panel", id: "ui-models", popover: "auto" });
    this.modelButton = el("button", { type: "button", class: "ui-model", popovertarget: "ui-models",
      title: "Model" });
    this.modelPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") {
        this.#fillModels();
        above(this.modelPanel, this.modelButton);
      }
    });
    // How much the model thinks before each step: beside the model, for that model (where its form gives a field and levels).
    this.effortPanel = el("div", { class: "ui-context-panel ui-level-panel", id: "ui-effort", popover: "auto" });
    this.effortButton = el("button", { type: "button", class: "ui-model ui-effort", popovertarget: "ui-effort",
      title: "Effort" });
    // filled just before it opens, for the session and model shown then; placed once it is open
    this.effortPanel.addEventListener("beforetoggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") this.#fillEffort();
    });
    this.effortPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") above(this.effortPanel, this.effortButton);
    });
    this.#drawModel();
    // back in this tab: the session shown as kept now (another tab may have changed its model)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || !this.session.id) return;
      void this.store.refresh(this.session.id).then(() => this.#drawModel());
    });
    // the installation's models as models.json says them now (it may have changed since they were connected)
    void offered().then(async (list) => {
      if ((await refreshShared(list)).length) this.#changedModel();
    });
    // What the session's agent may do (its level): beside the model, for this session only.
    this.levelPanel = el("div", { class: "ui-context-panel ui-level-panel", id: "ui-level", popover: "auto" });
    this.levelButton = el("button", { type: "button", class: "ui-model ui-level", popovertarget: "ui-level",
      title: "Access" });
    this.levelPanel.addEventListener("beforetoggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") this.#fillLevels();
    });
    this.levelPanel.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "open") above(this.levelPanel, this.levelButton);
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
    // The sites the session may reach, at Limited: beside Files, for this session.
    this.sitesButton = el("button", { type: "button", class: "files-toggle ui-sites-toggle",
      title: "Allowed sites" }, icon("globe"), el("span", { class: "files-label" }, "Sites"),
    el("span", { class: "files-count" }));
    this.sitesButton.addEventListener("click", () => this.#sitesDialog(this.session));
    this.sessionView = el("div", { class: "session-view" },
      el("header", { class: "session-header" }, railToggle, this.title, this.contextButton, this.sitesButton, this.sideToggle),
      el("div", { class: "scroll-area" }, this.scroller, this.transcript.jump),
      this.dock = el("div", { class: "dock" }, this.asksView, this.queueView, this.notices, this.composer.element));
    setToastHost(this.dock);

    // The side: the session's files, and its app (or the file shown).
    this.fileRows = el("ul", { class: "ui-files" });
    this.shownName = el("span", { class: "ui-shown-name" }, "Nothing shown yet");
    this.reload = el("button", { type: "button", class: "button button-small button-quiet", title: "Run the app again" }, "Run");
    this.reload.addEventListener("click", () => this.session.panel.shown && void this.#show(this.session, this.session.panel.shown));
    // What goes wrong while the person uses the app: counted, and sent to the agent with one click.
    this.errorButton = el("button", { type: "button", class: "button button-small ui-errors", title: "Send errors to the agent" });
    this.errorButton.addEventListener("click", () => {
      const { panel } = this.session;
      if (this.session.controller || !panel.shown || !panel.errors.length) return;
      this.#expand(false); // the person sees the agent take it up
      if (window.matchMedia(COVERS).matches) this.#openSide(false);
      const errors = [...new Set(panel.errors)].slice(0, 10).join("\n");
      void this.#continue(this.session, `Fix these errors in ${panel.shown}:\n\n${errors}`);
    });
    this.copyCode = el("button", { type: "button", class: "button button-small button-quiet", title: "Copy the code" }, "Copy");
    this.copyCode.addEventListener("click", () => {
      const file = this.session.panel.shown ? this.store.get(this.session.panel.shown) : null;
      if (!file) return;
      copyText(new TextDecoder().decode(file.bytes)).then(() => toast("Copied."), () => toast("The browser did not copy.", { error: true }));
    });
    this.downloadShown = el("button", { type: "button", class: "button button-small button-quiet", title: "Download this file",
      "aria-label": "Download this file" }, icon("download"));
    this.downloadShown.addEventListener("click", () => this.session.panel.shown && this.#download(this.session.panel.shown));
    this.expand = el("button", { type: "button", class: "button button-small button-quiet", "aria-pressed": "false" }, "Expand");
    this.expand.addEventListener("click", () => this.#expand(!this.shell.classList.contains("ui-expanded")));
    // Preview or the file's own text (to read, or copy, what the agent wrote).
    this.codeButton = el("button", { type: "button", class: "button button-small button-quiet", "aria-pressed": "false",
      title: "Show the file's code" }, "Code");
    this.codeButton.addEventListener("click", () => {
      const { panel } = this.session;
      if (!panel.shown) return;
      if (panel.testing) {
        toast("The agent is testing the app.");
        return;
      }
      if (panel.code) void this.#show(this.session, panel.shown);
      else this.#showCode(this.session, panel.shown);
    });
    // The person's own change to a text file (the session's NOTES.md, a CSV, the agent's HTML): its text in a field.
    this.editButton = el("button", { type: "button", class: "button button-small button-quiet", title: "Change the file's text" }, "Edit");
    this.editButton.addEventListener("click", () => {
      const { panel } = this.session;
      if (!panel.shown) return;
      if (panel.testing || this.session.controller) {
        toast("The agent is working.");
        return;
      }
      this.#editFile(this.session, panel.shown);
    });
    // Where an app went when it left its page: an address elsewhere is named by the page's own policy (frame-src),
    // one of this site's own by the page the server answers it with ("arrived", server/serve.mjs).
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective === "frame-src") this.leftFor = { url: event.blockedURI, at: Date.now() };
    });
    /** Sites' pages being read (read_url at Unlimited, #render), by their frame's window. @type {Map<Window, Rendering>} */
    this.renders = new Map();
    addEventListener("message", (event) => {
      if (event.data?.frameApp !== 1) return;
      if (event.data.type === "net") return void this.#appRequest(event);
      if (event.data.type === "open") return void this.#appOpens(event, String(event.data.url ?? ""));
      if (event.data.type === "arrived") this.leftFor = { url: String(event.data.url ?? ""), at: Date.now() };
      if (event.data.type === "ready" && typeof event.data.path === "string") { // a page of the session the app went to
        const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
        if (session?.panel.shown && !samePath(event.data.path, appAddress(session.panel.shown))) {
          this.leftFor = { url: location.origin + event.data.path, at: Date.now() };
        }
      }
      if (event.data.type === "download") return void this.#appDownloads(event);
      if (event.data.type === "storage") return void this.#appKeeps(event);
      // An app the person uses left its page (location.href = …): it goes where the address leads (a file of the
      // session shows in the panel; an address elsewhere opens in a new tab), and the app runs again meanwhile.
      if (event.data.type === "leaving") {
        const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
        if (!session || session.panel.testing || !session.panel.shown) return;
        const path = session.panel.shown;
        setTimeout(() => {
          const url = this.leftFor && Date.now() - this.leftFor.at < 2000 ? this.leftFor.url : "";
          if (url) this.#appGoes(session, url);
          else toast(`${path} went to an unknown address.`);
          // the app runs again, unless what it went to is a file of the session now shown in its place
          if (!url || !this.#isOwn(url) || !this.#appFile(session, new URL(url)).file) void this.#show(session, path);
        }, 600);
        return;
      }
      if (event.data.type !== "error") return;
      const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
      if (!session || session.panel.errors.length >= 50) return;
      session.panel.errors.push(String(event.data.text ?? "").slice(0, 2000));
      if (session === this.session) this.#drawAppBar();
    });
    this.appArea = el("div", { class: "ui-app" });
    const closeSide = el("button", { type: "button", class: "rail-toggle ui-side-close", "aria-label": "Close the preview",
      title: "Close the preview" }, icon("close"));
    closeSide.addEventListener("click", () => {
      this.session.side = false;
      rememberSide(false);
      this.#openSide(false);
    });
    const grip = el("div", { class: "ui-grip", role: "separator", "aria-orientation": "vertical",
      title: "Resize" });
    this.#resizable(grip);
    // the session's files, and apart from them the agent's working files (tmp/), each a tab: /tmp only when there are any
    this.filesTab = el("button", { type: "button", role: "tab", class: "ui-files-tab", "aria-selected": "true" },
      "Files", el("span", { class: "ui-count" }));
    this.tmpTab = el("button", { type: "button", role: "tab", class: "ui-files-tab", "aria-selected": "false" },
      "/tmp", el("span", { class: "ui-count" }));
    /** @type {"files" | "tmp"} */
    this.filesView = "files";
    this.filesTab.addEventListener("click", () => { this.filesView = "files"; this.#drawFiles(); });
    this.tmpTab.addEventListener("click", () => { this.filesView = "tmp"; this.#drawFiles(); });
    this.filesFold = el("div", { class: "ui-files-title", role: "tablist", "aria-label": "Files" }, this.filesTab, this.tmpTab);
    // the arrow keys move between the tabs, as in any tab list
    this.filesFold.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" || this.tmpTab.hidden) return;
      event.preventDefault();
      const to = document.activeElement === this.filesTab ? this.tmpTab : this.filesTab;
      to.click();
      to.focus();
    });
    const closeFiles = el("button", { type: "button", class: "rail-toggle ui-files-close", "aria-label": "Close the files",
      title: "Close the files" }, icon("close"));
    closeFiles.addEventListener("click", () => {
      rememberFiles(false);
      this.#openFiles(false);
    });
    const addFiles = el("button", { type: "button", class: "button button-small button-quiet", title: "Add files to this session" },
      icon("plus"), "Add");
    addFiles.addEventListener("click", () => this.composer.picker.click());
    // The session's files, a narrow list beside the conversation: it opens nothing by itself; a file clicked opens in the preview.
    // Both panes are focusable, so a click anywhere in them keeps the focus there (typing stays out of the message box).
    this.filesPane = el("aside", { class: "ui-files-pane", "aria-label": "Files", tabindex: "-1", inert: true },
      el("div", { class: "ui-side-head" }, this.filesFold, addFiles, closeFiles), this.fileRows);
    // The preview: the file shown, or the app running, as wide as the grip makes it.
    this.side = el("aside", { class: "viewer ui-side", "aria-label": "Preview", tabindex: "-1" }, grip,
      el("div", { class: "ui-app-bar" }, this.shownName, this.errorButton, this.reload, this.codeButton, this.editButton, this.copyCode, this.downloadShown,
        this.expand, closeSide),
      this.appArea);

    // Settings, for every session: one button at the bottom of the session list, opening a menu upward. First what opens a
    // dialog (›), then the switch, then the theme on one line; the switch and the theme leave the menu open.
    const themes = /** @type {const} */ ([["system", "System"], ["light", "Light"], ["dark", "Dark"]]);
    /** @param {string} label @param {string} count @param {() => void} action */
    const item = (label, count, action) => {
      const button = el("button", { type: "button", role: "menuitem", "aria-haspopup": "dialog" }, el("span", {}, label),
        el("span", { class: "menu-count" }, count), el("span", { class: "menu-go", "aria-hidden": "true" }, "›"));
      button.addEventListener("click", () => {
        if (window.matchMedia(NARROW).matches) this.shell.classList.remove("rail-open"); // the dialog over the session, not the drawer
        action();
      });
      return button;
    };
    const settingsButton = el("button", { type: "button", class: "rail-settings" }, icon("settings"), el("span", {}, "Settings"));
    const settingsMenu = el("div", { class: "menu", role: "menu" });
    settingsMenu.hidden = true;
    const fillSettings = () => {
      // reading the person's other sessions: one switch for every session, here (green on, red off)
      const others = el("button", { type: "button", role: "menuitemcheckbox", class: "menu-switch", "data-stay": "",
        "aria-checked": String(allowed("others")),
        title: "Same level or more open." },
      el("span", {}, "Read other sessions"), el("span", { class: "ui-switch", "aria-hidden": "true" }));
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
      if (this.session) this.#drawContext(); // reading other sessions is on or off
    });
    onCredentials(() => {
      if (!this.session) return;
      this.#drawContext(); // the instructions name them
      this.#drawLevel(); // and the sites they allow
    });
    this.rail.element.append(el("div", { class: "rail-bottom" }, settingsButton, settingsMenu));
    const backdrop = el("div", { class: "rail-backdrop" });
    backdrop.addEventListener("click", () => this.shell.classList.remove("rail-open"));
    document.body.append(this.contextPanel, this.modelPanel, this.levelPanel, this.effortPanel);
    this.shell = el("div", { class: "shell" },
      el("aside", { class: "rail", "aria-label": text.sessions }, this.rail.element), backdrop,
      el("main", { class: "main" }, el("div", { class: "workspace" }, this.sessionView, this.filesPane, this.side)));
    root.className = "app";
    root.replaceChildren(this.shell);

    /** The session shown. @type {Session} */
    this.session = this.#newSession(null, []);
    this.session.panel.host.classList.remove("is-away");
    this.session.panel.host.inert = false;
    try {
      const width = localStorage.getItem("side-width");
      if (width) this.shell.style.setProperty("--side-width", width);
      if (localStorage.getItem("rail-collapsed") && !window.matchMedia(NARROW).matches) this.shell.classList.add("rail-collapsed");
    } catch { /* the default width */ }
    store.onFiles = () => {
      this.#drawFiles();
      this.#refreshShown();
    };
    store.onSessions = () => this.#drawRail();
    this.#listenForDrops();
    // Typing while nothing that takes text has the focus (after a click in the session, say) writes in the message
    // box; not while the panel has it (a game there takes keys), nor in a dialog or a menu.
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const outside = /** @type {Element | null} */ (event.target instanceof Element ? event.target : null);
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && this.session.queue.length && outside !== this.composer.input
          && !outside?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), .ui-side, .ui-files-pane, dialog, [role=menu]")
          && !document.querySelector("dialog[open], :popover-open")) {
        event.preventDefault(); // send now (the message box does it itself)
        this.#sendNow(this.session);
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
        this.session.side = false;
        this.#openSide(false);
      } else if (this.shell.classList.contains("files-open") && window.matchMedia(COVERS).matches) this.#openFiles(false);
      else if (this.session.controller) this.#stop();
    });
    addEventListener("hashchange", () => void this.#openSession(location.hash.slice(1) || null));
    void this.#openSession(location.hash.slice(1) || null);
  }

  /** @param {string | null} id @param {import("../core/protocol.js").Item[]} items @returns {Session} */
  #newSession(id, items) {
    const host = el("div", { class: "ui-host is-away", inert: true }, el("p", { class: "ui-hint" }, HINT));
    this.appArea.append(host);
    return { id, controller: null, chips: [], draft: "", tools: null, queue: [],
      state: { session: /** @type {any} */ ({ id: id ?? "", title: "" }), items, length: 0, messages: messagesOf(items),
        unsaved: [], run: null, outcome: null },
      panel: { host, frame: null, shown: null, errors: [] } };
  }

  /** The model the session shown uses. */
  get connection() {
    return this.#modelOf(this.session);
  }

  /** What the page needs of that model (configOf). */
  get config() {
    return configOf(this.connection);
  }

  /**
   * The model a session uses: its own (kept with it), else the one chosen last in this tab, else the one chosen last
   * in this browser (where a new session starts), with the session's effort.
   * @param {{id: string | null, choice?: {model: string, effort?: string}} | undefined} session
   */
  #modelOf(session) {
    const meta = session?.id ? this.store.sessions.get(session.id) : null;
    const choice = meta?.model ? { model: meta.model, effort: meta.effort } : session?.choice ?? this.lastChoice;
    const c = connections().find((one) => one.id === choice?.model) ?? activeConnection() ?? this.fallback;
    return choice?.model === c.id && choice.effort !== undefined ? { ...c, effortChoice: choice.effort } : c;
  }

  /** A model with its effort as it is now, to keep with a session. @param {import("../runtime/connection.js").Connection} c */
  #choiceOf(c) {
    return { model: c.id, effort: effortOf(c)?.value ?? "" };
  }

  /** The model of a session by its id ("": the session shown, made or not). @param {string} id */
  #modelOfId(id) {
    return this.#modelOf(this.open.get(id) ?? (id ? { id } : this.session));
  }

  /**
   * Keep the model a session uses, and its effort, with that session: other sessions and tabs keep theirs.
   * @param {Session} session @param {{model: string, effort?: string}} choice
   */
  #setModel(session, choice) {
    if (session.id) void this.store.setModel(session.id, choice);
    else session.choice = choice;
    this.lastChoice = { model: choice.model, effort: choice.effort ?? "" };
    session.tools = null; // view_image comes and goes with vision
  }

  /** The tools of a session (its own files, its own app panel). @param {Session} session */
  #toolsOf(session) {
    session.tools ??= browserTools({ store: this.store, session: /** @type {string} */ (session.id), sandbox: this.sandbox,
      vision: () => Boolean(this.#modelOf(session).vision), // the session's model now (it may change during a turn)
      resultChars: () => Math.floor(((this.#window(session) / 4) * CHARS_PER_TOKEN) / (session.ratio ?? 1)),
      panel: {
        run: (path, html, script, signal, options) => this.#runApp(session, path, html, script, signal, options),
        show: (path) => void this.#show(session, path),
        page: (path, html) => this.#showPage(session, path, html),
        open: () => session === this.session && this.shell.classList.contains("side-open"),
        render: (html, url, signal) => this.#render(session, html, url, signal),
      } });
    return session.tools;
  }

  /** What a session's agent may do (runtime/rules.js): a new session's own until it exists. @param {Session} session */
  #rules(session) {
    return session.id ? rulesOf(session.id) : session.rules ?? DEFAULT_RULES;
  }

  /** @param {Session} session */
  #level(session) {
    return this.#rules(session).level;
  }

  /**
   * Change what a session's agent may do: kept with the session, and in force from its next step (closing the web stops
   * what it has under way at once). @param {Session} session @param {Partial<import("../runtime/rules.js").Rules>} change
   */
  async #changeRules(session, change) {
    const before = this.#rules(session);
    if (session.id) {
      setRules(session.id, change);
      await this.store.setRules(session.id, change);
    } else session.rules = { ...before, ...change };
    session.tools = null; // what is offered follows the rules
    if (session === this.session) {
      this.#drawLevel();
      this.#drawContext();
      if (change.level !== undefined || change.sites) this.#drawAsks(); // an allowed site is asked for no more
      if (this.levelPanel.matches(":popover-open")) this.#fillLevels();
    }
    const shown = session.panel.shown;
    if (change.level !== undefined && change.level !== before.level && shown && /\.(html?|svg)$/i.test(shown) && !session.panel.testing) {
      void this.#show(session, shown); // as a page, or as an app
    }
  }

  #drawLevel() {
    const level = this.#level(this.session);
    this.sitesButton.hidden = level !== 2;
    const reach = this.#sitesOf(this.session).length;
    /** @type {HTMLElement} */ (this.sitesButton.querySelector(".files-count")).textContent = reach ? String(reach) : "";
    const one = LEVELS.find((x) => x.level === level) ?? LEVELS[1];
    this.levelButton.replaceChildren(el("span", {}, one.name), el("span", { class: "ui-caret", "aria-hidden": "true" }, "▾"));
    this.levelButton.classList.toggle("is-apps", level === 3);
    this.levelButton.classList.toggle("is-closed", level === 1);
  }

  /** The session's level: the three to choose from, and nothing else. */
  #fillLevels() {
    const session = this.session;
    const now = this.#level(session);
    this.levelPanel.replaceChildren(el("div", { class: "ui-model-list" }, ...LEVELS.map((one) => {
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": one.level === now ? "true" : undefined },
        el("span", { class: "ui-model-name" }, one.name), el("span", { class: `ui-note ui-level-says${one.level === 3 ? " is-warning" : ""}` }, one.says));
      pick.addEventListener("click", () => {
        this.levelPanel.hidePopover();
        void this.#chooseLevel(session, one.level);
      });
      return el("div", { class: `ui-model-row${one.level === now ? " is-current" : ""}` }, pick);
    })));
  }

  /** The sites a session may reach at Limited: its own, and those a credential names. @param {Session} session */
  #sitesOf(session) {
    return [...new Set([...this.#rules(session).sites, ...credentialSites()])];
  }

  /** Let a session reach a site its agent was refused. @param {Session} session @param {string} host */
  async #allowSite(session, host) {
    const site = siteOf(host);
    const rules = this.#rules(session);
    if (!rules.sites.includes(site)) await this.#changeRules(session, { sites: [...rules.sites, site] });
    // An agent that stopped (to ask for the site) goes on: it is told the site is allowed ([Environment]), and no
    // message is made up; one still at work is told before its next step.
    const idle = session.id && !session.controller && !session.busy && !session.starting && !session.compacting && session.state.items.length;
    if (session === this.session) toast(`Allowed: ${site}`);
    if (idle) await this.#turn(session, []);
  }

  /**
   * The sites a session may reach at Limited, to see, add and remove: those of the session (written in its messages, or
   * added here), and those a credential names (allowed in every session; changed under Settings › Credentials).
   * @param {Session} session
   */
  #sitesDialog(session) {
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
      const rules = this.#rules(session);
      const named = credentialSites().filter((site) => !rules.sites.includes(site));
      const input = /** @type {HTMLInputElement} */ (el("input", { type: "text", class: "ui-site-input", placeholder: "example.org",
        spellcheck: "false", "aria-label": "Site" }));
      const error = el("p", { class: "form-error", role: "alert" });
      error.hidden = true;
      const form = el("form", { class: "ui-site-add" }, input, el("button", { type: "submit", class: "button button-small" }, "Add"));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const site = siteOf(input.value.replace(/^\s*[a-z]+:\/\//i, "").replace(/[/?#:].*$/, ""));
        if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/.test(site)) {
          error.textContent = `Not a site: ${input.value}`;
          error.hidden = false;
          return;
        }
        if (!this.#rules(session).sites.includes(site)) await this.#changeRules(session, { sites: [...this.#rules(session).sites, site] });
        draw();
        /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
      });
      const own = rules.sites.map((site) => {
        const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": `Remove ${site}`, title: `Remove ${site}` }, icon("close"));
        remove.addEventListener("click", async () => {
          await this.#changeRules(session, { sites: this.#rules(session).sites.filter((one) => one !== site) });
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
        form, error,
        el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "This session"),
          own.length ? el("ul", { class: "ui-site-list" }, ...own) : el("p", { class: "ui-note" }, "None yet.")),
        named.length ? el("div", { class: "ui-site-section" }, el("p", { class: "ui-presets-label" }, "From credentials"),
          el("ul", { class: "ui-site-list" }, ...named.map((site) => el("li", { class: "ui-site is-credential" }, el("span", {}, site)))),
          manage) : null,
        el("div", { class: "form-actions" }, done)].filter((part) => part !== null));
    };
    draw();
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLInputElement | null} */ (body.querySelector(".ui-site-input"))?.focus();
  }

  /** @param {Session} session @param {1 | 2 | 3} level */
  async #chooseLevel(session, level) {
    if (this.#level(session) === level) return;
    await this.#changeRules(session, { level });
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
   * An HTML file shown as a page, in a session without apps: cleaned (core/report.js) and shown with no scripts, loading
   * nothing. @param {Session} session @param {string} path @param {string} html
   * @returns {Promise<{title: string, tables: number, charts: number, left: string, empty: boolean}>}
   */
  async #showPage(session, path, html) {
    const cleaned = cleanReport(html, await this.#reportStyle());
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame ui-page", title: path }));
    frame.setAttribute("sandbox", ""); // no scripts, no origin, no forms, no navigation of anything else
    frame.srcdoc = cleaned.document;
    this.#setShown(session, path, frame);
    if (frame.classList.contains("is-arriving")) {
      session.panel.host.append(frame);
      frame.addEventListener("load", () => {
        frame.classList.remove("is-arriving");
        frame.dispatchEvent(new Event("ui-arrived"));
      }, { once: true });
    } else session.panel.host.replaceChildren(frame);
    if (session === this.session) this.#drawAppBar();
    return { title: cleaned.title, tables: cleaned.tables, charts: cleaned.charts, emptyCharts: cleaned.emptyCharts,
      emptyTables: cleaned.emptyTables, left: removedText(cleaned.removed), empty: cleaned.empty };
  }

  #drawRail() {
    const working = new Set([...this.open.values()].filter((session) => session.controller).map((session) => /** @type {string} */ (session.id)));
    const listed = this.store.listSessions().filter((session) => session.started !== false || session.id === this.session.id);
    this.rail.update(/** @type {any} */ (listed), this.session.id, working);
    const meta = this.session.id ? this.store.sessions.get(this.session.id) : null;
    this.title.textContent = meta?.title ?? "";
    document.title = meta ? `${meta.title} · ${text.appName}` : text.appName;
  }

  /** Show a session (or a new one: it starts with the first message or file). The session left keeps working. @param {string | null} id */
  async #openSession(id) {
    const asked = (this.asked = (this.asked ?? 0) + 1);
    if (id && id === this.session.id) return;
    if (id && this.store.sessions.has(id)) {
      await this.store.refresh(id); // as kept now: another tab may have changed its model
      if (asked !== this.asked) return;
    }
    /** @type {Session} */
    let session;
    if (id && this.open.has(id)) {
      session = /** @type {Session} */ (this.open.get(id));
    } else if (id && this.store.sessions.has(id)) {
      const { items, outcome } = await this.store.load(id);
      if (asked !== this.asked) return; // another session was asked for meanwhile
      const meta = this.store.sessions.get(id);
      setRules(id, { level: meta?.level ?? DEFAULT_RULES.level,
        sites: meta?.sites ?? [...new Set(items.flatMap((item) => (item.type === "user" ? sitesIn(item.text) : [])))] });
      session = this.open.get(id) ?? this.#newSession(id, items);
      if (outcome && !session.state.outcome) session.state.outcome = outcome;
      if (!session.draft) session.draft = savedDraft(id); // what was being written when the page closed
      this.open.set(id, session);
      // a session kept before sessions had their own model takes the one it is shown with, from now on
      if (meta && !meta.model) void this.store.setModel(id, this.#choiceOf(this.#modelOf(session)));
    } else {
      if (id) history.replaceState(null, "", location.pathname);
      if (!this.session.id) { // already a new session
        this.#redraw();
        if (!window.matchMedia(NARROW).matches) this.composer.focus();
        return;
      }
      session = this.blank ?? this.#newSession(null, []); // the new session left unsent keeps its draft
      this.blank = null;
    }
    const left = this.session;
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
    this.session = session;
    session.panel.host.classList.remove("is-away");
    session.panel.host.inert = false;
    this.store.show(session.id);
    this.transcript.forget();
    this.composer.reset();
    this.composer.setText(session.draft);
    this.composer.setChips(session.chips);
    this.#redraw();
    if (session.scroll === undefined) this.transcript.stickToBottom();
    else {
      this.scroller.scrollTop = session.scroll;
      this.transcript.stick = this.scroller.scrollHeight - session.scroll - this.scroller.clientHeight < 48;
    }
    this.transcript.jump.hidden = this.transcript.stick || !session.state.messages.length;
    if (!window.matchMedia(NARROW).matches) this.composer.focus();
    if (session.panel.resting && session.panel.shown) {
      session.panel.resting = false;
      void this.#show(session, session.panel.shown);
    } else if (!session.panel.shown) { // the newest app the agent made runs at once (not a page it fetched)
      const app = this.store.list().find((file) => /\.html?$/i.test(file.path) && !file.path.startsWith("tmp/"));
      if (app) void this.#show(session, app.path);
    }
    this.#openSide(session.side ?? (!sideClosed() && Boolean(session.panel.shown) && !window.matchMedia(COVERS).matches));
    this.#openFiles(!filesClosed() && this.store.list().length > 0 && !window.matchMedia(COVERS).matches);
  }

  /** Show or hide the preview beside the conversation (over it on a narrow screen, in place of the file list). @param {boolean} open */
  #openSide(open) {
    this.side.inert = !open;
    this.shell.classList.toggle("side-open", open);
    if (open && window.matchMedia(COVERS).matches) this.#openFiles(false);
  }

  /** Show or hide the session's file list beside the conversation (over it on a narrow screen). @param {boolean} open */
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
        const room = (this.side.parentElement?.clientWidth ?? window.innerWidth) - 360; // the session keeps 360 px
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
    this.#drawModel();
    this.#drawLevel();
    this.#drawRail();
    this.#drawFiles();
    this.#drawAppBar();
    this.#draw();
  }

  /** The session shown, made now if it is new (its first message or file starts it). @param {string} title */
  async #started(title) {
    const session = this.session;
    if (session.id) return session;
    const rules = { ...this.#rules(session) };
    const meta = await this.store.newSession(title, { ...rules, ...this.#choiceOf(this.#modelOf(session)) }); // its model from now on
    setRules(meta.id, rules); // what its agent may do, from now on by its id
    session.id = meta.id;
    session.state.session.id = meta.id;
    this.open.set(meta.id, session);
    if (this.session === session) history.replaceState(null, "", `#${meta.id}`); // no hashchange: it is shown already
    this.#drawRail();
    return session;
  }

  /**
   * A better title than the first words, written by the model in the background.
   * @param {string} id @param {string} message what the session is about (the first message, or more)
   */
  async #writeTitle(id, message) {
    const first = this.store.sessions.get(id)?.title;
    try {
      const c = this.#modelOfId(id);
      const config = configOf(c);
      const result = await runModelStep({ connection: c, callPrefix: "title",
        request: { ...buildRequest({ model: config.model || MODEL_ID, system: TITLE_PROMPT, tools: [], maxTokens: 1024,
          items: [{ id: "title", type: "user", text: message.slice(0, 6000) }] }), ...(config.side_extra ?? {}) } });
      const line = result.text.split("\n").map((one) => one.trim()).find(Boolean) ?? "";
      const title = line.replace(/[*_`#>]+/g, "").replace(/^(title|titel)\s*:\s*/i, "")
        .replace(/^["'“”«»\s]+|["'“”«»\s.]+$/g, "").slice(0, 80);
      const now = this.store.sessions.get(id);
      if (title && now && now.titled !== "user" && (now.title === first || now.titled === "model")) await this.store.rename(id, title, "model");
    } catch { /* the first words stay the title */ }
  }

  /** @param {"all" | "live"} [change] */
  #draw(change = "all") {
    const { state, controller } = this.session;
    this.transcript.update(state, change);
    this.empty.hidden = state.messages.length > 0;
    this.composer.update({ running: Boolean(controller), stopping: Boolean(controller?.signal.aborted), disabled: false });
    this.errorButton.disabled = Boolean(controller); // the agent is at work: it takes errors when it is done
    this.#drawQueue();
    this.#drawAsks();
    if (change === "all") this.#drawContext();
    const outcome = state.outcome;
    this.notices.replaceChildren();
    if (this.session.busy) {
      this.notices.append(el("div", { class: "notice-inline ui-compacting", role: "status" },
        el("span", { class: "dots", "aria-hidden": "true" }), el("span", {}, "Preparing images…")));
    }
    if (this.session.editing) {
      const cancel = el("button", { type: "button", class: "button button-small button-quiet" }, "Cancel");
      cancel.addEventListener("click", () => {
        this.session.editing = undefined;
        this.session.draft = "";
        this.session.chips = [];
        keepDraft(this.session.id, "");
        this.composer.setText("");
        this.composer.setChips([]);
        this.#draw();
      });
      this.notices.append(el("div", { class: "notice-inline", role: "status" },
        el("span", {}, "Editing. Send replaces this message and everything after it."), cancel));
    }
    if (this.session.compacting) {
      this.notices.append(el("div", { class: "notice-inline ui-compacting", role: "status" },
        el("span", { class: "dots", "aria-hidden": "true" }),
        el("span", {}, "Compacting…")));
    }
    if (outcome && !controller) {
      // the person's message has no answer yet (after it only notes to the agent and compactions)
      const last = state.items.findLast((item) => item.type !== "note");
      const unanswered = ["user", "compaction"].includes(last?.type ?? "") && outcome.kind !== "stopped";
      const again = el("button", { type: "button", class: "button button-small" }, unanswered ? "Try again" : "Continue");
      again.addEventListener("click", () => void this.#continue(this.session, outcome.code === "max_tokens"
        ? "Your last answer was cut off at the length limit before it finished. Do it in smaller steps: write a small "
          + "working version first, then add to it with edit_file."
        : "Continue where you stopped.", true));
      const said = outcome.code === "steps" ? "Step limit reached."
        : outcome.kind === "stopped" ? "Stopped."
          : outcome.message || "Something went wrong.";
      this.notices.append(el("div", { class: "notice-inline", role: outcome.kind === "stopped" ? "status" : "alert" },
        outcome.answer ? answerView(said, outcome.answer) : el("span", {}, said), outcome.retryable ? again : null));
    }
  }

  /** Continue a session: a message of its own, which leaves what the person is writing alone. @param {Session} session @param {string} message */
  async #continue(session, message, resume = false) {
    if (session.controller || !session.id) return;
    // Continue: calls a Stop left unrun run first; then the model goes on with their results.
    const calls = resume ? pendingCalls(session.state) : [];
    if (calls.length) {
      await this.#turn(session, [], calls);
      return;
    }
    const last = session.state.items.findLast((item) => item.type !== "note"); // a note to the agent is not an answer
    if (resume && (last?.type === "user" || last?.type === "tool_result" || last?.type === "compaction")) {
      await this.#turn(session, []); // the model answers again from where it was: no message is made up
      return;
    }
    /** @type {import("../core/protocol.js").UserItem} */
    const item = { id: newId(), type: "user", text: message };
    addMessage(session.state, item.id, message, []);
    this.transcript.stickToBottom();
    await this.#turn(session, [item]);
  }

  /** What the person wrote: sent at once, or put in the session's queue while its agent works. @param {string} message */
  async #send(message) {
    const session = this.session;
    if (!message.trim() && !session.chips.some((chip) => chip.state === "ready")) return;
    if (session.id) { // its model as kept now (another tab may have changed it): the checks below and /compact use it
      await this.store.refresh(session.id);
      if (this.session === session) this.#drawModel();
    }
    const files = session.chips.filter((chip) => chip.state === "ready" && chip.path)
      .map((chip) => ({ wid: "", workspace: "", path: /** @type {string} */ (chip.path), size: chip.size }));
    // A message that does not fit in the context window on its own is not sent: the words stay.
    const alone = estimate(this.#request("", [{ id: "", type: "user", text: message, files }]), session.ratio ?? 1).total;
    if (alone > this.#window(session)) {
      toast(`Too long: about ${tokensText(alone)} tokens, context window ${tokensText(this.#window(session))}. Attach it as a file.`,
        { error: true });
      return;
    }
    const command = /^\/compact\b\s*([\s\S]*)$/i.exec(message.trim());
    if (command) {
      if (await this.#compactNow(session, command[1].trim())) this.composer.sent(message); // refused: the words stay
      return;
    }
    session.chips = [];
    session.draft = "";
    keepDraft(session.id, "");
    this.composer.sent(message);
    this.composer.setChips([]);
    if (session.editing) {
      const editing = session.editing;
      session.editing = undefined;
      if (session.controller) { // the agent at work stops first; what it did is kept until the edit replaces it
        session.controller.abort();
        this.#draw();
        await session.finished;
      }
      const at = session.state.items.findIndex((item) => item.id === editing.id);
      const kept = editing.files;
      if (at >= 0) {
        await this.#untold(session, session.state.items.slice(at));
        session.state.items = session.state.items.slice(0, at);
        session.state.messages = messagesOf(session.state.items);
        session.state.outcome = null;
        await this.store.saveItems(/** @type {string} */ (session.id), session.state.items, null);
        void this.#post(session, message, [...kept.filter((file) => !files.some((one) => one.path === file.path)), ...files]);
        return;
      }
    }
    if (session.controller || session.busy || session.starting || session.compacting) {
      session.queue.push({ id: newId(), text: message, files });
      this.#drawQueue();
      return;
    }
    void this.#post(session, message, files); // the composer is free at once
  }

  /**
   * The sites the agent of the session shown asks to reach (it was refused them at Limited), each with Allow (the
   * session may reach it, and a stopped agent goes on) and Ignore. One allowed meanwhile, or another level, ends it.
   */
  #drawAsks() {
    const session = this.session;
    const sites = this.#sitesOf(session);
    session.asks = this.#level(session) === 2 ? (session.asks ?? []).filter((host) => !siteAllowed(host, sites)) : [];
    this.asksView.hidden = !session.asks.length;
    this.asksView.replaceChildren(...session.asks.map((host) => {
      const allow = el("button", { type: "button", class: "button button-small" }, "Allow");
      allow.addEventListener("click", () => void this.#allowSite(session, host));
      const ignore = el("button", { type: "button", class: "button button-small button-quiet" }, "Ignore");
      ignore.addEventListener("click", () => {
        session.asks = (session.asks ?? []).filter((one) => one !== host);
        this.#drawAsks();
      });
      return el("li", { class: "ui-ask" }, el("span", { class: "ui-ask-text" }, "The agent asks to reach ", el("strong", {}, host)),
        allow, ignore);
    }));
  }

  /** Send the queue now: the agent stops, and every message waiting goes at once, as one. @param {Session} session */
  #sendNow(session) {
    if (!session.queue.length) return;
    if (session.controller) {
      session.sendAll = true; // sent as soon as the stopped turn has ended
      session.controller.abort();
      this.#draw();
    } else if (!session.busy && !session.starting && !session.compacting) {
      const all = this.#takeQueue(session);
      void this.#post(session, all.text, all.files);
    }
  }

  /** Every message of a session's queue, as one (in the order written), and the queue emptied. @param {Session} session */
  #takeQueue(session) {
    const queued = session.queue;
    session.queue = [];
    if (this.session === session) this.#drawQueue();
    const files = queued.flatMap((one) => one.files).filter((file, i, all) => all.findIndex((other) => other.path === file.path) === i);
    return { text: queued.map((one) => one.text).filter((text) => text.trim()).join("\n\n"), files };
  }

  /** The queue of the session shown: each message with remove, and under the last one how to send it now. */
  #drawQueue() {
    const session = this.session;
    this.queueView.hidden = !session.queue.length;
    const now = el("button", { type: "button", class: "ui-queue-now" }, `${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter to send now`);
    now.addEventListener("click", () => this.#sendNow(session));
    this.queueView.replaceChildren(...session.queue.map((queued) => {
      const remove = el("button", { type: "button", class: "rail-toggle", "aria-label": "Remove from the queue",
        title: "Remove from the queue" }, icon("close"));
      remove.addEventListener("click", () => {
        session.queue = session.queue.filter((one) => one !== queued);
        this.#drawQueue();
      });
      return el("li", { class: "ui-queued" }, el("span", { class: "ui-queued-label" }, "Queued"),
        el("span", { class: "ui-queued-text", title: queued.text }, queued.text),
        queued.files.length ? el("span", { class: "ui-queued-files" }, `${queued.files.length} file${queued.files.length === 1 ? "" : "s"}`) : null,
        remove);
    }), ...(session.queue.length ? [el("li", { class: "ui-queue-foot" }, now)] : []));
  }

  /**
   * Send a message of a session now: it starts its turn.
   * @param {Session} session @param {string} message @param {import("../core/protocol.js").AttachedFile[]} files
   */
  async #post(session, message, files) {
    const first = !session.state.items.length;
    if (!session.id) {
      session.starting = true; // until the session exists: a second send in it meanwhile waits in its queue
      const started = await this.#started(firstWords(message)).finally(() => (session.starting = false));
      if (started !== session) return;
    }
    // The sites the message names: this session may reach them at Limited from now on.
    const rules = this.#rules(session);
    const found = sitesIn(message).filter((site) => !rules.sites.includes(site));
    if (found.length) {
      await this.#changeRules(session, { sites: [...rules.sites, ...found] });
      if (rules.level === 2 && session === this.session) {
        toast(`Allowed: ${found.join(", ")}`, { action: { label: "Edit", run: () => this.#sitesDialog(session) } });
      }
    }
    /** @type {import("../core/protocol.js").ImageRef[]} */
    const images = [];
    // The message shows at once; the images the model will see join it as they are made (before the turn starts).
    const seeing = this.#modelOf(session).vision && files.some((file) => /\.(png|jpe?g|gif|webp|svg|bmp|pdf)$/i.test(file.path));
    /** @type {import("../core/protocol.js").UserItem} */
    const item = { id: newId(), type: "user", text: message, ...(files.length ? { files } : {}), ...(seeing ? { images } : {}) };
    addMessage(session.state, item.id, message, files, images);
    if (session === this.session) {
      this.transcript.stickToBottom();
      this.#draw();
    }
    if (seeing) session.busy = true; // a message sent meanwhile waits in the queue
    if (seeing) { // the images among the files, as the model sees them: as many as fit in 40% of the context window,
      // and with the message in all of it
      const ratio = session.ratio ?? 1;
      const room = Math.min(this.#window(session) * 0.4,
        this.#window(session) - estimate(this.#request(/** @type {string} */ (session.id), [{ ...item, images: [] }]), ratio).total);
      const fits = (/** @type {import("../core/protocol.js").ImageRef} */ image) => imageTokens([...images, image]) * ratio <= room;
      for (const file of files) {
        const stored = this.store.get(file.path, session.id);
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
        if (session === this.session) this.#draw();
      }
      if (!images.length) delete item.images;
      session.busy = false;
    }
    if (first) {
      const id = /** @type {string} */ (session.id);
      const named = this.store.sessions.get(id)?.title;
      if (message.trim() && session.chips.length === 0 && files.length && named === (files.length === 1 ? files[0].path : `${files.length} files`)) {
        await this.store.rename(id, firstWords(message), "words");
      }
    }
    await this.#turn(session, [item]);
    // The title: written by the model after the first message and its answer, and again after the second.
    const exchanges = session.state.items.filter((one) => one.type === "user").length;
    if (session.id && exchanges <= 2) void this.#writeTitle(session.id, this.#conversation(session));
  }

  /** The session so far, short, for its title: each message, the agent's answer to it, and the files. @param {Session} session */
  #conversation(session) {
    const parts = [];
    let answer = "";
    for (const item of session.state.items) {
      if (item.type === "user") {
        if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
        answer = "";
        const attached = (item.files ?? []).map((file) => file.path);
        parts.push(`The user wrote: ${item.text.slice(0, 2000)}${attached.length ? `\n[Attached files: ${attached.join(", ")}]` : ""}`);
      } else if (item.type === "assistant" && item.text) answer = item.text;
    }
    if (answer) parts.push(`The agent answered: ${answer.slice(0, 1200)}`);
    const made = session.id ? this.store.list(session.id).map((file) => file.path).slice(0, 8) : [];
    if (made.length) parts.push(`Files in the session: ${made.join(", ")}`);
    return parts.join("\n\n");
  }

  /**
   * One turn of a session, which goes on whichever session is shown.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} begin
   * @param {{call_id: string, name: string, input: Record<string, unknown>}[]} [rerun] calls to run first (Continue)
   */
  async #turn(session, begin, rerun = []) {
    const sessionId = /** @type {string} */ (session.id);
    const state = session.state;
    const draw = (/** @type {"all" | "live"} */ change = "all") => {
      if (this.session === session) this.#draw(change);
    };
    const controller = new AbortController();
    session.controller = controller;
    /** @type {() => void} */
    let ended = () => {};
    session.finished = new Promise((resolve) => (ended = resolve));
    state.outcome = null;
    this.#drawRail();
    draw();
    const history = state.items;
    const progress = [...history, ...begin];
    session.progress = progress;
    // Saved as interrupted while it works: a reload or a closed tab finds Continue there (the end saves how it ended).
    const keep = () => void this.store.saveItems(sessionId, [...progress], INTERRUPTED);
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
        await runTools(this.#toolsOf(session), rerun, controller.signal, onTool, newId, begin);
      } catch { /* Stopped again: what finished is kept, the model is not asked */ }
    }
    const result = controller.signal.aborted
      ? { status: /** @type {const} */ ("stopped"), items: [...begin], usage: null, error: null }
      : await runTurn({
      history, start: begin, tools: this.#toolsOf(session), offered: () => offeredTools(configOf(this.#modelOf(session))),
      modelId: () => this.#modelOf(session).model || MODEL_ID, newId,
      signal: controller.signal,
      prepare: (all, signal) => this.#prepare(session, all, signal),
      onItem: (item) => {
        const before = progress.at(-1);
        progress.push(item);
        keep();
        // a note for the message just sent stands before it, where the model gets it (as messagesOf)
        const shown = messagesOf([item]);
        if (item.type === "note" && before?.type === "user" && state.messages.at(-1)?.kind === "user") state.messages.splice(-1, 0, ...shown);
        else state.messages.push(...shown);
        draw();
      },
      onUsage: (usage) => {
        if (session.sent && usage.input_tokens > 0) session.ratio = Math.min(3, Math.max(0.3, usage.input_tokens / session.sent));
        if (this.session === session) this.#drawContext();
      },
      step: async (items, signal, onEvent) => {
        const request = this.#request(sessionId, items);
        session.sent = estimate(request).total;
        return runModelStep({ connection: this.#modelOf(session), request, callPrefix: `call_${newId()}`, signal, onEvent });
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
    session.controller = null;
    session.progress = undefined;
    const outcome = state.outcome;
    state.items = items;
    state.messages = messagesOf(items);
    state.run = null;
    if (result.status === "stopped") stopTools(state); // marks the calls that never ran (and sets an outcome, replaced below)
    state.outcome = result.status === "failed" ? (outcome ?? { kind: "failed", ...result.error })
      : result.status === "stopped" ? { kind: "stopped", code: controller.signal.aborted ? "stopped" : "steps", message: "",
        retryable: true } : null;
    await this.store.saveItems(sessionId, items, state.outcome);
    ended();
    this.#drawRail();
    draw();
    // The app as the person will use it, not as the agent's last test left it.
    if (session.panel.tested && session.panel.shown && session.panel.frame && /\.(html?|svg)$/i.test(session.panel.shown)) {
      session.panel.tested = false;
      void this.#show(session, session.panel.shown);
    }
    if (session.sendAll && session.queue.length) { // send now: all of the queue, as one message
      session.sendAll = false;
      const all = this.#takeQueue(session);
      void this.#post(session, all.text, all.files);
      return;
    }
    session.sendAll = false;
    const next = result.status === "done" ? session.queue[0] : undefined;
    if (next) {
      session.queue = session.queue.filter((one) => one !== next);
      if (this.session === session) this.#drawQueue();
      void this.#post(session, next.text, next.files);
      return;
    }
    if (this.session !== session && !controller.signal.aborted) {
      const title = this.store.sessions.get(sessionId)?.title ?? "A session";
      toast(result.status === "failed" ? `"${title}" stopped with a problem`
        : result.status === "stopped" ? `"${title}" paused after many steps` : `"${title}" is done`,
        { error: result.status === "failed" });
    }
  }

  #stop() {
    this.session.controller?.abort();
    this.#draw();
  }

  /**
   * Put a message of the session back in the composer, to change and send again. While the agent works it goes on until
   * the changed message is sent (sending it stops the agent); Cancel leaves it at work.
   * @param {Session} session @param {string} id
   */
  #editMessage(session, id) {
    const item = (session.progress ?? session.state.items).find((one) => one.id === id); // the turn at work holds its message
    if (item?.type !== "user") return;
    session.editing = { id, files: [] };
    session.chips = (item.files ?? []).filter((file) => this.store.get(file.path, session.id))
      .map((file) => ({ key: newId(), name: file.path, size: file.size, state: /** @type {const} */ ("ready"), path: file.path }));
    this.composer.setChips(session.chips);
    this.composer.setText(item.text);
    session.draft = item.text;
    this.composer.focus();
    this.#draw();
  }

  /**
   * Items taken away (an edit, Try again): a note among them is no longer in what the model gets, so the agent is told
   * everything again at its next step (as after a compaction).
   * @param {Session} session @param {import("../core/protocol.js").Item[]} removed
   */
  async #untold(session, removed) {
    if (session.id && removed.some((item) => item.type === "note")) await this.store.setTold(session.id, null);
  }

  /** The last answer written again: the turn after the last message runs anew. @param {Session} session */
  async #retry(session) {
    if (session.controller || !session.id) return;
    const at = session.state.items.findLastIndex((item) => item.type === "user");
    if (at < 0) return;
    await this.#untold(session, session.state.items.slice(at + 1));
    session.state.items = session.state.items.slice(0, at + 1);
    session.state.messages = messagesOf(session.state.items);
    session.state.outcome = null;
    await this.store.saveItems(session.id, session.state.items, null);
    this.transcript.stickToBottom();
    await this.#turn(session, []);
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
      `Effort (${effort.field})`),
    el("div", { class: "ui-model-list" }, ...effort.choices.map((value) => {
      const current = value === effort.value;
      const pick = el("button", { type: "button", class: "ui-model-pick", "aria-current": current ? "true" : undefined },
        el("span", { class: "ui-model-name" }, effortName(value)),
        value === "" ? el("span", { class: "ui-note" }, "Nothing sent") : null);
      pick.addEventListener("click", () => {
        this.effortPanel.hidePopover();
        this.#chooseEffort(value);
      });
      return el("div", { class: `ui-model-row${current ? " is-current" : ""}` }, pick);
    })));
  }

  /**
   * Think this much in the session shown, from its agent's next step (kept with the session; a new session with this
   * model starts with it). @param {string} value
   */
  #chooseEffort(value) {
    const c = this.connection;
    if (effortOf(c)?.value === value) return;
    chooseEffort(c.id, value);
    this.#setModel(this.session, { model: c.id, effort: value });
    this.#changedModel();
  }

  /** The model of the session shown, or its settings, changed: its menus. */
  #changedModel() {
    this.#drawModel();
    this.#drawContext();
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
      body: "Sessions are not deleted.",
      onConfirm: async () => {
        removeConnection(c.id);
        after?.();
        if (!connections().length) return void location.reload(); // no model left: the page asks for one
        // a session that used it uses the one chosen last from now on
        for (const session of [...this.open.values(), this.session]) session.tools = null;
        this.#drawModel();
        this.#draw();
      } });
  }

  /**
   * The session shown thinks with another model from now on (a turn at work goes on with it from its next step);
   * other sessions keep theirs, and a new session starts with it. Its key, if it needs one this page does not have,
   * is asked for now.
   * @param {import("../runtime/connection.js").Connection} c @param {boolean} [quiet] a change to another model: no toast
   */
  #useModel(c, quiet = false) {
    if (quiet) { // another model changed, not chosen: the one in use stays where a new session starts
      useConnection(this.connection.id);
      for (const session of [...this.open.values(), this.session]) session.tools = null; // its vision may have changed
      return;
    }
    const same = c.id === this.connection.id;
    useConnection(c.id);
    this.#setModel(this.session, this.#choiceOf(c));
    for (const session of [...this.open.values(), this.session]) session.tools = null; // view_image comes and goes with vision
    this.#drawModel();
    this.#draw();
    toast(same ? `${c.name} is saved.` : `Model: ${c.name}`);
    void modelKey(c);
  }

  /**
   * A request of an app (frames/netshim.js): an address of this site's own (a relative one, as "data.csv") is
   * the session's file beside the app; any other goes through the web relay while the web is on.
   * @param {MessageEvent} event
   */
  async #appRequest(event) {
    const rendering = this.renders.get(/** @type {Window} */ (event.source));
    const session = rendering?.session ?? [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    if (!session) return;
    const { id, request } = event.data;
    const reply = (/** @type {object} */ body, /** @type {Transferable[]} */ transfer = []) =>
      /** @type {Window} */ (event.source).postMessage({ frameNet: 1, id, ...body }, "*", transfer);
    const method = String(request?.method || "GET").toUpperCase();
    let url;
    try {
      url = new URL(String(request?.url));
    } catch {
      return reply({ error: "Not a web address." });
    }
    if (rendering) { // a site's page being read: everything it asks for is of its site, through the relay
      if (url.origin === location.origin) return reply({ error: "Not a file of the site." });
      rendering.pending++;
      rendering.requests++;
      try {
        const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
          body: request?.body instanceof ArrayBuffer ? request.body : null }, rendering.signal, /** @type {string} */ (session.id));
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
    if (url.origin === location.origin) { // relative to the app: a file of the session
      const { path, file } = this.#appFile(session, url);
      const empty = (/** @type {number} */ status, /** @type {string} */ statusText) =>
        reply({ answer: { status, statusText, url: url.href, headers: {}, bytes: new ArrayBuffer(0) } });
      if (method !== "GET" && method !== "HEAD") {
        session.panel.webLog?.push(`${method} ${path} (a session file) 405: an app cannot change files`);
        return empty(405, "Method Not Allowed");
      }
      session.panel.webLog?.push(`${method} ${path} (a session file) ${file ? 200 : 404}`);
      if (!file) return empty(404, "Not Found");
      const bytes = method === "HEAD" ? new ArrayBuffer(0) : file.bytes.slice(0);
      return reply({ answer: { status: 200, statusText: "OK", url: url.href, headers: { "content-type": file.type }, bytes } }, [bytes]);
    }
    try {
      if (this.#level(session) < 3) throw new Error("This session has no apps.");
      const answer = await relayed({ url: url.href, method, headers: request?.headers ?? {},
        body: request?.body instanceof ArrayBuffer ? request.body : null }, undefined, /** @type {string} */ (session.id));
      session.panel.webLog?.push(`${method} ${answer.url} ${answer.status}`);
      reply({ answer }, [answer.bytes]);
    } catch (error) {
      session.panel.webLog?.push(`${method} ${url.href} failed: ${error instanceof Error ? error.message : error}`);
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** What an app keeps in its localStorage (frames/app.html), kept with the session for that file. @param {MessageEvent} event */
  #appKeeps(event) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    const items = event.data.items;
    if (!session?.id || !session.panel.shown || !items || typeof items !== "object") return;
    if (session.panel.testing || session.panel.frame?.dataset.agent) { // what a test does to it is not kept: the person's app stays as they left it
      const note = "localStorage changed by the test: not kept (the user's app keeps what the user saved)";
      if (session.panel.webLog && !session.panel.webLog.includes(note)) session.panel.webLog.push(note);
      return;
    }
    const kept = Object.fromEntries(Object.entries(items).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    if (JSON.stringify(kept).length > 6_000_000) return;
    void this.store.keepAppStorage(session.id, session.panel.shown, kept);
  }

  /**
   * A file an app downloads (an export it made): saved on the person's computer as any download is; during the
   * agent's test, noted in the report instead.
   * @param {MessageEvent} event
   */
  #appDownloads(event) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    const { name, mime, bytes } = event.data;
    if (!session || !(bytes instanceof ArrayBuffer)) return;
    const file = String(name || "download").replace(/[\\/]/g, "_").slice(0, 200);
    if (session.panel.testing) {
      session.panel.webLog?.push(`downloaded ${file} (${size(bytes.byteLength)}; not saved during a test, for the user it is)`);
      return;
    }
    save(file, new Blob([bytes], { type: String(mime || "application/octet-stream") }));
  }

  /** An app opens an address (a link, window.open): see #appGoes. @param {MessageEvent} event @param {string} url */
  #appOpens(event, url) {
    const session = [...this.open.values(), this.session].find((one) => one.panel.frame?.contentWindow === event.source);
    if (session && /^https?:\/\//i.test(url)) this.#appGoes(session, url);
  }

  /**
   * Where an app sends the person (a link, window.open, location.href): a file of the session (a relative address, as
   * "about.html") shows in the panel; an address elsewhere opens in a new tab while the web is on. During the agent's
   * test, it is noted in the report instead.
   * @param {Session} session @param {string} url
   */
  #appGoes(session, url) {
    if (this.#isOwn(url)) {
      const { path, file } = this.#appFile(session, new URL(url));
      if (session.panel.testing) {
        session.panel.webLog?.push(file ? `went to ${path} (a session file; the panel shows it to the user, `
          + "not during a test: test it with its own open_page)" : `went to ${path}, which is not a session file`);
      } else if (file) void this.#show(session, path);
      else toast(`The app links to ${path}, which is not a file in this session.`);
      return;
    }
    if (session.panel.testing) session.panel.webLog?.push(`opened ${url} (it opens in a new tab for the user; not during a test)`);
    else if (webFor(session.id)) window.open(url, "_blank", "noopener,noreferrer");
    else toast(`The app tried to open ${url}, but this session has no web.`);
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
   * The session's file an app names by a relative address. The app's page is at /frames/app/<its path>, so "data.csv"
   * of "site/index.html" arrives as /frames/app/site/data.csv: site/data.csv, or else (written as if from the top of
   * the session's files) data.csv.
   * @param {Session} session @param {URL} url @returns {{path: string, file: ReturnType<Store["get"]>}}
   */
  #appFile(session, url) {
    let asked = url.pathname.replace(/^\/frames\/app\//, "").replace(/^\/frames\//, "").replace(/^\//, "");
    try {
      asked = decodeURIComponent(asked);
    } catch { /* as it is */ }
    const exact = this.store.get(asked, session.id);
    if (exact) return { path: asked, file: exact };
    const shown = session.panel.shown ?? "";
    const folder = shown.includes("/") ? shown.slice(0, shown.lastIndexOf("/") + 1) : "";
    const top = folder && asked.startsWith(folder) ? this.store.get(asked.slice(folder.length), session.id) : null;
    return top ? { path: asked.slice(folder.length), file: top } : { path: asked, file: null };
  }

  /** The context window of a session's model, in tokens. @param {Session} [session] */
  #window(session = this.session) {
    return Number(this.#modelOf(session).context) || 32_768;
  }

  /** The request of a session's next step. @param {string} sessionId @param {import("../core/protocol.js").Item[]} items */
  #request(sessionId, items) {
    const c = this.#modelOfId(sessionId);
    const config = configOf(c);
    return { ...buildRequest({ model: config.model || MODEL_ID, system: systemPrompt(), items,
      tools: offeredTools(config), reasoningField: config.reasoning_field ?? null, modelId: config.model || MODEL_ID,
      vision: Boolean(config.vision), apiItems: c.api === "responses" }), ...effortBody(config.effort) };
  }

  /** How full a session's context is now. @param {Session} session */
  #fill(session) {
    const items = session.progress ?? session.state.items;
    return estimate(this.#request(/** @type {string} */ (session.id), items), session.ratio ?? 1);
  }

  /**
   * Before each step of a turn: a context that is nearly full is compacted, and what changed is told (a note). The
   * compaction and the note are the turn's next items.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #prepare(session, all, signal) {
    // its model and settings as kept now (another tab may have changed them): the step uses those
    await this.store.refresh(/** @type {string} */ (session.id));
    if (this.session === session) this.#drawModel();
    const compaction = await this.#compactIfDue(session, all, signal);
    const note = await this.#note(session, compaction ? [...all, compaction] : all);
    return [compaction, note];
  }

  /**
   * What the agent is told before its next step (runtime/state.js): everything at a session's start and
   * after a compaction, else what the user changed since it was last told; null when nothing did.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all
   * @returns {Promise<import("../core/protocol.js").NoteItem | null>}
   */
  async #note(session, all) {
    const id = /** @type {string} */ (session.id);
    const now = stateOf(this.store, id);
    const { text, label } = told(this.store.toldOf(id), now, this.store, id);
    await this.store.setTold(id, now);
    return text ? { id: newId(), type: "note", text, label } : null;
  }

  /**
   * A compaction, when the context is full enough, else null.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   */
  async #compactIfDue(session, all, signal) {
    const since = all.findLastIndex((item) => item.type === "compaction");
    const fresh = all.slice(since + 1);
    // Only once the model has taken a step since the last compaction, and has seen the images tools showed since its
    // last step (a message's images go on after the summary with the message: core/openai.js).
    if (!fresh.some((item) => item.type === "assistant")) return null;
    const unseen = all.slice(all.findLastIndex((item) => item.type === "assistant") + 1);
    if (unseen.some((item) => item.type === "tool_result" && item.images?.length)) return null;
    const { total } = estimate(this.#request(/** @type {string} */ (session.id), all), session.ratio ?? 1);
    if (total < this.#window(session) * COMPACT_AT) return null;
    return this.#compaction(session, all, signal, { auto: true });
  }

  /**
   * The conversation so far summarized, as a compaction item.
   * @param {Session} session @param {import("../core/protocol.js").Item[]} all @param {AbortSignal | undefined} signal
   * @param {{auto: boolean, focus?: string}} how
   * @returns {Promise<import("../core/protocol.js").CompactionItem>}
   */
  async #compaction(session, all, signal, { auto, focus = "" }) {
    session.compacting = true;
    if (this.session === session) this.#draw();
    try {
      const before = estimate(this.#request(/** @type {string} */ (session.id), all), session.ratio ?? 1).total;
      // The person's latest message without an answer is not summarized: it goes on after the summary as it was
      // written (core/openai.js).
      const last = all.findLast((item) => item.type === "user");
      const answered = all.at(-1)?.type === "assistant" && /** @type {any} */ (all.at(-1)).tool_calls.length === 0;
      const keep = last && !answered ? last.id : "";
      const reserve = estimate(this.#request(/** @type {string} */ (session.id), last && keep ? [last] : []), session.ratio ?? 1).total;
      const c = this.#modelOf(session);
      const config = configOf(c);
      const summary = await summarize({ connection: c, items: all.filter((item) => item.id !== keep), model: config.model || MODEL_ID,
        extra: config.side_extra, signal, focus, contextWindow: this.#window(session), ratio: session.ratio ?? 1, reserve });
      await this.store.setTold(/** @type {string} */ (session.id), null); // after it, the agent is told everything again
      return { id: newId(), type: "compaction", summary, tokens_before: Math.round(before), auto, ...(keep ? { keep } : {}) };
    } finally {
      session.compacting = false;
      if (this.session === session) this.#draw();
    }
  }

  /**
   * Compact a session now (the Compact button, or /compact). Says whether it started.
   * @param {Session} session @param {string} focus @returns {Promise<boolean>}
   */
  async #compactNow(session, focus = "") {
    const limit = focusLimit(this.#window(session), session.ratio ?? 1);
    if (focus.length > limit) {
      toast(`Too long after /compact: ${focus.length.toLocaleString("en")} characters (max ${limit.toLocaleString("en")}).`,
        { error: true });
      return false;
    }
    if (session.controller || session.busy) {
      toast("The agent is working.");
      return false;
    }
    if (!session.id || !session.state.items.length) {
      toast("Nothing to compact.");
      return false;
    }
    if (session.state.items.at(-1)?.type === "compaction") {
      toast("The session was just compacted.");
      return false;
    }
    if (session.editing) {
      session.editing = undefined;
      session.chips = [];
      if (this.session === session) this.composer.setChips([]);
    }
    const controller = new AbortController();
    session.controller = controller;
    this.#drawRail();
    try {
      const item = await this.#compaction(session, session.state.items, controller.signal, { auto: false, focus });
      session.state.items = [...session.state.items, item];
      session.state.messages = messagesOf(session.state.items);
      await this.store.saveItems(/** @type {string} */ (session.id), session.state.items, session.state.outcome);
      if (this.session === session) this.transcript.stickToBottom();
    } catch (error) {
      if (!controller.signal.aborted) toast(`Could not compact: ${error instanceof Error ? error.message : error}`, { error: true });
    } finally {
      session.controller = null;
      this.#drawRail();
      if (this.session === session) this.#draw();
    }
    const next = controller.signal.aborted ? undefined : session.queue[0]; // what was written meanwhile goes now
    if (next) {
      session.queue = session.queue.slice(1);
      if (this.session === session) this.#drawQueue();
      void this.#post(session, next.text, next.files);
    }
    return true;
  }

  /** The ring in the header: how full the session's context is. */
  #drawContext() {
    const session = this.session;
    const items = session.progress ?? session.state.items;
    this.contextButton.hidden = !session.id || !items.length;
    if (this.contextButton.hidden) return;
    const { total } = this.#fill(session);
    const share = Math.min(1, total / this.#window());
    const percent = Math.round(share * 100);
    const level = share >= COMPACT_AT ? "is-full" : share >= 0.5 ? "is-half" : "";
    this.contextButton.className = `ui-context ${level}`.trim();
    this.contextButton.style.setProperty("--fill", String(share));
    this.contextButton.title = `Context: ${tokensText(total)} of ${tokensText(this.#window())} tokens (${percent}%)`;
    this.contextButton.setAttribute("aria-label", this.contextButton.title);
    this.contextButton.replaceChildren(el("span", { class: "ui-ring", "aria-hidden": "true" }), el("span", {}, `${percent}%`));
    if (this.contextPanel.matches(":popover-open")) this.#fillContext();
  }

  /** What fills the context, and Compact. */
  #fillContext() {
    const session = this.session;
    const items = session.progress ?? session.state.items;
    const { total, parts, imageCount } = this.#fill(session);
    const window = this.#window();
    const share = (/** @type {number} */ n) => `${Math.max(0, (n / window) * 100).toFixed(1)}%`;
    const rows = /** @type {[string, number, string][]} */ ([
      ["Instructions and tools", parts.instructions, "a"],
      ...(parts.notes ? /** @type {const} */ ([["Session notes (NOTES.md)", parts.notes, "f"]]) : []), ["Messages", parts.messages, "c"],
      ["Tool results", parts.results, "d"], [`Images (${imageCount} in view)`, parts.images, "e"]]);
    const compactions = items.filter((item) => item.type === "compaction").length;
    const compact = el("button", { type: "button", class: "button button-small" }, "Compact now");
    const models = el("button", { type: "button", class: "link-button ui-note", title: "Settings › Models" },
      `${this.connection.name}${this.config.vision ? " · sees images" : ""}`);
    models.addEventListener("click", () => {
      this.contextPanel.hidePopover();
      this.#modelsDialog();
    });
    compact.disabled = Boolean(session.controller);
    compact.addEventListener("click", () => {
      this.contextPanel.hidePopover();
      void this.#compactNow(session);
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
      el("p", { class: "ui-note" }, `Compacts at ${COMPACT_AT * 100}%. `
        + (compactions ? `Compacted ${compactions === 1 ? "once" : `${compactions} times`}. ` : "") + "/compact [what to keep]"),
      el("div", { class: "ui-context-actions" }, models, compact));
  }

  /** What this browser keeps, and deleting all of it. */
  async #storageDialog() {
    let used = "";
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      used = `Storage used: ${size(usage)} of ${size(quota)}`;
    } catch { /* not known */ }
    const sessions = this.store.sessions.size;
    const back = /** @type {HTMLElement | null} */ (document.activeElement);
    const close = el("button", { type: "button", class: sessions ? "button button-quiet" : "button button-primary" }, "Close");
    const wipe = sessions ? el("button", { type: "button", class: "button button-danger" }, "Delete all sessions including files") : null;
    const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "dialog", "aria-labelledby": "ui-storage-title" },
      el("div", { class: "dialog-form" }, el("h2", { id: "ui-storage-title" }, "Storage"), el("p", {}, `Sessions: ${sessions}`),
        used ? el("p", {}, used) : null, el("p", {}, "Models and credentials are not deleted with the sessions."),
        el("div", { class: "form-actions" }, close, wipe))));
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => event.target === dialog && dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus();
      this.rail.menuClosed();
    });
    wipe?.addEventListener("click", () => askDialog(document.body, { title: sessions === 1 ? "Delete 1 session?" : `Delete all ${sessions} sessions?`,
      confirm: "Delete all sessions including files", danger: true, body: "Their files are deleted too. This cannot be undone.",
      onConfirm: async () => {
        for (const session of this.open.values()) session.controller?.abort();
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
      toast(`${file.name}: too large (${size(file.size)}, max ${size(MAX_ATTACH)})`, { error: true });
    }
    files = files.filter((one) => one.size <= MAX_ATTACH);
    if (!files.length) return;
    const session = await this.#started(files.length === 1 ? files[0].name : `${files.length} files`);
    const sessionId = /** @type {string} */ (session.id);
    if (!filesClosed() && !window.matchMedia(COVERS).matches) this.#openFiles(true);
    const drawChips = () => {
      if (this.session === session) this.composer.setChips(session.chips);
    };
    for (const file of files) {
      const chip = { key: newId(), name: file.name, size: file.size, state: /** @type {const} */ ("uploading"), path: "" };
      session.chips = [...session.chips, chip];
      drawChips();
      try {
        const path = this.store.freePath(file.name.replace(/[\\/]/g, "_"), sessionId);
        const bytes = await file.arrayBuffer();
        await this.store.put(path, bytes, file.type, sessionId);
        if (/\.xlsx$/i.test(path)) { // the model is told its sheets (read_xlsx reads the first unless told)
          const sheets = await sheetNames(bytes);
          if (sheets.length) await this.store.annotate(path, `sheets: ${sheets.map((name) => JSON.stringify(name)).join(", ")}`, sessionId);
        }
        if (!session.chips.some((one) => one.key === chip.key)) { // removed while it was read
          await this.store.remove(path, sessionId);
          continue;
        }
        session.chips = session.chips.map((one) => (one.key === chip.key ? { ...one, state: "ready", path } : one));
      } catch {
        session.chips = session.chips.map((one) => (one.key === chip.key ? { ...one, state: "failed" } : one));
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
    const all = this.store.list();
    const tmp = all.filter((file) => file.path.startsWith("tmp/"));
    const files = all.filter((file) => !file.path.startsWith("tmp/"));
    if (!tmp.length) this.filesView = "files";
    const inTmp = this.filesView === "tmp";
    /** @type {HTMLElement} */ (this.sideToggle.querySelector(".files-count")).textContent = files.length ? String(files.length) : "";
    /** @type {HTMLElement} */ (this.filesTab.querySelector(".ui-count")).textContent = files.length ? ` (${files.length})` : "";
    /** @type {HTMLElement} */ (this.tmpTab.querySelector(".ui-count")).textContent = ` (${tmp.length})`;
    this.tmpTab.hidden = !tmp.length;
    this.filesTab.setAttribute("aria-selected", String(!inTmp));
    this.tmpTab.setAttribute("aria-selected", String(inTmp));
    this.filesTab.tabIndex = inTmp ? -1 : 0; // Tab reaches the selected tab; the arrows move between them
    this.tmpTab.tabIndex = inTmp ? 0 : -1;
    // the session's notes (NOTES.md) first: the agent always reads it
    const ordered = inTmp ? tmp : [...files.filter((file) => file.path === NOTES), ...files.filter((file) => file.path !== NOTES)];
    this.fileRows.replaceChildren(...(ordered.length ? ordered.map((file) => {
      const notes = file.path === NOTES;
      const open = el("button", { type: "button", class: "link-button ui-file-name", title: notes
        ? "Session notes" : `Show ${file.path}` },
      inTmp ? file.path.slice(4) : file.path, notes ? el("span", { class: "ui-file-tag" }, "notes for this session") : null);
      open.addEventListener("click", () => {
        this.session.side = true;
        this.#openSide(true);
        void this.#show(this.session, file.path);
      });
      const download = el("button", { type: "button", class: "button button-small button-quiet", title: "Download",
        "aria-label": `Download ${file.path}` }, icon("download"));
      download.addEventListener("click", () => this.#download(file.path));
      const remove = el("button", { type: "button", class: "button button-small button-quiet", title: "Delete",
        "aria-label": `Delete ${file.path}` }, icon("close"));
      remove.addEventListener("click", () => this.session.panel.testing && this.session.panel.shown === file.path
        ? toast("The agent is testing this file.")
        : askDialog(document.body, { title: `Delete ${file.path}?`, confirm: "Delete",
        danger: true, onConfirm: () => this.#removeFile(this.session, file.path) }));
      const copy = inTmp ? el("button", { type: "button", class: "button button-small button-quiet ui-copy-to-files", title: "Copy to Files",
        "data-path": file.path }, "Copy to Files") : null;
      copy?.addEventListener("click", () => void this.#copyToFiles(this.session, file.path));
      return el("li", { class: `ui-file${inTmp ? " ui-file-tmp" : ""}${file.path === this.session.panel.shown ? " is-shown" : ""}` }, open,
        el("span", { class: "ui-file-size" }, size(file.size)), copy, download, remove);
    }) : [el("li", { class: "ui-note ui-files-empty" }, "No files yet")]));
  }

  /** A working file (tmp/x) copied to the session's files (x, or x (2) where x is taken). @param {Session} session @param {string} path */
  async #copyToFiles(session, path) {
    const file = session.id ? this.store.get(path, session.id) : null;
    if (!file || !session.id) return;
    const to = this.store.freePath(path.replace(/^(tmp\/)+/, ""), session.id);
    await this.store.put(to, file.bytes.slice(0), file.type, session.id);
    toast(`Copied to Files: ${to}`);
    // the list was drawn again: the focus goes back to the button that was used
    /** @type {HTMLElement | null} */ (this.fileRows.querySelector(`.ui-copy-to-files[data-path="${CSS.escape(path)}"]`))?.focus();
  }

  /** @param {string} path */
  #download(path) {
    const file = this.store.get(path);
    if (!file) return;
    save(path.split("/").pop() || "file", new Blob([file.bytes], { type: file.type || "application/octet-stream" }));
  }

  /**
   * A session as a file, saved on the person's computer. "session" (JSON): what the session keeps: its settings, its
   * model, its context (the next request as the API gets it: system prompt, tools, messages), every item (each step's
   * and tool call's times and tokens in stats), and its files' names and sizes.
   * "context" (text): what the model gets at its next step, as it is (contextText).
   * @param {{id: string, title: string}} meta @param {"session" | "context"} kind
   */
  async #export(meta, kind) {
    // as kept now (another tab may have taken a turn since), or as it is while a turn runs here
    await this.store.refresh(meta.id);
    const held = this.open.get(meta.id) ?? (this.session.id === meta.id ? this.session : null);
    const items = held?.controller ? held.progress ?? held.state.items : await this.store.transcript(meta.id);
    const c = this.#modelOfId(meta.id);
    const base = meta.title.replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 80) || "session";
    if (kind === "context") {
      const text = contextText(this.#request(meta.id, items), c.api === "responses", configOf(c).reasoning_field);
      return save(`${base}.context.txt`, new Blob([text], { type: "text/plain" }));
    }
    const request = this.#request(meta.id, items);
    const out = { exported_at: new Date().toISOString(), session: this.store.sessions.get(meta.id) ?? meta,
      model: { name: c.name, model: c.model, context: c.context, vision: c.vision, api: c.api ?? "chat", effort: effortOf(c)?.value ?? "" },
      context: c.api === "responses" ? toResponses(request) : request, // the next request as the model's API gets it
      items, files: (await this.store.keptFiles(meta.id)).map(({ bytes: _, ...file }) => file) };
    save(`${base}.session.json`, new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
  }

  /** The bar above the app: what the session shown shows, and its app's errors. */
  #drawAppBar() {
    const { panel } = this.session;
    const n = new Set(panel.errors).size;
    this.errorButton.hidden = !n;
    this.errorButton.textContent = `${n} ${n === 1 ? "error" : "errors"} · Fix`;
    this.shownName.textContent = panel.shown ?? "Nothing shown yet";
    this.downloadShown.hidden = !panel.shown;
    this.reload.hidden = !panel.frame;
    const pages = this.#level(this.session) < 3; // a session without apps shows pages: shown again, not run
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

  /** Expand: the app takes the whole window; the session and the session list step aside. @param {boolean} on */
  #expand(on) {
    // Back from the whole window on a narrow screen: back to the session (the panel would cover it).
    if (!on && this.shell.classList.contains("ui-expanded") && window.matchMedia(COVERS).matches) {
      this.session.side = false;
      this.#openSide(false);
    }
    this.shell.classList.toggle("ui-expanded", on);
    this.expand.textContent = on ? "Back to session" : "Expand";
    this.expand.setAttribute("aria-pressed", String(on));
  }

  /** A file's own text in the panel (the app stops meanwhile; Preview runs it again). @param {Session} session @param {string} path */
  #showCode(session, path) {
    const file = this.store.get(path, session.id);
    if (!file) return;
    this.#setShown(session, path, null);
    session.panel.code = true;
    session.panel.host.replaceChildren(el("pre", { class: "viewer-text ui-code" }, new TextDecoder().decode(file.bytes).slice(0, 500_000)));
    if (session === this.session) this.#drawAppBar();
  }

  /**
   * The person changes a text file of the session: its text in a field in the panel; Save keeps it (the agent reads the
   * file as it is then), Cancel shows the file again.
   * @param {Session} session @param {string} path
   */
  #editFile(session, path) {
    const file = this.store.get(path, session.id);
    if (!file) return;
    this.#setShown(session, path, null);
    session.panel.editor = true;
    const area = /** @type {HTMLTextAreaElement} */ (el("textarea", { class: "ui-editor-text", spellcheck: "false", "aria-label": `The text of ${path}` }));
    area.value = new TextDecoder().decode(file.bytes);
    const cancel = el("button", { type: "button", class: "button button-small button-quiet" }, "Cancel");
    const save = el("button", { type: "submit", class: "button button-small button-primary" }, "Save");
    const form = el("form", { class: "ui-editor" }, area, el("div", { class: "ui-editor-actions" },
      el("span", { class: "ui-note" }), cancel, save));
    const leave = () => {
      session.panel.editor = false;
      void this.#show(session, path);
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
      if (session.controller) return void toast("The agent is working.");
      try {
        await this.store.put(path, new TextEncoder().encode(area.value).buffer, file.type, /** @type {string} */ (session.id));
        toast(`${path} is saved.`);
        leave();
      } catch (error) {
        toast(`${path} could not be saved: ${error instanceof Error ? error.message : error}`, { error: true });
      }
    });
    session.panel.host.replaceChildren(form);
    if (session === this.session) this.#drawAppBar();
    area.focus();
  }

  /**
   * The file the panel shows, shown again once it changed (the agent edited it, or the person did elsewhere), so the
   * panel never shows an old version: not while a test runs in it or the person edits it there.
   */
  #refreshShown() {
    const session = this.session;
    const path = session.panel.shown;
    if (!session.id || !path || session.panel.testing || session.panel.editor || session.panel.code) return;
    const file = this.store.get(path, session.id);
    if (!file || file.modified === session.panel.shownAt) return;
    session.panel.shownAt = file.modified;
    void this.#show(session, path);
  }

  /** Delete a session's file; the panel lets go of it if it showed it. @param {Session} session @param {string} path */
  async #removeFile(session, path) {
    if (session.chips.some((chip) => chip.path === path)) {
      session.chips = session.chips.filter((chip) => chip.path !== path);
      if (session === this.session) this.composer.setChips(session.chips);
    }
    if (session.panel.shown === path) {
      this.#setShown(session, null, null);
      session.panel.host.replaceChildren(el("p", { class: "ui-hint" }, HINT));
    }
    await this.store.remove(path, session.id);
  }

  /** @param {Session} session @param {string | null} path @param {HTMLIFrameElement | null} frame */
  #setShown(session, path, frame) {
    // Something new to show opens the panel, unless the person closed it in this session.
    if (session === this.session && path && session.side === undefined && !window.matchMedia(COVERS).matches) this.#openSide(true);
    session.panel.code = false;
    session.panel.editor = false;
    const before = session.panel.frame;
    if (frame && before && before.isConnected) {
      // The app shown until now stays in view until the new one has drawn itself (then it goes, see #runApp).
      frame.classList.add("is-arriving");
      frame.addEventListener("ui-arrived", () => before.remove(), { once: true });
    } else {
      before?.remove();
    }
    session.panel.frame = frame;
    session.panel.shown = path;
    session.panel.shownAt = path ? this.store.get(path, session.id)?.modified ?? 0 : 0; // the version shown
    session.panel.errors = [];
    if (session === this.session) this.#drawAppBar();
  }

  /** Show a session's file: an HTML or SVG file runs; text is shown as text, Markdown as Markdown. @param {Session} session @param {string} path */
  async #show(session, path) {
    const file = this.store.get(path, session.id);
    if (!file) {
      toast(`${path} no longer exists.`);
      return;
    }
    if (session.panel.testing) {
      toast("The agent is testing the app.");
      return;
    }
    if (/\.(html?|svg)$/i.test(path)) {
      const html = new TextDecoder().decode(file.bytes);
      if (this.#level(session) < 3) { // a session without apps: the page, cleaned
        try {
          await this.#showPage(session, path, html);
        } catch (error) {
          toast(`${path} could not be shown: ${error instanceof Error ? error.message : error}`, { error: true });
        }
        return;
      }
      await this.#runApp(session, path, html, "", undefined);
      return;
    }
    this.#setShown(session, path, null);
    if (/\.pdf$/i.test(path) || file.type === "application/pdf") { // its pages as digpdf draws them, ten at a time
      const pages = el("div", { class: "ui-pdf" }, el("p", { class: "ui-hint ui-pdf-wait" }, "Drawing the pages…"));
      session.panel.host.replaceChildren(pages);
      const token = (this.shownToken = (this.shownToken ?? 0) + 1);
      const more = async (/** @type {number} */ from) => {
        for (let page = from; page < from + 10; page++) {
          const png = await this.sandbox.pdfImage(file.bytes, path, page, null).catch(() => null);
          if (this.shownToken !== token || session.panel.shown !== path) return; // something else is shown now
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
    const host = session.panel.host;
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
   * A site's page as it shows once its scripts have run (read_url, at Unlimited): run in a hidden app frame with the
   * page's own address as its base, so what it loads comes from its site through the relay, and read when its requests
   * have gone quiet (or RENDER_MS after it was written). Nothing of it reaches the person: its links, downloads and
   * windows go nowhere.
   * @param {Session} session @param {string} html @param {string} url @param {AbortSignal | undefined} signal
   * @returns {Promise<{html: string, requests: number, failed: number} | null>} null: it could not be read
   */
  #render(session, html, url, signal) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "ui-render", title: "", "aria-hidden": "true", tabindex: "-1" }));
    frame.setAttribute("sandbox", "allow-scripts");
    frame.inert = true;
    const stopAll = new AbortController();
    /** @type {Rendering} */
    const state = { session, pending: 0, requests: 0, failed: 0, last: Date.now(),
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
   * Run an HTML file in a fresh app frame in the session's panel, and test it: what it logged and threw, what it tried
   * to load, then the script (if any) and the page's visible text. A session not shown runs its app out of sight.
   * @param {Session} session @param {string} path @param {string} html @param {string} script
   * @param {AbortSignal | undefined} signal
   * @param {{shot?: boolean}} [options] shot: a screenshot at the end, for the model
   * @returns {Promise<object>}
   */
  #runApp(session, path, html, script, signal, options = {}) {
    const frame = /** @type {HTMLIFrameElement} */ (el("iframe", { class: "viewer-frame ui-frame", title: path }));
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    this.#setShown(session, path, frame);
    /** @type {{path: string, title: string, loaded: boolean, errors: string[], console: string[], blocked: string[],
     *          result?: string, script_error?: string, text?: string, stopped?: boolean, failed?: string,
     *          layout?: object, problems?: string[], asserts?: number, shot?: string, shot_error?: string, web: string[],
     *          opened?: string[]}} */
    const report = { path, title: "", loaded: false, errors: [], console: [], blocked: [], web: [] };
    session.panel.webLog = signal ? report.web : null; // what the app asks of the web, while the agent tests it
    session.panel.testing = Boolean(signal); // a call of the agent (the person's own Run has no signal)
    session.panel.tested = Boolean(signal); // the app shows what a test left: it starts afresh when the turn ends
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
        if (signal) session.panel.testing = false;
        session.panel.webLog = null;
        if (!report.web.length) delete /** @type {any} */ (report).web;
        frame.classList.remove("is-testing");
        if (session !== this.session && session.panel.frame === frame) {
          frame.remove();
          session.panel.frame = null;
          session.panel.resting = true;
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
        if (session.panel.frame === frame) session.panel.frame = null;
        if (session === this.session) this.#drawAppBar();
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
          void this.netText.then((net) => frame.contentWindow?.postMessage({ html, net, web: webFor(session.id),
            storage: session.id ? this.store.appStorage(session.id, path) : {} }, "*"));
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
            const own = url && this.#isOwn(url) ? this.#appFile(session, new URL(url)) : null;
            report.failed = own ? `The app went to ${own.path} (location.href, location.assign or a form)`
              + (own.file ? ": for the user, the panel shows that file then. The test ended there: test that page with "
                + "its own open_page." : ", which is not a session file. The test ended there.")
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
      if (frame.classList.contains("is-arriving")) session.panel.host.append(frame);
      else session.panel.host.replaceChildren(frame);
    });
  }
}
