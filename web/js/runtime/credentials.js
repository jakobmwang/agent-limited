// @ts-check
/**
 * Credentials for the agent's requests: an API key, a token, a password the person adds, each with a name and the
 * addresses it is for. The model never sees a value: it writes {{name}} where the value goes (a header, the address,
 * the body), and the page puts the value in after the request leaves the sandbox, only for a request to one of the
 * credential's addresses. In what comes back, the value is replaced by {{name}} again (a site that echoes it).
 *
 * The names and addresses are kept in this browser (localStorage); the values only in this page's memory
 * (runtime/secrets.js), typed into a password field the browser's password manager can fill.
 *
 * @typedef {{name: string, hosts: string[], note?: string}} Credential
 *   hosts: "api.example.org", or "*.example.com" for every address under example.com
 * @typedef {{name: string, value: string}} Used
 */
import { needSecret, secret, setSecret } from "./secrets.js";

const LIST = "credentials";
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const PLACE = /\{\{\s*([A-Za-z][A-Za-z0-9_.-]{0,39})\s*\}\}/g;
/** In an address also as new URL() and URLSearchParams write it: %7B%7Bname%7D%7D. */
const URL_PLACE = /(?:\{\{|%7B%7B)(?:\s|%20)*([A-Za-z][A-Za-z0-9_.-]{0,39})(?:\s|%20)*(?:\}\}|%7D%7D)/gi;
/** @type {Set<() => void>} */
const listeners = new Set();

/** @returns {Credential[]} */
export function credentials() {
  try {
    const list = JSON.parse(localStorage.getItem(LIST) || "[]");
    return Array.isArray(list) ? list.filter((c) => c && NAME.test(c.name) && Array.isArray(c.hosts)) : [];
  } catch {
    return [];
  }
}

/** Be told when the list changes. @param {() => void} listener */
export function onCredentials(listener) {
  listeners.add(listener);
}

/** @param {Credential[]} list */
function keep(list) {
  try {
    localStorage.setItem(LIST, JSON.stringify(list));
  } catch {
    throw new Error("Could not save: the browser refused storage.");
  }
  for (const listener of listeners) listener();
}

/** A name a credential can have, or the reason it cannot. @param {string} name */
export function nameProblem(name) {
  if (!name) return "Give it a name.";
  if (!NAME.test(name)) return "A name is a letter, then letters, digits, _ . or - (up to 40).";
  return "";
}

/** The addresses as typed ("api.example.org, *.example.com"), or the reason they cannot be. @param {string} text */
export function parseHosts(text) {
  const hosts = text.split(/[\s,]+/).map((one) => one.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
    .filter(Boolean);
  if (!hosts.length) return { hosts, problem: "Name the address it is for (api.example.com)." };
  const bad = hosts.find((host) => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(host));
  return { hosts, problem: bad ? `"${bad}" is not an address (as api.example.com or *.example.com).` : "" };
}

/**
 * Keep a credential (new, or changed: before is its name until now). value "" keeps the value this page has.
 * @param {Credential} credential @param {string} value @param {string} [before]
 */
export function saveCredential(credential, value, before = "") {
  if (value && value.length < MIN_VALUE) throw new Error(`A value has at least ${MIN_VALUE} characters.`);
  const list = credentials().filter((c) => c.name !== credential.name && c.name !== before);
  if (before && before !== credential.name) {
    if (!value) value = secret(`credential:${before}`);
    setSecret(`credential:${before}`, "");
  }
  if (value) setSecret(`credential:${credential.name}`, value);
  keep([...list, credential].sort((a, b) => a.name.localeCompare(b.name)));
}

/** @param {string} name */
export function removeCredential(name) {
  setSecret(`credential:${name}`, "");
  keep(credentials().filter((c) => c.name !== name));
}

/** Whether this page has the credential's value now. @param {string} name */
export function hasValue(name) {
  return Boolean(secret(`credential:${name}`));
}

/**
 * Whether an address is one of a credential's: its host name, and its port (443 unless the credential names one).
 * @param {Credential} credential @param {URL} url
 */
function covers(credential, url) {
  const host = url.hostname.toLowerCase();
  const port = url.port || "443";
  return credential.hosts.some((entry) => {
    const [name, wanted = "443"] = entry.split(":");
    if (port !== wanted) return false;
    return name.startsWith("*.") ? host === name.slice(2) || host.endsWith(name.slice(1)) : host === name;
  });
}

/** A value as it goes into an address: every character but A-Z a-z 0-9 - . _ ~ percent-encoded. @param {string} value */
function strict(value) {
  return Array.from(new TextEncoder().encode(value), (byte) => (/[A-Za-z0-9\-._~]/.test(String.fromCharCode(byte))
    ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
}

export const MIN_VALUE = 4; // shorter values cannot be told apart from ordinary text in what comes back

/** The value, asked for if this page does not have it. @param {Credential} credential */
async function valueOf(credential) {
  const value = await needSecret({ id: `credential:${credential.name}`, username: credential.name, label: "Value",
    title: `The agent needs the credential "${credential.name}"`,
    lead: `For a request to ${credential.hosts.join(", ")}. It is put into that request only: the agent never sees it. `
      + "This page keeps it until it is closed or reloaded; your browser's password manager can keep it." });
  if (value && value.length < MIN_VALUE) {
    setSecret(`credential:${credential.name}`, "");
    throw new Error(`The credential "${credential.name}" is shorter than ${MIN_VALUE} characters: too short to keep out of `
      + "what the agent sees. It was not sent.");
  }
  return value;
}

/** The part of an address before its path: scheme, user and host. @param {string} url */
function authorityOf(url) {
  const match = /^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
  return match ? match[1] : "";
}

/**
 * A request with the credentials it names put in ({{name}}): in the address's path and query, a header or the body,
 * and only for a request over https to one of the credential's addresses (checked before the person is asked for a
 * value). Throws, without the value in its words, when it names one where it cannot go.
 * @param {{url: string, method?: string, headers?: Record<string, string>, body?: ArrayBuffer | null}} request
 * @returns {Promise<{request: {url: string, method?: string, headers: Record<string, string>, body: ArrayBuffer | null}, used: Used[]}>}
 */
export async function withCredentials(request) {
  const headers = { ...(request.headers ?? {}) };
  const body = request.body ?? null;
  const list = credentials();
  if (!list.length) return { request: { ...request, headers, body }, used: [] };
  /** @type {Set<string>} */
  const named = new Set();
  const scan = (/** @type {string} */ text, pattern = PLACE) => {
    for (const match of text.matchAll(pattern)) named.add(match[1]);
  };
  scan(request.url, URL_PLACE);
  for (const value of Object.values(headers)) scan(String(value));
  let text = null;
  if (body && body.byteLength && body.byteLength < 16 * 1024 * 1024) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      if (/\{\{|%7B%7B/i.test(text)) scan(text, URL_PLACE); // as written, or encoded (URLSearchParams, a form)
      else text = null;
    } catch { /* not text: nothing to put in */ }
  }
  const wanted = list.filter((c) => named.has(c.name));
  if (!wanted.length) return { request: { ...request, headers, body }, used: [] };
  const names = wanted.map((c) => `{{${c.name}}}`).join(", ");
  // where it may go: not into the host name (which goes out in name lookups, and comes back in error messages)
  if (new RegExp(URL_PLACE.source, "i").test(authorityOf(request.url))) {
    throw new Error(`A credential (${names}) cannot go into an address's host name: only into its path, its query, a `
      + "header or the body. It was not sent.");
  }
  let address;
  try {
    address = new URL(request.url);
  } catch {
    throw new Error(`${JSON.stringify(request.url)} is not a whole web address (https://…).`);
  }
  if (address.protocol !== "https:") throw new Error(`A credential (${names}) is sent only over https. It was not sent.`);
  for (const credential of wanted) {
    if (!covers(credential, address)) {
      throw new Error(`The credential "${credential.name}" is only for ${credential.hosts.join(", ")}; this request goes `
        + `to ${address.host}. It was not sent.`);
    }
  }
  /** @type {Used[]} */
  const used = [];
  for (const credential of wanted) {
    const value = await valueOf(credential);
    if (!value) throw new Error(`The credential "${credential.name}" was not given: the user did not enter it.`);
    used.push({ name: credential.name, value });
  }
  const put = (/** @type {string} */ textIn, /** @type {(value: string, encoded: boolean) => string} */ how, pattern = PLACE) =>
    textIn.replace(pattern, (whole, name) => {
      const one = used.find((u) => u.name === name);
      return one ? how(one.value, /^%/.test(whole)) : whole;
    });
  const url = put(request.url, (value) => strict(value), URL_PLACE);
  for (const [key, value] of Object.entries(headers)) headers[key] = put(String(value), (v) => v);
  const sent = text === null ? body
    : /** @type {ArrayBuffer} */ (new TextEncoder().encode(put(text, (v, encoded) => (encoded ? strict(v) : v), URL_PLACE)).buffer);
  return { request: { ...request, url, headers, body: sent }, used };
}

/**
 * The forms a value comes back in when a site echoes it: as it is, percent-encoded (either case of hex, + for a
 * space), JSON- and HTML-escaped. Each with the {{name}} it becomes; the longest first, so one value that holds
 * another is replaced whole.
 * @param {Used[]} used @returns {{form: string, name: string}[]}
 */
function formsOf(used) {
  const forms = [];
  for (const u of used) {
    const html = u.value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const all = [u.value, strict(u.value), strict(u.value).replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()),
      encodeURIComponent(u.value), strict(u.value).replace(/%20/g, "+"), JSON.stringify(u.value).slice(1, -1),
      JSON.stringify(u.value).slice(1, -1).replace(/\//g, "\\/"), html, html.replace(/'/g, "&#39;"), html.replace(/'/g, "&#x27;")];
    for (const form of new Set(all)) if (form.length >= MIN_VALUE) forms.push({ form, name: `{{${u.name}}}` });
  }
  return forms.sort((a, b) => b.form.length - a.form.length);
}

/** Text with every form of the values replaced (in any case: header values and types come back lower-cased). */
function cleaned(/** @type {string} */ text, /** @type {{form: string, name: string}[]} */ forms) {
  let out = String(text);
  for (const { form, name } of forms) out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), name);
  return out;
}

/** The first place needle is in hay, from from on (-1: nowhere). @param {Uint8Array} hay @param {Uint8Array} needle @param {number} from */
function find(hay, needle, from) {
  for (let at = hay.indexOf(needle[0], from); at !== -1 && at <= hay.length - needle.length; at = hay.indexOf(needle[0], at + 1)) {
    let k = 1;
    while (k < needle.length && hay[at + k] === needle[k]) k++;
    if (k === needle.length) return at;
  }
  return -1;
}

/**
 * What came back, with each value used replaced by its {{name}} (in the bytes, the headers and the address), so the
 * model never sees it even when a site echoes it.
 * @template {{url: string, headers?: Record<string, string>, bytes?: ArrayBuffer}} T @param {T} answer @param {Used[]} used
 * @returns {T}
 */
export function scrub(answer, used) {
  if (!used.length) return answer;
  const forms = formsOf(used);
  /** @type {any} */
  const out = { ...answer };
  for (const [key, value] of Object.entries(answer)) if (typeof value === "string") out[key] = cleaned(value, forms); // url, statusText, type
  if (answer.headers) out.headers = Object.fromEntries(Object.entries(answer.headers).map(([k, v]) => [k, cleaned(String(v), forms)]));
  if (answer.bytes) {
    let bytes = new Uint8Array(answer.bytes);
    const utf16 = (/** @type {string} */ text, /** @type {boolean} */ little) => {
      const view = new Uint8Array(text.length * 2);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        view[i * 2 + (little ? 0 : 1)] = code & 0xff;
        view[i * 2 + (little ? 1 : 0)] = code >> 8;
      }
      return view;
    };
    const encoder = new TextEncoder();
    const pairs = forms.flatMap(({ form, name }) => [[encoder.encode(form), encoder.encode(name)],
      [utf16(form, true), utf16(name, true)], [utf16(form, false), utf16(name, false)]]);
    for (const [needle, put] of pairs) {
      if (find(bytes, needle, 0) === -1) continue;
      /** @type {Uint8Array[]} */
      const parts = [];
      let start = 0;
      for (let at = find(bytes, needle, 0); at !== -1; at = find(bytes, needle, start)) {
        parts.push(bytes.subarray(start, at), put);
        start = at + needle.length;
      }
      parts.push(bytes.subarray(start));
      const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
      let offset = 0;
      for (const part of parts) {
        joined.set(part, offset);
        offset += part.length;
      }
      bytes = joined;
    }
    out.bytes = bytes.buffer.byteLength === bytes.length ? bytes.buffer : bytes.slice().buffer;
  }
  return out;
}

/** An error's words with the values used replaced by their names. @param {string} message @param {Used[]} used */
export function scrubText(message, used) {
  return used.length ? cleaned(message, formsOf(used)) : message;
}
