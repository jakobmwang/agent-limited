// @ts-check
/**
 * The models the person connected: each the address of an OpenAI-compatible API, the model there, and what the
 * model can do, kept in this browser (localStorage) and nowhere else. The API's key is not kept there: it is typed
 * into a password field (the browser's password manager can keep it and fill it in), held in this page's memory
 * (runtime/secrets.js), and asked for again after a reload when a call needs it. The server knows none of it: its
 * model relay passes each call to the address the page names (runtime/model.js).
 *
 * What a model is comes from the person (the form in ui/connect.js), nothing is tested or guessed: the model's name
 * from the API's list (/models) or typed; its context window from that list where the API gives it, else as typed
 * (DEFAULT_CONTEXT unless changed); whether it sees images; which API takes its requests (Chat Completions, or
 * Responses: api "responses"); and how its thinking is set: the request field named, and the levels given for it.
 * What the API refuses is shown in its own words; nothing is changed because of it.
 *
 * @typedef {{id: string, name: string, url: string, model: string, keyed?: boolean, key?: string, vision: boolean,
 *            context: number, contextSet?: boolean, reasoningField: string | null, extra: object, preset?: string,
 *            effortSpec?: EffortSpec | null, effortChoice?: string, api?: "responses"}} Connection
 *   contextSet: the context window is the person's (typed) or models.json's, not the API's list's or DEFAULT_CONTEXT
 *   (false: a shared model's, still to be looked up in the API's list);
 *   keyed: its API wants a key (asked for when this page does not have it); key: only on the way in (saveConnection),
 *   never kept; preset: a model the installation shares with everyone (its address and key are the server's);
 *   effortSpec: how its thinking is set (null: it is not, and there is no effort menu); effortChoice: the level chosen
 *   in the menu ("": Default, nothing sent); api: "responses" when its requests go to the API's Responses API
 *   (core/responses.js), else Chat Completions
 * @typedef {{field: string, values: string[], default?: string}} EffortSpec
 *   field: the request's field, a dotted name for one inside another ("reasoning.effort" sends {reasoning: {effort}});
 *   values: the levels, least thinking first (the first is used for titles and summaries); default: the
 *   level it starts at (without it, the menu starts at Default: nothing sent)
 * @typedef {{field: string, values: string[], choices: string[], value: string}} Effort
 *   what the menu offers (choices: Default "" first, unless the spec has a default) and what is chosen
 * @typedef {{id: string, name: string, url: string, model: string, context?: number, vision?: boolean, note?: string,
 *            effort?: EffortSpec, api?: "responses", default: boolean, shared: boolean}} Preset
 *   a model the installation offers (server/presets.mjs)
 */

import { apiError } from "../core/openai.js";
import { needSecret, secret, setSecret } from "./secrets.js";

const LIST = "models";
const ACTIVE = "model";

/** @returns {Connection[]} */
export function connections() {
  try {
    const list = JSON.parse(localStorage.getItem(LIST) || "[]");
    if (!Array.isArray(list)) return [];
    const kept = list.filter((c) => c && typeof c.url === "string" && typeof c.model === "string");
    // What an earlier version's tests found (and the effort they chose): gone; the menu starts at its default.
    const OLD = ["effort", "thinks", "effortTest", "found", "tools"];
    if (kept.some((c) => OLD.some((k) => k in c))) {
      for (const c of kept) for (const k of OLD) delete c[k];
      localStorage.setItem(LIST, JSON.stringify(kept));
    }
    // A key an earlier version kept here: moved to this page's memory, and out of localStorage.
    if (kept.some((c) => typeof c.key === "string")) {
      for (const c of kept) {
        if (typeof c.key !== "string") continue;
        if (c.key) setSecret(`model:${c.id}`, c.key);
        c.keyed = Boolean(c.key) || Boolean(c.keyed);
        delete c.key;
      }
      localStorage.setItem(LIST, JSON.stringify(kept));
    }
    return kept;
  } catch {
    return [];
  }
}

/** The connection's key, if this page has it now (""). @param {Connection} c */
export function keyOf(c) {
  return c.preset ? "" : secret(`model:${c.id}`);
}

/**
 * The connection's key, asked for if this page does not have it ("" if it needs none, or the person would not give
 * it). A key the API refused is forgotten (forgetKey), so it is asked for again.
 * @param {Connection} c
 */
export function modelKey(c) {
  if (c.preset || !c.keyed) return Promise.resolve("");
  let host = c.url;
  try {
    host = new URL(c.url).host;
  } catch { /* as it is */ }
  return needSecret({ id: `model:${c.id}`, username: c.url, label: "API key", title: `The key for ${c.name}`,
    lead: `The API at ${host} wants its key. This page keeps it until it is closed or reloaded (it is not stored in `
      + "the browser's storage); your browser's password manager can keep it and fill it in." });
}

/** @param {Connection} c */
export function forgetKey(c) {
  setSecret(`model:${c.id}`, "");
}

/** The connection in use, or null. */
export function activeConnection() {
  const all = connections();
  let id = "";
  try {
    id = localStorage.getItem(ACTIVE) || "";
  } catch { /* none */ }
  return all.find((c) => c.id === id) ?? all[0] ?? null;
}

/**
 * Keep a connection (new or changed) and use it. Its key (if it comes with one) goes to this page's memory only.
 * @param {Connection} connection
 */
export function saveConnection(connection) {
  const { key, ...kept } = connection;
  if (key) setSecret(`model:${connection.id}`, key);
  kept.keyed = Boolean(key) || Boolean(connection.keyed);
  const all = connections().filter((c) => c.id !== connection.id);
  all.push(kept);
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
    localStorage.setItem(ACTIVE, connection.id);
  } catch {
    throw new Error("Could not save: the browser refused storage.");
  }
}

/** @param {string} id */
export function useConnection(id) {
  try {
    localStorage.setItem(ACTIVE, id);
  } catch { /* for this page only */ }
}

/** @param {string} id */
export function removeConnection(id) {
  setSecret(`model:${id}`, "");
  try {
    localStorage.setItem(LIST, JSON.stringify(connections().filter((c) => c.id !== id)));
    if (localStorage.getItem(ACTIVE) === id) localStorage.removeItem(ACTIVE);
  } catch { /* nothing kept */ }
}

/**
 * Offer a secret to the browser's password manager, where the browser has the API for it (the form it was typed in
 * is offered by the browser itself, too). @param {string} id what it is filed under @param {string} password
 * @param {string} name
 */
export async function offerToPasswordManager(id, password, name) {
  try {
    const Credential = /** @type {any} */ (globalThis).PasswordCredential;
    if (!Credential || !globalThis.isSecureContext || !password) return;
    await navigator.credentials.store(new Credential({ id, password, name }));
  } catch { /* the browser said no: the form's own fields are still there for it */ }
}

/**
 * Ask the model relay for an API's models. @param {string} url @param {string} key
 * @param {string} [preset] a shared model, named by its id (url and key are then the server's)
 */
async function call(url, key, preset = "") {
  const response = await fetch(new URL("../../api/model/models", import.meta.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(preset ? { "x-model-preset": preset }
      : { "x-model-url": url, ...(key ? { authorization: `Bearer ${key}` } : {}) }) },
    body: "{}",
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* not JSON (an HTML error page, say) */ }
  // relay: the error is the relay's (x-relay-error), not the API's
  return { status: response.status, statusText: response.statusText, json, text, relay: Boolean(response.headers.get("x-relay-error")) };
}

/**
 * The models an API lists (GET <address>/models), each with its context window where the list gives it; or, when
 * there is no list, the answer that came instead, as it came (core/openai.js apiError); reached false: no answer came.
 * @param {string} url @param {string} key @param {string} [preset]
 * @returns {Promise<{models: {id: string, context: number | null}[]} | {problem: {message: string, answer: string, reached?: false}}>}
 */
export async function listModels(url, key, preset = "") {
  let got;
  try {
    got = await call(url, key, preset);
  } catch (error) {
    return { problem: { message: `Could not reach the server (${error instanceof Error ? error.message : error}).`, answer: "", reached: false } };
  }
  const { status, statusText, json, text, relay } = got;
  const data = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : null;
  if (status >= 400 || !data) {
    const { message, answer } = apiError({ status, statusText, body: text, fromApi: !relay });
    return { problem: { message: status < 400 ? `${message.replace(/[.:]?$/, "")} (not a list of models).` : message, answer } };
  }
  return { models: data.map((/** @type {any} */ m) => ({
    id: String(m.id ?? m.name ?? m.model ?? ""),
    context: Number(m.max_model_len ?? m.context_length ?? m.context_window ?? m.max_context_length ?? m.context_size) || null,
  })).filter((/** @type {{id: string}} */ m) => m.id) };
}

/** What the menu calls a level ("": Default, nothing sent). @param {string} value */
export function effortName(value) {
  return value || "Default";
}

/**
 * What goes into a request to set the thinking to a level: the field named, with the level as its value (true, false
 * and numbers as such, anything else as text); nothing for Default.
 * @param {{field: string, value: string} | null | undefined} effort
 */
export function effortBody(effort) {
  if (!effort?.field || !effort.value) return {};
  const raw = effort.value;
  const value = raw === "true" ? true : raw === "false" ? false : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  /** @type {Record<string, any>} */
  const body = {};
  const names = effort.field.split(".");
  let at = body;
  for (const name of names.slice(0, -1)) at = at[name] = {};
  at[names[names.length - 1]] = value;
  return body;
}

/** What a connection's effort menu offers, and what is chosen; null if its thinking is not set. @param {Connection} c @returns {Effort | null} */
export function effortOf(c) {
  const spec = c.effortSpec;
  if (!spec?.field || !spec.values?.length) return null;
  const start = spec.default && spec.values.includes(spec.default) ? spec.default : "";
  const choices = start ? spec.values : ["", ...spec.values];
  const chosen = c.effortChoice;
  return { field: spec.field, values: spec.values, choices, value: typeof chosen === "string" && choices.includes(chosen) ? chosen : start };
}

/** Keep the effort chosen for a connection (the menu beside the model). @param {string} id @param {string} value */
export function chooseEffort(id, value) {
  const all = connections();
  const one = all.find((c) => c.id === id);
  if (!one) return;
  one.effortChoice = value;
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
  } catch { /* for this page only */ }
}

/**
 * Change what is kept of a connection, and nothing else (the one in use stays in use).
 * @param {string} id @param {Partial<Connection>} changes
 */
export function updateConnection(id, changes) {
  const all = connections();
  const one = all.find((c) => c.id === id);
  if (!one) return;
  Object.assign(one, changes);
  try {
    localStorage.setItem(LIST, JSON.stringify(all));
  } catch { /* for this page only */ }
}

/**
 * The installation's models as models.json says them now (it may have changed since one was connected): its name,
 * model, context window and vision where models.json gives them, its effort and its API. Another model with no context
 * window in models.json takes the API's list's, else DEFAULT_CONTEXT (as connectShared).
 * @param {Preset[]} list @returns {Promise<Connection[]>} the connections changed
 */
export async function refreshShared(list) {
  const changed = [];
  const lookups = [];
  for (const c of connections()) {
    if (!c.preset) continue;
    const one = list.find((p) => p.id === c.preset);
    const model = one?.model || c.model;
    // another model is used at once; its context window when the API's list has answered (again after a reload)
    if (one && !one.context && (model !== c.model || c.contextSet === false)) {
      lookups.push(listModels(one.url, "", one.id).then((listed) => {
        if ("problem" in listed && listed.problem.reached === false) return; // no answer (a reload): at the next load
        const saved = connections().find((x) => x.id === c.id);
        if (saved?.model !== model || saved.contextSet !== false) return; // changed or settled meanwhile (another tab)
        const context = ("models" in listed ? listed.models.find((m) => m.id === model)?.context : null) ?? DEFAULT_CONTEXT;
        updateConnection(c.id, { context, contextSet: undefined });
        changed.push({ ...saved, context });
      }));
    }
    const now = { effortSpec: one?.effort ?? null, api: one?.api,
      ...(one ? { name: one.name, vision: one.vision ?? true, model } : {}),
      ...(one?.context ? { context: one.context, contextSet: true } : model !== c.model ? { contextSet: false } : {}) };
    const before = Object.fromEntries(Object.keys(now).map((k) => [k, k === "effortSpec" ? c.effortSpec ?? null : c[k]]));
    if (JSON.stringify(now) === JSON.stringify(before)) continue;
    updateConnection(c.id, now);
    changed.push({ ...c, ...now });
  }
  await Promise.all(lookups);
  return changed;
}

/** The context window of a model whose API's list does not give it, unless the person types another. */
export const DEFAULT_CONTEXT = 128_000;

/** How full the context window may be before the session is compacted by itself (the window is not sent to the model). */
export const COMPACT_AT = 0.75;

/** An id (crypto.randomUUID needs https). */
export function newConnectionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The models this installation offers (none if it offers none, or cannot be reached). @returns {Promise<Preset[]>} */
export async function offered() {
  try {
    const response = await fetch(new URL("../../api/presets", import.meta.url));
    const list = response.ok ? await response.json() : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * Connect a model the installation shares with everyone: as models.json says it, its context window from the API's
 * list where models.json does not say it (else DEFAULT_CONTEXT); kept (with no key: the server has it) and used.
 * @param {Preset} preset @returns {Promise<Connection>}
 */
export async function connectShared(preset) {
  const listed = await listModels(preset.url, "", preset.id);
  // the model models.json names, as it names it (its API need not list its models); else the first the API lists
  if ("problem" in listed && !preset.model) throw new Error(listed.problem.message);
  const models = "models" in listed ? listed.models : [];
  const chosen = models.find((m) => m.id === preset.model) ?? (preset.model ? { id: preset.model, context: null } : models[0]);
  if (!chosen) throw new Error(`${preset.name} lists no models.`);
  /** @type {Connection} */
  const connection = { id: `shared:${preset.id}`, name: preset.name, url: preset.url, model: chosen.id, keyed: false,
    preset: preset.id, vision: preset.vision ?? true, context: preset.context ?? chosen.context ?? DEFAULT_CONTEXT,
    reasoningField: null, extra: {}, effortSpec: preset.effort ?? null, ...(preset.api ? { api: preset.api } : {}) };
  saveConnection(connection);
  return connection;
}
