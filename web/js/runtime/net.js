// @ts-check
/**
 * The web, for what runs in the sandboxes: the code frame's fetch() and an app's loads and requests. Nothing there
 * can reach the network itself (each frame's policy forbids it), so every request it makes is caught there and
 * handed to this page, which passes it to the server's web relay when the session's level lets its agent reach the web
 * (setLevel), and refuses it when not. The relay reaches public addresses only. Credentials the request names ({{name}}) are put in
 * here, on the way out, and taken out of what comes back (runtime/credentials.js).
 *
 * @typedef {{url: string, method?: string, headers?: Record<string, string>, body?: ArrayBuffer | null}} NetRequest
 * @typedef {{status: number, statusText: string, url: string, type: string, headers: Record<string, string>,
 *            bytes: ArrayBuffer}} NetAnswer
 */

import { credentials, scrub, scrubText, withCredentials } from "./credentials.js";
import { onRules, rulesOf, siteAllowed, siteOf } from "./rules.js";

/** A session's level (rules.js). @param {string | null | undefined} session */
export function levelOf(session) {
  return rulesOf(session).level;
}

/** Whether a session's agent may reach the web at all. @param {string | null | undefined} session */
export function webFor(session) {
  return levelOf(session) >= 2;
}

/**
 * The sites a session's agent may reach at Limited: the session's own (rules.js), and those the person made a credential
 * for (they named them there).
 * @param {string} session
 */
export function sitesFor(session) {
  return [...new Set([...rulesOf(session).sites, ...credentialSites()])];
}

/** The sites the person's credentials are for: allowed at Limited in every session. */
export function credentialSites() {
  return [...new Set(credentials().flatMap((c) => c.hosts.map((host) => siteOf(host.replace(/^\*\./, "").replace(/:\d+$/, "")))))];
}

/** Who is told of each site a session was refused at Limited (the page asks the person to allow it). */
const refusedListeners = new Set();

/** Be told of each site a session's agent was refused at Limited. @param {(session: string, host: string) => void} listener */
export function onRefused(listener) {
  refusedListeners.add(listener);
}

/**
 * Why a request may not go (null: it may): the session's level, and at Limited its sites. Every way out to the web
 * asks this (relayed below, and read_url and open_page in tools.js). @param {string} session @param {URL} address
 */
export function refusal(session, address) {
  const level = levelOf(session);
  if (level < 2) return OFF;
  if (level === 2 && !siteAllowed(address.hostname, sitesFor(session))) {
    for (const listener of refusedListeners) listener(session, address.hostname.toLowerCase());
    const sites = sitesFor(session);
    return `${address.hostname} is not an allowed site (Limited; allowed: ${sites.length ? sites.join(", ") : "none"}). `
      + "The user is asked to allow it above the message box; if you need it, say so and stop.";
  }
  return null;
}

const OFF = "Isolated: no web in this session. The user can change the level beside the model menu.";
/** The requests at the relay now, by session: closing a session's web stops its own. @type {Set<{session: string, stop: AbortController}>} */
const underway = new Set();

// A session's web closed: what it has waiting in line or at the relay stops, at once.
onRules((session, now) => {
  if (now.level >= 2) return;
  for (const one of underway) if (one.session === session) one.stop.abort(new Error(OFF));
  for (const waiting of turns.filter((one) => one.session === session)) {
    turns.splice(turns.indexOf(waiting), 1);
    waiting.go(false);
  }
});

// The relay takes a few requests at once (server/relays/web.mjs MAX_AT_ONCE, for everyone): this page sends at
// most AT_ONCE, the rest wait their turn here, and one the relay turns away as busy is sent again a moment later.
const AT_ONCE = 6;
let open = 0;
/** @type {{session: string, go: (allowed: boolean) => void}[]} */
const turns = [];
/** A place among the requests at the relay (false: the session's web was closed while it waited). @param {string} session */
const turn = (session) => (open < AT_ONCE ? (open++, Promise.resolve(true))
  : new Promise((resolve) => turns.push({ session, go: (allowed) => { if (allowed) open++; resolve(allowed); } })));
const done = () => {
  open--;
  turns.shift()?.go(true);
};

/**
 * A request's headers with what the person's browser would send of its own where the request names none: its
 * User-Agent, its languages, and for a page (read_url, open_page) a browser's Accept. The relay makes the request for this
 * browser, so the site is told which browser it is (server/relays/web.mjs names only itself when no User-Agent comes).
 * @param {Record<string, string> | undefined} headers @param {boolean} [page]
 */
export function browserHeaders(headers, page = false) {
  const own = { ...(headers ?? {}) };
  const has = (/** @type {string} */ name) => Object.keys(own).some((key) => key.toLowerCase() === name);
  if (!has("user-agent") && globalThis.navigator?.userAgent) own["user-agent"] = navigator.userAgent;
  if (!has("accept-language") && globalThis.navigator?.languages?.length) {
    own["accept-language"] = navigator.languages.slice(0, 4).map((lang, i) => (i ? `${lang};q=${(1 - i / 10).toFixed(1)}` : lang)).join(",");
  }
  if (page && !has("accept")) own.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
  return own;
}

/** @param {ArrayBuffer} bytes */
function base64(bytes) {
  let text = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * One request through the relay, as a browser would make it (redirects followed). Throws when the session has no web, the
 * address is not public, or the relay cannot reach the site.
 * @param {NetRequest} asked @param {AbortSignal | undefined} signal @param {string} session whose agent asks (its level decides)
 * @returns {Promise<NetAnswer>}
 */
export async function relayed(asked, signal, session) {
  // The session's level is looked at again after every wait (a credential asked for, the line, a retry): a request that
  // waited while the person closed the session's web does not go.
  const offNow = (/** @type {string} */ url = asked.url) => {
    let address;
    try {
      address = new URL(url);
    } catch {
      return;
    }
    const why = refusal(session, address);
    if (why) throw new Error(why);
  };
  offNow();
  try {
    const protocol = new URL(asked.url).protocol;
    if (protocol !== "http:" && protocol !== "https:") throw new Error(`${protocol} addresses cannot be fetched.`);
  } catch (error) {
    if (error instanceof TypeError) throw new Error(`${JSON.stringify(asked.url)} is not a whole web address (https://…).`);
    throw error;
  }
  const { request, used } = await withCredentials(asked);
  offNow();
  let address = new URL(request.url);
  let { method = "GET", headers, body } = request;
  headers = browserHeaders(headers);
  // At Limited the page follows redirects itself, each step to one of the session's sites (the relay would not ask)
  const limited = levelOf(session) === 2;
  const sending = () => JSON.stringify({ url: address.href, method, headers, follow: !limited, secret: used.length > 0,
    ...(body?.byteLength ? { body: base64(body) } : {}) });
  if (!(await turn(session))) throw new Error(OFF);
  const stop = new AbortController();
  const entry = { session, stop };
  underway.add(entry);
  const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  /** @type {Response} */
  let response;
  let bytes;
  try {
    for (let hops = 0; ; hops++) {
      offNow(address.href);
      for (let attempt = 0; ; attempt++) {
        response = await fetch(new URL("../../api/fetch", import.meta.url), {
          method: "POST", headers: { "content-type": "application/json" }, signal: both, body: sending() });
        if (response.status !== 429 || attempt >= 4) break;
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        offNow(address.href);
      }
      const location = response.headers.get("x-redirect-location");
      // a redirect to another site: followed here, as a browser would, once that site is allowed too (a request with a
      // credential is not followed to another site at all)
      if (!limited || !location || used.length || hops >= 5) break;
      const next = new URL(location, address);
      const status = Number(response.headers.get("x-upstream-status"));
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = null;
      }
      if (next.origin !== address.origin) headers = Object.fromEntries(Object.entries(headers ?? {})
        .filter(([key]) => /^(accept|accept-language|content-language|content-type|user-agent)$/i.test(key)));
      await response.arrayBuffer().catch(() => {});
      address = next;
    }
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (stop.signal.aborted) throw new Error(OFF);
    throw error;
  } finally {
    underway.delete(entry);
    done();
  }
  if (!response.ok) {
    let said = null;
    try {
      said = JSON.parse(new TextDecoder().decode(bytes));
    } catch { /* not JSON */ }
    throw new Error(scrubText(said?.error || `${response.status} ${response.statusText}`.trim(), used));
  }
  /** @type {Record<string, string>} */
  let kept = {};
  try {
    kept = JSON.parse(response.headers.get("x-upstream-headers") || "{}");
  } catch { /* none */ }
  const type = response.headers.get("x-upstream-type") || "";
  if (type && !kept["content-type"]) kept["content-type"] = type;
  kept["content-length"] = String(bytes.byteLength);
  return scrub({ status: Number(response.headers.get("x-upstream-status")) || 502,
    statusText: response.headers.get("x-upstream-status-text") || "",
    url: response.headers.get("x-final-url") || address.href, type, headers: kept, bytes }, used);
}
