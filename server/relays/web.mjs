// The http(s) relay: the agent's way to the web, and its code's and its apps' (the page hands their requests on, while
// the person has the network on). The page posts {url, method, headers, body}; the relay makes that one request
// and hands the bytes back as they are, with the site's status, type, headers and final address in headers. What
// the bytes are is the page's business.
//
// It reaches only public addresses: the name is looked up once per
// request and every address it gives is checked before the connection is made to one of them, so a name can never
// point the relay inside, and so is every address a redirect leads to. No cookies; redirects to another site are
// followed only when the page asks (follow: a page's or an app's own request, as a browser would), else handed
// back for the agent to ask for. Limited in time and size.

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

const MAX_BYTES = 15 * 1024 * 1024;
const DEADLINE_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_AT_ONCE = 8;
const MAX_URL = 16_384; // characters: sites build long addresses (a list of ids in the query); servers take 8-16 KiB
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Everything that is not out on the internet. IPv6 outside 2000::/3 is refused before this list is looked at.
const BLOCKED = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) BLOCKED.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
]) BLOCKED.addSubnet(address, prefix, "ipv6");
const GLOBAL_V6 = new net.BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

class FetchError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Whether the relay may connect to this address. */
export function reachable(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) address = mapped[1];
  const family = net.isIP(address);
  if (!family) return false;
  const type = family === 6 ? "ipv6" : "ipv4";
  if (type === "ipv6" && !GLOBAL_V6.check(address, "ipv6")) return false;
  return !BLOCKED.check(address, type);
}

/** The address as the relay fetches it, or a FetchError saying what is wrong with it. */
function parse(text) {
  if (typeof text !== "string" || !text || text.length > MAX_URL) throw new FetchError(400, "The address is empty or too long.");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new FetchError(400, "That is not a web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchError(400, "Only http and https addresses can be fetched.");
  if (url.username || url.password) throw new FetchError(400, "The address must not hold a user name or password.");
  // Node connects to an IP address in the URL without a lookup, so such an address is checked here.
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bare) && !reachable(bare)) {
    throw new FetchError(403, `${bare} is not a public address: not fetched.`);
  }
  url.hash = "";
  return url;
}

/** dns.lookup for http.request: every address the name gives must be one the relay may reach. */
function checkedLookup(hostname, options, callback) {
  const bare = hostname.replace(/^\[|\]$/g, "");
  const answer = (error, list) => {
    if (error) return callback(error);
    if (!list.length) return callback(new FetchError(502, `There is no site called ${bare}.`));
    const refused = list.find((entry) => !reachable(entry.address));
    if (refused) return callback(new FetchError(403, `${bare} resolves to a non-public address: not fetched.`));
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  };
  if (net.isIP(bare)) return answer(null, [{ address: bare, family: net.isIP(bare) }]);
  dns.lookup(bare, { all: true, family: options.family || 0 }, answer);
}

/** Headers a page may not set on a relayed request: the relay's own, and what would carry someone's identity. */
const DROPPED = new Set(["host", "connection", "content-length", "transfer-encoding", "cookie", "cookie2", "origin",
  "referer", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "upgrade", "accept-encoding"]);

/**
 * One request, buffered to MAX_BYTES (decompressed if the site compresses anyway).
 * @param {URL} url @param {AbortSignal} signal
 * @param {{method?: string, headers?: Record<string, string>, body?: Buffer | null}} [init]
 */
function get(url, signal, { method = "GET", headers = {}, body = null, cookie = "" } = {}) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const own = {};
    for (const [name, value] of Object.entries(headers)) {
      const key = String(name).toLowerCase();
      if (DROPPED.has(key) || !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
      const text = String(value).replace(/[\r\n]/g, " ");
      // refused, not cut: a cut value could hold part of a credential, which then comes back unrecognised
      if (text.length > 8000) return reject(new FetchError(400, `The header ${key} is longer than 8000 characters.`));
      own[key] = text;
    }
    const request = client.request(url, {
      method, lookup: checkedLookup, signal, agent: false, maxHeaderSize: 256 * 1024, // some sites send big headers
      headers: { accept: "text/html, text/plain, application/pdf, */*;q=0.5", ...own, // the page's own User-Agent, if it sends one
        "accept-encoding": "gzip, deflate, br", connection: "close", ...(body ? { "content-length": body.length } : {}),
        ...(cookie ? { cookie } : {}) },
    }, (response) => {
      const status = response.statusCode || 0;
      const type = String(response.headers["content-type"] || "");
      if (REDIRECTS.has(status) && response.headers.location) {
        response.resume();
        return resolve({ status, type, location: String(response.headers.location), body: Buffer.alloc(0),
          setCookies: response.headers["set-cookie"] ?? [] });
      }
      const length = Number(response.headers["content-length"]);
      if (Number.isFinite(length) && length > MAX_BYTES && !response.headers["content-encoding"]) {
        response.destroy();
        return reject(new FetchError(502, `${url.hostname} sends more than ${MAX_BYTES / 1024 / 1024} MiB.`));
      }
      // a HEAD request, and 204 and 304, have no body to unpack (a site may name an encoding all the same)
      const bodyless = method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
      const encoding = bodyless ? "" : String(response.headers["content-encoding"] || "").trim().toLowerCase();
      const unpack = encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip()
        : encoding === "deflate" ? zlib.createInflate() : encoding === "br" ? zlib.createBrotliDecompress() : null;
      const stream = unpack ? response.pipe(unpack) : response;
      const chunks = [];
      let size = 0;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          response.destroy();
          unpack?.destroy();
          reject(new FetchError(502, `${url.hostname} sends more than ${MAX_BYTES / 1024 / 1024} MiB.`));
        } else chunks.push(chunk);
      });
      stream.on("end", () => resolve({ status, type, location: null, body: Buffer.concat(chunks),
        headers: kept(response.headers), statusText: String(response.statusMessage || "") }));
      stream.on("error", (error) => {
        // an empty body that names an encoding: nothing to unpack
        if (unpack && size === 0 && /** @type {any} */ (error).code === "Z_BUF_ERROR") {
          resolve({ status, type, location: null, body: Buffer.alloc(0), headers: kept(response.headers),
            statusText: String(response.statusMessage || "") });
        } else reject(error);
      });
      response.on("error", (error) => reject(error));
    });
    request.on("error", reject);
    request.end(body ?? undefined);
  });
}

/** Response headers a page does not get: cookies, and those of the connection and its encoding (undone here). */
const UNKEPT = new Set(["set-cookie", "set-cookie2", "content-encoding", "content-length", "transfer-encoding", "connection",
  "keep-alive", "proxy-authenticate", "trailer", "upgrade", "alt-svc"]);

/** The answer's headers a page may read: all but cookies and those of the connection (at most 50, each up to 4000 characters; a longer one is left out). */
function kept(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers).slice(0, 50)) {
    if (UNKEPT.has(name) || value === undefined) continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    if (text.length <= 4000) out[name] = text; // a longer one is left out, not cut (see get())
  }
  return out;
}

/**
 * Fetch one address, following redirects within its origin; with follow, to other sites too, as a browser does
 * (each address checked again). A POST that is redirected becomes a GET, as in a browser.
 * @param {string} text @param {AbortSignal} signal
 * @param {{method?: string, headers?: Record<string, string>, body?: Buffer | null, follow?: boolean}} [init]
 */
export async function fetchUrl(text, signal, { method = "GET", headers = {}, body = null, follow = false, secret = false } = {}) {
  let url = parse(text);
  const origin = url.origin;
  // The cookies the sites set along this one chain of redirects, sent on as a browser does (a site that sets one and
  // sends the request back, to see it come, would otherwise send it round and round). Kept for this request only.
  const jar = new Map();
  for (let hops = 0; ; hops++) {
    const answer = await get(url, signal, { method, headers, body, cookie: cookiesFor(jar, url.hostname) });
    keepCookies(jar, url.hostname, answer.setCookies ?? []);
    if (!answer.location) return { ...answer, url: url.href };
    if (answer.status === 303 || ((answer.status === 301 || answer.status === 302) && method === "POST")) {
      method = "GET";
      body = null;
    }
    let next;
    try {
      next = new URL(answer.location, url);
    } catch {
      throw new FetchError(502, `${url.hostname} redirected to an address that is not valid.`);
    }
    next.hash = "";
    // A request that carried a credential is not followed to another site: the redirect's address could carry
    // the value there (an open redirect on the credential's site).
    if (((!follow || secret) && next.origin !== origin) || (next.protocol !== "http:" && next.protocol !== "https:")) {
      return { status: answer.status, type: answer.type, location: next.href, body: Buffer.alloc(0), url: url.href };
    }
    if (hops >= MAX_REDIRECTS) throw new FetchError(502, `${url.hostname} redirected more than ${MAX_REDIRECTS} times.`);
    if (next.origin !== url.origin) { // to another site, the request's own headers (a key, a token) do not go along
      headers = Object.fromEntries(Object.entries(headers).filter(([key]) => ACROSS.has(key.toLowerCase())));
    }
    url = parse(next.href); // checked like the first
  }
}

/**
 * The cookies a response set, kept in `jar` for the rest of its chain of redirects (name and value, and the host or
 * domain they are for; a domain the host does not belong to is not taken; one expired goes).
 * @param {Map<string, {domain: string, exact: boolean, name: string, value: string}>} jar @param {string} host
 * @param {string[]} lines the Set-Cookie headers
 */
function keepCookies(jar, host, lines) {
  for (const line of lines.slice(0, 50)) {
    const [pair, ...attrs] = String(line).split(";");
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    let domain = host;
    let exact = true;
    let gone = false;
    for (const attr of attrs) {
      const [key, ...rest] = attr.split("=");
      const k = key.trim().toLowerCase();
      const v = rest.join("=").trim();
      if (k === "domain" && v) {
        const d = v.replace(/^\./, "").toLowerCase();
        if (host !== d && !host.endsWith(`.${d}`)) { gone = true; break; } // not this host's to set
        domain = d;
        exact = false;
      } else if (k === "max-age" && Number(v) <= 0) gone = true;
      else if (k === "expires" && Date.parse(v) < Date.now()) gone = true;
    }
    const key = `${domain}|${name}`;
    if (gone) jar.delete(key);
    else if (name.length + value.length <= 4096) jar.set(key, { domain, exact, name, value });
  }
}

/** The jar's cookies for a host, as a Cookie header ("" if none). @param {Map<string, {domain: string, exact: boolean, name: string, value: string}>} jar @param {string} host */
function cookiesFor(jar, host) {
  return [...jar.values()].filter((c) => (c.exact ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`)))
    .map((c) => `${c.name}=${c.value}`).join("; ");
}

let running = 0;

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
/** The request headers that go along when a redirect leads to another site. */
const ACROSS = new Set(["accept", "accept-language", "content-language", "content-type", "user-agent"]);

/**
 * POST /api/fetch {url, method?, headers?, body?, follow?, secret?}: the site's answer, its bytes as the body, with
 * X-Upstream-Status, X-Upstream-Type, X-Upstream-Headers (JSON), X-Final-Url and (a redirect not followed)
 * X-Redirect-Location; or a JSON {error} with the relay's own status. body is base64.
 */
async function handleFetch(request, response, body) {
  let url;
  let init;
  try {
    const asked = JSON.parse(body.toString("utf8"));
    url = asked.url;
    const method = String(asked.method ?? "GET").toUpperCase();
    if (!METHODS.has(method)) throw new Error();
    const headers = asked.headers && typeof asked.headers === "object" ? asked.headers : {};
    const sent = typeof asked.body === "string" && asked.body ? Buffer.from(asked.body, "base64") : null;
    init = { method, headers, body: method === "GET" || method === "HEAD" ? null : sent, follow: asked.follow === true,
      secret: asked.secret === true };
  } catch {
    return fail(response, new FetchError(400, "The request must be JSON with a url (and a known method)."));
  }
  if (running >= MAX_AT_ONCE) return fail(response, new FetchError(429, "Busy. Try again."));
  running++;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new FetchError(504, "Connection timed out after 20 seconds.")), DEADLINE_MS);
  // The request's body is read already: the response closing early is what says the page went away (or Stop).
  response.on("close", () => {
    if (!response.writableFinished) stop.abort(new FetchError(499, "Client disconnected."));
  });
  try {
    const got = await fetchUrl(url, stop.signal, init);
    const headers = {
      "content-type": "application/octet-stream",
      "content-length": got.body.length,
      "cache-control": "no-store",
      "x-upstream-status": String(got.status),
      "x-upstream-type": got.type.length <= 200 ? got.type.replace(/[^\x20-\x7e]/g, "") : "",
      "x-final-url": got.url,
      "x-upstream-status-text": String(got.statusText || "").length <= 200 ? String(got.statusText || "").replace(/[^\x20-\x7e]/g, "") : "",
      "x-upstream-headers": JSON.stringify(got.headers ?? {}).replace(/[^\x20-\x7e]/g, "?"),
    };
    if (got.location) headers["x-redirect-location"] = got.location;
    response.writeHead(200, headers);
    response.end(got.body);
  } catch (error) {
    const reason = stop.signal.aborted ? stop.signal.reason : error;
    fail(response, reason instanceof FetchError ? reason
      : new FetchError(502, `The connection to the site failed (${reason?.code || reason?.message || "unknown"}).`));
  } finally {
    clearTimeout(timer);
    running--;
  }
}

function fail(response, error) {
  if (response.headersSent) return response.destroy();
  const text = JSON.stringify({ error: error.message });
  response.writeHead(error.status || 502, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(text);
}

/** The web relay: POST /api/fetch {url}. */
export default { paths: ["/api/fetch"], maxBody: 16 * 1024 * 1024, handle: handleFetch };
