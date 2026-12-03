// The web for code that runs in a sandbox (the code frame's worker, an app's page). Nothing there can reach the
// network itself: each frame's policy forbids it. This file, handed to the frames as text, puts back what code
// normally uses to reach the web, on top of one function, ask(request), that hands a request to the page; the page
// passes it to the server's web relay while the person has the web on, and refuses it while it is off.
//
//   __installNet(scope, ask)          fetch, XMLHttpRequest, navigator.sendBeacon, __import (for import()), and a
//                                     clear error for WebSocket and EventSource
//   __installPage(window, net, note)  an app's page: what loads by address (script, link, img, audio, video,
//                                     source, Image, Audio, FontFace, Worker, CSS url() and @import), set in the
//                                     page or added later, loaded through the relay as blob: addresses
//   __rewritePage(html, net)          before an app's HTML is written: the same for what it names itself, so its
//                                     scripts still run in order
//
// ask({url, method, headers, body}) resolves to {status, statusText, url, headers, bytes}; it rejects with the
// reason (the web is off, the address is not public, the site cannot be reached). It needs scan.js (__scan) first.

/* eslint-disable no-var */
var __installNet = (scope, ask, baseAddress) => {
  const NativeResponse = scope.Response;
  const NativeHeaders = scope.Headers;
  const NativeRequest = scope.Request;
  const nativeFetch = scope.fetch ? scope.fetch.bind(scope) : null;
  const base = () => baseAddress || (scope.document && scope.document.baseURI) || scope.location.href;
  const aborted = () => new DOMException("The operation was aborted.", "AbortError");

  /** A request's body as bytes, and the content type it implies. */
  const bodyOf = async (body) => {
    if (body === undefined || body === null) return { bytes: null, type: null };
    if (typeof body === "string") return { bytes: new TextEncoder().encode(body).buffer, type: "text/plain;charset=UTF-8" };
    if (body instanceof ArrayBuffer) return { bytes: body.slice(0), type: null };
    if (ArrayBuffer.isView(body)) return { bytes: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), type: null };
    if (body instanceof scope.Blob) return { bytes: await body.arrayBuffer(), type: body.type || null };
    if (body instanceof scope.URLSearchParams) {
      return { bytes: new TextEncoder().encode(body.toString()).buffer, type: "application/x-www-form-urlencoded;charset=UTF-8" };
    }
    if (scope.FormData && body instanceof scope.FormData) { // encoded as a browser would: multipart with a boundary
      const encoded = new NativeResponse(body);
      return { bytes: await encoded.arrayBuffer(), type: encoded.headers.get("content-type") };
    }
    if (scope.ReadableStream && body instanceof scope.ReadableStream) {
      return { bytes: await new NativeResponse(body).arrayBuffer(), type: null };
    }
    return { bytes: new TextEncoder().encode(String(body)).buffer, type: "text/plain;charset=UTF-8" };
  };

  /** A response as a browser gives it: its address, whether it was redirected, and clones that keep both. */
  const dressed = (response, url, redirected) => {
    Object.defineProperty(response, "url", { value: url });
    Object.defineProperty(response, "redirected", { value: redirected });
    const clone = response.clone.bind(response);
    Object.defineProperty(response, "clone", { value: () => dressed(clone(), url, redirected) });
    return response;
  };

  /** fetch(), through the relay; blob: and data: addresses are the page's own and are read here. */
  const fetch = async (input, init) => {
    const request = input instanceof NativeRequest ? input : null;
    const options = init || {};
    const signal = options.signal || (request && request.signal) || null;
    let url = String(request ? request.url : input);
    try {
      url = new URL(url, base()).href;
    } catch {
      throw new TypeError("Failed to fetch: " + JSON.stringify(url) + " is not a web address: fetch() needs a whole one (https://…); fs.readFile(path) reads a file of the session.");
    }
    if (/^(blob|data):/i.test(url) && nativeFetch) return nativeFetch(request || url, init);
    if (signal && signal.aborted) throw signal.reason !== undefined ? signal.reason : aborted();
    const method = String(options.method || (request && request.method) || "GET").toUpperCase();
    const headers = {};
    new NativeHeaders(options.headers || (request && request.headers) || {}).forEach((value, key) => { headers[key] = value; });
    const raw = options.body !== undefined ? options.body
      : request && method !== "GET" && method !== "HEAD" ? await request.arrayBuffer() : null;
    const { bytes, type } = await bodyOf(raw);
    if (type && !headers["content-type"]) headers["content-type"] = type;
    let got;
    try {
      const asked = ask({ url, method, headers, body: bytes });
      got = await (signal ? new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason !== undefined ? signal.reason : aborted());
        signal.addEventListener("abort", stop, { once: true });
        asked.then((value) => { signal.removeEventListener("abort", stop); resolve(value); },
          (error) => { signal.removeEventListener("abort", stop); reject(error); });
      }) : asked);
    } catch (error) {
      if (signal && signal.aborted && error === signal.reason) throw error; // AbortError, TimeoutError, or what abort() was given
      if (error && error.name === "AbortError") throw error;
      throw new TypeError("Failed to fetch " + url + ": " + (error && error.message ? error.message : String(error)));
    }
    const empty = method === "HEAD" || got.status === 204 || got.status === 205 || got.status === 304 || got.status < 200;
    const response = new NativeResponse(empty ? null : got.bytes, {
      status: got.status >= 200 && got.status <= 599 ? got.status : 502, statusText: got.statusText || "",
      headers: got.headers || {} });
    return dressed(response, got.url || url, Boolean(got.url && got.url !== url));
  };

  /** XMLHttpRequest, asynchronous, on top of fetch (a synchronous one cannot be: it says so). */
  const EVENTS = ["readystatechange", "load", "error", "abort", "loadend", "loadstart", "progress", "timeout"];
  class XMLHttpRequest extends EventTarget {
    constructor() {
      super();
      this.readyState = 0; this.status = 0; this.statusText = ""; this.response = null; this.responseText = "";
      this.responseType = ""; this.responseURL = ""; this.responseXML = null; this.timeout = 0; this.withCredentials = false;
      this.upload = new EventTarget();
      this._headers = {}; this._answer = null; this._aborted = false; this._stop = null; this._sent = 0;
      for (const type of EVENTS) {
        this["on" + type] = null;
        this.addEventListener(type, (event) => { const handler = this["on" + type]; if (typeof handler === "function") handler.call(this, event); });
      }
    }
    _fire(type, loaded = 0, total = 0) {
      this.dispatchEvent(type === "readystatechange" ? new Event(type)
        : new ProgressEvent(type, { lengthComputable: total > 0, loaded, total }));
    }
    _state(n) {
      this.readyState = n;
      this._fire("readystatechange");
    }
    open(method, url, async = true) {
      if (async === false) throw new Error("A synchronous XMLHttpRequest cannot be made here: use async (the default) or fetch().");
      this._sent++; // a request still under way is over: its answer is dropped
      if (this._stop) this._stop.abort();
      this._stop = null;
      this._answer = null; this.status = 0; this.statusText = ""; this.response = null; this.responseText = ""; this.responseURL = "";
      this._method = String(method || "GET").toUpperCase();
      this._url = new URL(String(url), base()).href;
      this._headers = {};
      this._aborted = false;
      this._state(1);
    }
    setRequestHeader(name, value) {
      const key = String(name).toLowerCase();
      this._headers[key] = this._headers[key] !== undefined ? this._headers[key] + ", " + String(value) : String(value);
    }
    overrideMimeType() {}
    getResponseHeader(name) {
      const value = this._answer && this._answer.headers.get(String(name));
      return value === undefined ? null : value;
    }
    getAllResponseHeaders() {
      if (!this._answer) return "";
      let text = "";
      this._answer.headers.forEach((value, key) => { text += key + ": " + value + "\r\n"; });
      return text;
    }
    _end(type) {
      this._aborted = true;
      if (this._stop) this._stop.abort();
      if (this.readyState > 0 && this.readyState < 4) {
        this.status = 0;
        this.readyState = 4;
        this._fire("readystatechange");
        this._fire(type);
        this._fire("loadend");
      }
      if (type === "abort") this.readyState = 0; // a timeout stays DONE, as in a browser
    }
    abort() { this._end("abort"); }
    send(body) {
      const sent = ++this._sent;
      const current = () => sent === this._sent && !this._aborted;
      const timer = this.timeout > 0 ? setTimeout(() => current() && this._end("timeout"), this.timeout) : 0;
      this._stop = new AbortController();
      this._fire("loadstart");
      fetch(this._url, { method: this._method, headers: this._headers, signal: this._stop.signal,
        body: this._method === "GET" || this._method === "HEAD" ? undefined : body }).then(async (response) => {
        if (!current()) return;
        this._answer = response;
        this.status = response.status;
        this.statusText = response.statusText;
        this.responseURL = response.url;
        this._state(2);
        this._state(3);
        const bytes = await response.arrayBuffer();
        if (!current()) return;
        const total = bytes.byteLength;
        this._fire("progress", total, total);
        const type = this.responseType;
        const contentType = response.headers.get("content-type") || "";
        if (type === "arraybuffer") this.response = bytes;
        else if (type === "blob") this.response = new scope.Blob([bytes], { type: contentType });
        else {
          const text = new TextDecoder().decode(bytes);
          if (type === "json") {
            try { this.response = JSON.parse(text); } catch { this.response = null; }
          } else if (type === "document" && scope.DOMParser) {
            this.response = new scope.DOMParser().parseFromString(text, contentType.includes("xml") ? "application/xml" : "text/html");
          } else {
            this.responseText = text;
            this.response = text;
            if (/xml/.test(contentType) && scope.DOMParser) {
              try { this.responseXML = new scope.DOMParser().parseFromString(text, "application/xml"); } catch {}
            }
          }
          if (type === "document") this.responseXML = this.response;
        }
        clearTimeout(timer);
        this._state(4);
        this._fire("load", total, total);
        this._fire("loadend", total, total);
      }, () => {
        if (!current()) return;
        clearTimeout(timer);
        this.status = 0;
        this._state(4);
        this._fire("error");
        this._fire("loadend");
      });
    }
  }
  for (const [name, value] of Object.entries({ UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 })) {
    Object.defineProperty(XMLHttpRequest, name, { value });
    Object.defineProperty(XMLHttpRequest.prototype, name, { value });
  }

  // Modules by address (import("https://…") and what they import): each fetched through the relay, and its import
  // specifiers (found with __scan, scan.js) rewritten to the blob: addresses of the modules it imports, depth first;
  // its import() calls load lazily, from its own address; import.meta.url is its address. An import map in the page
  // resolves bare names. A module that imports one still loading (a cycle) keeps that one's address, which an import
  // map in the page then names (a worker has no import maps: there it fails, and says so).
  const modules = new Map(); // address -> Promise<blob: address>
  const texts = new Map(); // address -> Promise<{code, from}>, fetched ahead
  const blobs = new Map(); // address -> blob: address, once made
  const cyclic = new Set();
  const mapped = new Set();
  const pending = new Set(); // modules still loading
  const waitsOn = new Map(); // module -> the modules it waits for now
  const reaches = (from, to, seen = new Set()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of waitsOn.get(from) || []) if (reaches(next, to, seen)) return true;
    return false;
  };
  let given = { imports: {}, scopes: {} };
  const mapOf = () => {
    const map = { imports: { ...given.imports }, scopes: { ...given.scopes } };
    if (scope.document) {
      for (const script of scope.document.querySelectorAll('script[type="importmap"]:not([data-shim])')) {
        try {
          const one = JSON.parse(script.textContent);
          Object.assign(map.imports, one.imports || {});
          for (const [key, value] of Object.entries(one.scopes || {})) map.scopes[key] = { ...(map.scopes[key] || {}), ...value };
        } catch {}
      }
    }
    return map;
  };
  /** A specifier through one table of an import map (exact, or the longest prefix ending in /), or null. */
  const through = (table, spec) => {
    if (Object.hasOwn(table, spec)) return new URL(table[spec], base()).href;
    for (const key of Object.keys(table).sort((a, b) => b.length - a.length)) {
      if (key.endsWith("/") && spec.startsWith(key)) return new URL(table[key] + spec.slice(key.length), base()).href;
    }
    return null;
  };
  const resolve = (spec, from) => {
    const map = mapOf();
    // the scopes the importing module is in, the narrowest first; then the map's imports
    for (const key of Object.keys(map.scopes).sort((a, b) => b.length - a.length)) {
      let prefix = key;
      try { prefix = new URL(key, base()).href; } catch {}
      if (!String(from).startsWith(prefix)) continue;
      const found = through(map.scopes[key], spec);
      if (found) return found;
    }
    const found = through(map.imports, spec);
    if (found) return found;
    if (/^(https?|blob|data):/i.test(spec) || /^\.{0,2}\//.test(spec)) {
      try {
        return new URL(spec, from).href;
      } catch {
        return null; // relative to a blob: address: there is nothing to resolve it against
      }
    }
    // a bare name with no map ("lodash", "d3@7", "@scope/name/sub"): the npm package of that name, from esm.sh
    return /^(@[\w.-]+\/)?[\w.-]+(@[\w.^~<>=-]+)?(\/[\w./@-]*)?$/.test(spec) ? "https://esm.sh/" + spec : null;
  };
  const textOf = (url) => {
    let promise = texts.get(url);
    if (!promise) {
      promise = (async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error("Failed to fetch dynamically imported module " + url + " (" + response.status + ")");
        return { code: await response.text(), from: response.url || url, type: (response.headers.get("content-type") || "").toLowerCase() };
      })();
      texts.set(url, promise);
      promise.catch(() => texts.delete(url));
    }
    return promise;
  };
  /** A module's source with its imports loaded and its specifiers, import() calls and import.meta.url rewritten. */
  const rewrite = async (code, from, chain, forWorker = false) => {
    const found = __scan(code);
    const targets = found.specs.map((spec) => ({ ...spec, target: /^(blob|data):/i.test(spec.value) ? null : resolve(spec.value, from) }));
    for (const one of targets) if (one.target && !modules.has(one.target)) textOf(one.target).catch(() => {}); // all at once
    const loaded = new Map();
    const self = chain[chain.length - 1];
    for (const one of targets) {
      if (!one.target || loaded.has(one.target)) continue;
      if (self) {
        if (!waitsOn.has(self)) waitsOn.set(self, new Set());
        waitsOn.get(self).add(one.target);
      }
      try {
        loaded.set(one.target, await load(one.target, chain, forWorker));
      } finally {
        if (self) waitsOn.get(self).delete(one.target);
      }
    }
    const edits = [];
    for (const one of targets) if (one.target) edits.push([one.start, one.end, JSON.stringify(loaded.get(one.target))]);
    for (const at of found.dynamic) edits.push([at, at + 6, "__importFrom(" + JSON.stringify(from) + ")"]);
    for (const meta of found.meta) edits.push([meta.start, meta.end, "__importMeta(" + JSON.stringify(from) + ")"]);
    edits.sort((a, b) => b[0] - a[0]);
    let out = code;
    for (const [start, end, text] of edits) out = out.slice(0, start) + text + out.slice(end);
    return out;
  };
  const finals = new Map(); // final address (after redirects) -> Promise<blob:>: one module, however it was asked for
  const load = (url, chain = [], forWorker = false) => {
    const requester = chain[chain.length - 1];
    if (chain.includes(url) || (requester && pending.has(url) && reaches(url, requester))) {
      const circle = [...chain.slice(chain.indexOf(url)), url].join(" -> ");
      if (!scope.document || forWorker) return Promise.reject(new Error("The module " + url + " imports itself in a circle (" + circle
        + "), which cannot be loaded in a worker here: use a bundled build (esm.sh, or jsdelivr's +esm)."));
      cyclic.add(url);
      return Promise.resolve(url); // keeps its address: the page's import map names it (mapCycles)
    }
    let promise = modules.get(url);
    if (promise) return promise;
    pending.add(url);
    promise = (async () => {
      const { code, from, type } = await textOf(url);
      if (from !== url && finals.has(from)) return finals.get(from); // the same module under another address
      if (from !== url) finals.set(from, promise);
      if (/json/.test(type) || /css/.test(type)) { // a JSON or CSS module (import … with { type: "json" }): as it is
        return URL.createObjectURL(new Blob([code], { type: /json/.test(type) ? "application/json" : "text/css" }));
      }
      const out = await rewrite(code, from, [...chain, url], forWorker);
      const blob = URL.createObjectURL(new Blob([out + "\n//# sourceURL=" + from], { type: "text/javascript" }));
      blobs.set(url, blob);
      return blob;
    })();
    modules.set(url, promise);
    promise.then(() => pending.delete(url), () => { pending.delete(url); modules.delete(url); });
    return promise;
  };
  /** The modules that close a cycle, named by an import map: {address: blob: address} (for the page's own map). */
  const cycleImports = () => {
    const imports = {};
    for (const url of cyclic) if (blobs.has(url) && !mapped.has(url)) imports[url] = blobs.get(url);
    return imports;
  };
  const mapCycles = () => {
    const imports = cycleImports();
    if (!scope.document || !Object.keys(imports).length) return;
    for (const url of Object.keys(imports)) mapped.add(url);
    const script = scope.document.createElement("script");
    script.type = "importmap";
    script.setAttribute("data-shim", "");
    script.textContent = JSON.stringify({ imports });
    (scope.document.head || scope.document.documentElement).appendChild(script);
  };
  const importModule = async (spec, from = base()) => {
    const target = resolve(String(spec), from) || String(spec);
    if (/^(blob|data):/i.test(target)) return import(target);
    const blob = await load(target);
    mapCycles();
    return import(blob);
  };
  /** An inline module script: its source with its imports loaded and rewritten. */
  const moduleSource = (code) => rewrite(code, base(), []);

  const sendBeacon = (url, data) => {
    fetch(url, { method: "POST", body: data }).catch(() => {});
    return true;
  };
  const unsupported = (name) => function () {
    throw new Error(name + " is not available here. Use fetch().");
  };

  scope.fetch = fetch;
  scope.XMLHttpRequest = XMLHttpRequest;
  scope.WebSocket = unsupported("WebSocket");
  scope.EventSource = unsupported("EventSource");
  if (scope.WebTransport) scope.WebTransport = unsupported("WebTransport");
  if (scope.navigator) {
    try { Object.defineProperty(scope.navigator, "sendBeacon", { value: sendBeacon, configurable: true }); } catch {}
  }
  scope.__import = (spec, options) => importModule(spec);
  const metas = new Map(); // a module's import.meta: its address, and resolve() from there
  scope.__importMeta = (from) => {
    if (!metas.has(from)) metas.set(from, { url: from, resolve: (spec) => resolve(String(spec), from) || new URL(String(spec), from).href });
    return metas.get(from);
  };
  scope.__importFrom = (from) => (spec, options) => importModule(spec, from);
  return { ask, fetch, XMLHttpRequest, importModule, moduleSource, load, cycleImports, mapCycles,
    setImportMap: (map) => { given = { imports: (map && map.imports) || {}, scopes: (map && map.scopes) || {} }; } };
};

/**
 * CSS with its url() and @import loaded through the relay (fonts, pictures, more CSS), relative to `from`. A url()
 * becomes "blob:…#<its address>": the blob: address loads, and code that reads the address back from the style to
 * find its folder (Leaflet's marker icons) finds it after the # (see __meant).
 */
var __cssLoaded = async (css, from, blobOf, note = () => {}) => {
  const urls = new Set();
  for (const match of css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)|@import\s+(["'])([^"']+)\3/g)) {
    const raw = match[2] || match[4];
    if (raw && !/^(data|blob|#)/i.test(raw)) urls.add(raw);
  }
  const done = new Map();
  for (const raw of urls) {
    try {
      const target = new URL(raw, from).href;
      const isCss = new RegExp("@import\\s+[\"']" + raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\"']").test(css)
        || /\.css(\?|$)/i.test(target);
      note(target);
      const hash = new URL(target).hash; // a sprite's #id stays; else the address itself follows the #
      done.set(raw, (await blobOf(target, isCss ? "css" : "")) + (isCss ? "" : hash || "#" + target));
    } catch { /* left as it was: it fails as a blocked load */ }
  }
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote, raw) => (done.has(raw) ? "url(" + quote + done.get(raw) + quote + ")" : whole))
    .replace(/@import\s+(["'])([^"']+)\1/g, (whole, quote, raw) => (done.has(raw) ? "@import " + quote + done.get(raw) + quote : whole));
};

/** The blob: address of something by address, loaded through the relay once (CSS rewritten as above). */
var __blobber = (net, base, note = () => {}) => {
  const cache = new Map();
  const blobOf = (url, kind = "", chain = []) => {
    const key = kind + " " + url;
    if (kind === "css" && chain.includes(url)) { // a stylesheet that imports itself: that @import is empty, as a browser takes it
      return Promise.resolve(URL.createObjectURL(new Blob([""], { type: "text/css" })));
    }
    let promise = cache.get(key);
    if (!promise) {
      promise = (async () => {
        if (kind === "module") return net.load(url).then((blob) => { if (net.mapCycles) net.mapCycles(); return blob; });
        const response = await net.fetch(url);
        if (!response.ok) throw new Error("HTTP " + response.status + " from " + url);
        const type = (response.headers.get("content-type") || "").split(";")[0].trim();
        if (kind === "css" || type === "text/css") {
          const css = await __cssLoaded(await response.text(), response.url || url,
            (target, sort) => blobOf(target, sort, [...chain, url]), note);
          return URL.createObjectURL(new Blob([css], { type: "text/css" }));
        }
        if (kind === "script") { // a classic script's import() loads from its own address
          const code = await response.text();
          const own = __mayImport(code) ? __rewriteImports(code, "__importFrom(" + JSON.stringify(response.url || url) + ")") : code;
          return URL.createObjectURL(new Blob([own + "\n//# sourceURL=" + (response.url || url)], { type: "text/javascript" }));
        }
        const bytes = await response.arrayBuffer();
        return URL.createObjectURL(new Blob([bytes], { type: type || "application/octet-stream" }));
      })();
      cache.set(key, promise);
      promise.catch(() => cache.delete(key));
    }
    return promise;
  };
  return blobOf;
};

/**
 * The first script of a worker an app starts (see __installPage): it holds the app's messages until the app's
 * script runs, gets the port for its requests and the script to run, puts in the net (with the script's address as
 * the base of relative addresses), and runs the script.
 */
var __workerBoot = function workerBoot() {
  const queue = [];
  let started = false;
  let begun = false;
  self.addEventListener("message", (event) => {
    if (started) return; // the app's own listeners have it
    event.stopImmediatePropagation();
    if (!begun && event.data && event.data.__shimWorker === 1 && event.ports.length === 1) begin(event);
    else queue.push(event);
  });
  const begin = (event) => {
    begun = true;
    const { kind, url, preloaded, from } = event.data;
    const port = event.ports[0];
    const waiting = new Map();
    let asked = 0;
    port.onmessage = ({ data }) => {
      const waiter = waiting.get(data.id);
      if (!waiter) return;
      waiting.delete(data.id);
      if (data.answer) waiter.resolve(data.answer);
      else waiter.reject(new Error(String(data.error || "The request failed.")));
    };
    const ask = (request) => new Promise((resolve, reject) => {
      asked += 1;
      waiting.set(asked, { resolve, reject });
      port.postMessage({ id: asked, request }, request.body ? [request.body] : []);
    });
    __installNet(self, ask, from);
    const importScripts = self.importScripts.bind(self);
    self.importScripts = (...urls) => {
      for (const one of urls) {
        const target = new URL(String(one), from).href;
        if (preloaded[target]) importScripts(preloaded[target]);
        else if (/^(blob|data):/i.test(target)) importScripts(target);
        else throw new Error("importScripts(" + JSON.stringify(String(one)) + ") cannot load here: an address that is "
          + "not written in quotes in the worker's script cannot be fetched at once. Load it with fetch() or import().");
      }
    };
    const release = () => {
      started = true;
      for (const held of queue.splice(0)) self.dispatchEvent(new MessageEvent("message", { data: held.data, ports: [...held.ports] }));
    };
    if (kind === "module") {
      import(url).then(release, (error) => { release(); setTimeout(() => { throw error; }); });
    } else {
      try {
        importScripts(url);
      } finally {
        release();
      }
    }
  };
};

/** The address a "blob:…#https://…" address of __cssLoaded stands for (null for any other). */
var __meant = (value) => {
  const match = /^blob:[^#]+#(https?:\/\/.+)$/i.exec(String(value || "").trim());
  return match ? match[1] : null;
};

/** Whether an address leads off the page (a web address, not a blob:, data: or #fragment). */
/**
 * A link that only hints at what to load ahead (prefetch, or preload of anything but a stylesheet): nothing is loaded
 * for it here, since what it names is loaded when the page uses it (else it would load twice, through the relay).
 */
var __linkHint = (link) => {
  const rel = String(link.rel || link.getAttribute("rel") || "").toLowerCase();
  return /(^|\s)(prefetch|dns-prefetch|preconnect)(\s|$)/.test(rel)
    || (/(^|\s)preload(\s|$)/.test(rel) && String(link.getAttribute("as") || "").toLowerCase() !== "style");
};

var __offPage = (value, base) => {
  if (!value || /^(blob|data|javascript|about|#|%23)/i.test(String(value).trim())) return false;
  try {
    return /^https?:$/.test(new URL(String(value), base).protocol);
  } catch {
    return false;
  }
};

/**
 * Before an app's HTML is written: what it names by address (scripts, modules, styles, pictures, media, icons,
 * inline CSS), loaded through the relay and named by blob: addresses, so it all works and scripts keep their order.
 * Returns the HTML unchanged if it names nothing.
 */
var __rewritePage = async (html, net, base) => {
  const page = new DOMParser().parseFromString(html, "text/html");
  // A <base href> of the page's own (a site's page, saved with the address it came from) is where its relative
  // addresses lead, as in a browser.
  const own = page.querySelector("base[href]");
  if (own) {
    try {
      base = new URL(own.getAttribute("href"), base).href;
    } catch {}
  }
  const blobOf = __blobber(net, base);
  const maps = [...page.querySelectorAll('script[type="importmap"]')];
  const map = maps[0] || null;
  const merged = { imports: {}, scopes: {} };
  for (const one of maps) {
    try {
      const parsed = JSON.parse(one.textContent);
      Object.assign(merged.imports, parsed.imports || {});
      for (const [key, value] of Object.entries(parsed.scopes || {})) merged.scopes[key] = { ...(merged.scopes[key] || {}), ...value };
    } catch {}
  }
  net.setImportMap(merged);
  const JS = /^(|module|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|text\/jscript|text\/livescript|application\/x-javascript|text\/x-javascript)$/;
  let changed = false;
  const swap = async (element, attribute, kind) => {
    const value = element.getAttribute(attribute);
    if (!__offPage(value, base)) return;
    try {
      const url = new URL(value, base).href;
      // a script keeps its own address to read (__installPage: its src is that address, not the blob's), as code
      // that finds where it came from (webpack's chunks, from document.currentScript.src) needs
      if (element.localName === "script") element.setAttribute("data-shim-src", url);
      // its integrity hash is of what the site sent, not of the copy that runs here (a script gets its own address
      // added, and its import() calls rewritten): the check would refuse it
      element.removeAttribute("integrity");
      element.setAttribute(attribute, await blobOf(url, kind));
      changed = true;
    } catch { /* left as it was: it fails as a blocked load, and the report says so */ }
  };
  for (const script of page.querySelectorAll("script")) {
    const type = (script.getAttribute("type") || "").trim().toLowerCase();
    if (type === "importmap" || !JS.test(type)) continue; // data (JSON, templates, text): not code
    if (script.hasAttribute("src")) await swap(script, "src", type === "module" ? "module" : "script");
    else if (type === "module") {
      const before = script.textContent;
      try {
        script.textContent = await net.moduleSource(before);
      } catch { /* left as it is: it fails when it runs, and the report says why */ }
      if (script.textContent !== before) changed = true;
    } else {
      let text = script.textContent || "";
      // document.write of a script element with src="https://…": what it names is loaded first, so the script it writes runs
      // where it is written, in order
      if (/document\s*\.\s*write/.test(text)) {
        for (const match of [...text.matchAll(/src\s*=\s*\\?["']?(https?:\/\/[^"'\\\s>]+)/gi)]) {
          try {
            text = text.split(match[1]).join(await blobOf(match[1], "script"));
          } catch {}
        }
      }
      if (__mayImport(text)) text = __rewriteImports(text);
      if (text !== (script.textContent || "")) {
        script.textContent = text;
        changed = true;
      }
    }
  }
  // The rest (styles, pictures, sound, video, icons) loads side by side: each changes only its own element, and the
  // page's order is in its scripts, loaded above one by one. (The page passes at most a few requests to the relay at
  // a time; the rest wait their turn there.)
  const tasks = [];
  const XLINK = "http://www.w3.org/1999/xlink";
  for (const image of page.querySelectorAll("image")) {
    for (const [ns, name] of [[null, "href"], [XLINK, "href"]]) {
      const value = ns ? image.getAttributeNS(ns, name) : image.getAttribute(name);
      if (!__offPage(value, base)) continue;
      tasks.push(blobOf(new URL(value, base).href, "").then((blob) => {
        if (ns) image.setAttributeNS(ns, "xlink:href", blob);
        else image.setAttribute(name, blob);
        changed = true;
      }, () => {}));
    }
  }
  for (const link of page.querySelectorAll('link[href]')) {
    const rel = (link.getAttribute("rel") || "").toLowerCase();
    if (/stylesheet/.test(rel)) tasks.push(swap(link, "href", "css"));
    else if (/modulepreload/.test(rel)) await swap(link, "href", "module"); // modules one by one, as above
    else if (__linkHint(link)) { // a hint to load ahead: what it names loads when it is used (a style it becomes, below)
      link.removeAttribute("href");
      link.removeAttribute("imagesrcset");
      changed = true;
    } else if (/(^|\s)preload(\s|$)/.test(rel)) tasks.push(swap(link, "href", "css")); // as=style: it may become a stylesheet
    else if (/(^|\s)(icon|shortcut|apple-touch-icon)(\s|$)/.test(rel)) tasks.push(swap(link, "href", ""));
    // dns-prefetch, preconnect, canonical, alternate, manifest and the like load nothing a page shows
  }
  for (const element of page.querySelectorAll("img[src], audio[src], video[src], source[src], track[src], input[type=image][src], embed[src], object[data]")) {
    if (element.hasAttribute("srcset")) continue; // its srcset (below) is what the browser shows
    tasks.push(swap(element, element.hasAttribute("src") ? "src" : "data", ""));
  }
  for (const element of page.querySelectorAll("video[poster]")) tasks.push(swap(element, "poster", ""));
  // A picture offered in several sizes (srcset): the one a browser would take at a laptop's width, loaded alone.
  for (const element of page.querySelectorAll("img[srcset], source[srcset]")) {
    const offers = element.getAttribute("srcset").split(/,\s+(?=\S)/).map((part) => part.trim().split(/\s+/))
      .filter(([url]) => url).map(([url, size = "1x"]) => ({ url, size, w: /w$/.test(size) ? parseFloat(size) : 0, x: /x$/.test(size) ? parseFloat(size) : 0 }));
    const widths = offers.filter((one) => one.w).sort((a, b) => a.w - b.w);
    const pick = widths.length ? widths.find((one) => one.w >= 1000) || widths[widths.length - 1]
      : offers.find((one) => one.x === 1) || offers[0];
    if (!pick || !__offPage(pick.url, base)) continue;
    tasks.push(blobOf(new URL(pick.url, base).href, "").then((blob) => {
      element.setAttribute("srcset", blob);
      changed = true;
    }, () => {}));
  }
  for (const style of page.querySelectorAll("style")) {
    const css = style.textContent || "";
    if (/url\(|@import/.test(css)) {
      tasks.push(__cssLoaded(css, base, blobOf).then((done) => {
        style.textContent = done;
        changed = changed || done !== css;
      }, () => {}));
    }
  }
  for (const element of page.querySelectorAll("[style]")) {
    const css = element.getAttribute("style");
    if (/url\(/.test(css)) {
      tasks.push(__cssLoaded(css, base, blobOf).then((done) => {
        if (done !== css) {
          element.setAttribute("style", done);
          changed = true;
        }
      }, () => {}));
    }
  }
  await Promise.all(tasks);
  if (__noRtc(globalThis, true)(page)) changed = true; // prerender, javascript: frames, srcdoc pages
  // Modules that import each other in a circle: the page's import map names them (see __installNet)
  const cycles = net.cycleImports();
  if (Object.keys(cycles).length) {
    let own = map;
    if (!own) {
      own = page.createElement("script");
      own.setAttribute("type", "importmap");
      own.textContent = "{}";
      (page.head || page.documentElement).prepend(own);
    }
    let parsed = {};
    try { parsed = JSON.parse(own.textContent || "{}"); } catch {}
    own.textContent = JSON.stringify({ ...parsed, imports: { ...(parsed.imports || {}), ...cycles } });
    changed = true;
  }
  if (!changed) return html;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return (doctype ? doctype[0] + "\n" : "<!doctype html>\n") + page.documentElement.outerHTML;
};

/**
 * An app's page while it runs: whatever it then sets to load by address (an element's src or href, a new Image or
 * Audio, a FontFace, a Worker, an element added with innerHTML, CSS put in a <style>) is loaded through the relay
 * and set to its blob: address. note(url) says which addresses went to the relay (so a blocked load of it that the
 * browser reports first is not counted as blocked).
 */
var __installPage = (win, net, note, shim) => {
  const base = () => win.document.baseURI;
  const blobOf = __blobber(net, base(), note);
  /** What an address set by the app stands for: a web address to load, or null (it loads as it is). */
  const wanted = (value) => {
    const meant = __meant(value);
    const target = meant || value;
    return __offPage(target, base()) ? new URL(target, base()).href : null;
  };
  // kind: "script" | "module" | "css" | "", or a function of the element, asked once the code that set the address
  // has run on (a script's type may be set after its src)
  const later = (element, url, kind, set) => {
    note(url);
    if (element.localName === "script") element.__shimSrc = url; // read back as its src (below)
    if (element.hasAttribute && element.hasAttribute("integrity")) element.removeAttribute("integrity"); // as in __rewritePage
    Promise.resolve().then(() => (element.localName === "link" && __linkHint(element) ? new Promise(() => {}) // a hint: nothing to load
      : blobOf(url, typeof kind === "function" ? kind(element) : kind)))
      .then((blob) => set.call(element, blob), () => { element.dispatchEvent(new Event("error")); });
  };
  const hook = (proto, property, kind) => {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) return;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      const url = wanted(value);
      if (url) later(this, url, kind, descriptor.set);
      else descriptor.set.call(this, value);
    } });
  };
  const scriptKind = (element) => ((element.type || "").trim().toLowerCase() === "module" ? "module" : "script");
  const linkKind = (element) => (/stylesheet/i.test(element.rel || element.getAttribute("rel") || "") ? "css"
    : /modulepreload/i.test(element.rel || "") ? "module" : "");
  hook(win.HTMLImageElement && win.HTMLImageElement.prototype, "src", "");
  hook(win.HTMLScriptElement && win.HTMLScriptElement.prototype, "src", scriptKind);
  // A script's src reads as the address it was loaded from, not the blob: address it runs as.
  const scriptSrc = win.HTMLScriptElement && Object.getOwnPropertyDescriptor(win.HTMLScriptElement.prototype, "src");
  if (scriptSrc && scriptSrc.get) {
    Object.defineProperty(win.HTMLScriptElement.prototype, "src", { ...scriptSrc, get() {
      return this.__shimSrc || this.getAttribute("data-shim-src") || scriptSrc.get.call(this);
    } });
  }
  hook(win.HTMLMediaElement && win.HTMLMediaElement.prototype, "src", "");
  hook(win.HTMLSourceElement && win.HTMLSourceElement.prototype, "src", "");
  hook(win.HTMLTrackElement && win.HTMLTrackElement.prototype, "src", "");
  hook(win.HTMLVideoElement && win.HTMLVideoElement.prototype, "poster", "");
  hook(win.HTMLInputElement && win.HTMLInputElement.prototype, "src", "");
  hook(win.HTMLLinkElement && win.HTMLLinkElement.prototype, "href", linkKind);
  // srcset: each candidate's address
  const srcsetWanted = (value) => String(value).split(",").some((part) => wanted(part.trim().split(/\s+/)[0]));
  const srcsetLater = (element, value, set) => {
    Promise.all(String(value).split(",").map(async (part) => {
      const [address, size] = part.trim().split(/\s+/);
      const url = wanted(address);
      if (!url) return part.trim();
      note(url);
      return [await blobOf(url, ""), size].filter(Boolean).join(" ");
    })).then((list) => set.call(element, list.join(", ")), () => {});
  };
  for (const proto of [win.HTMLImageElement && win.HTMLImageElement.prototype, win.HTMLSourceElement && win.HTMLSourceElement.prototype]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "srcset");
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, "srcset", { ...descriptor, set(value) {
      if (srcsetWanted(value)) srcsetLater(this, value, descriptor.set);
      else descriptor.set.call(this, value);
    } });
  }
  // CSS set from code: a declaration's url() loaded first, then set
  const cssLater = (css, apply) => {
    __cssLoaded(String(css), base(), blobOf, note).then(apply, () => {});
  };
  const offCss = (value) => typeof value === "string" && /url\(|@import/i.test(value)
    && /url\(\s*["']?(https?:|\/\/|[^"'):#\s][^"'):]*["')])|@import/i.test(value);
  const declaration = win.CSSStyleDeclaration && win.CSSStyleDeclaration.prototype;
  if (declaration) {
    const setProperty = declaration.setProperty;
    declaration.setProperty = function (name, value, priority) {
      if (offCss(value)) return void cssLater(value, (css) => setProperty.call(this, name, css, priority));
      return setProperty.call(this, name, value, priority);
    };
    for (const property of ["cssText", "background", "backgroundImage", "background-image", "borderImage", "border-image",
      "borderImageSource", "border-image-source", "listStyle", "list-style", "listStyleImage", "list-style-image", "cursor",
      "content", "mask", "maskImage", "mask-image", "webkitMaskImage", "-webkit-mask-image", "shapeOutside", "shape-outside"]) {
      const descriptor = Object.getOwnPropertyDescriptor(declaration, property);
      if (!descriptor || !descriptor.set) continue;
      Object.defineProperty(declaration, property, { ...descriptor, set(value) {
        if (!offCss(value)) return descriptor.set.call(this, value);
        if (property === "cssText") descriptor.set.call(this, value); // the rest of it at once
        cssLater(value, (css) => descriptor.set.call(this, css));
      } });
    }
  }
  const sheet = win.CSSStyleSheet && win.CSSStyleSheet.prototype;
  if (sheet && sheet.insertRule) {
    const insertRule = sheet.insertRule;
    const deleteRule = sheet.deleteRule;
    sheet.insertRule = function (rule, index) {
      const at = insertRule.call(this, rule, index);
      if (offCss(rule)) {
        const inserted = this.cssRules[at];
        cssLater(rule, (css) => {
          const now = [...this.cssRules].indexOf(inserted);
          if (now < 0) return;
          deleteRule.call(this, now);
          insertRule.call(this, css, now);
        });
      }
      return at;
    };
  }
  if (sheet && sheet.replaceSync) {
    const replaceSync = sheet.replaceSync;
    const replace = sheet.replace;
    sheet.replaceSync = function (text) {
      replaceSync.call(this, text);
      if (offCss(text)) cssLater(text, (css) => replaceSync.call(this, css));
    };
    sheet.replace = function (text) {
      return offCss(text) ? __cssLoaded(String(text), base(), blobOf, note).then((css) => replace.call(this, css)) : replace.call(this, text);
    };
  }
  const setAttribute = win.Element.prototype.setAttribute;
  const XLINK = "http://www.w3.org/1999/xlink";
  win.Element.prototype.setAttribute = function (name, value) {
    const attribute = String(name).toLowerCase();
    const tag = this.localName;
    if ((attribute === "src" || attribute === "href" || attribute === "poster")
      && /^(img|script|link|audio|video|source|track|embed|input|image)$/i.test(tag)) {
      const url = wanted(value);
      if (url) {
        const kind = tag === "script" ? scriptKind : tag === "link" ? linkKind : "";
        return later(this, url, kind, function (blob) { setAttribute.call(this, name, blob); });
      }
    }
    if (attribute === "srcset" && (tag === "img" || tag === "source") && srcsetWanted(value)) {
      return srcsetLater(this, value, function (list) { setAttribute.call(this, name, list); });
    }
    if (attribute === "style" && offCss(value)) {
      setAttribute.call(this, name, value);
      return cssLater(value, (css) => setAttribute.call(this, name, css));
    }
    return setAttribute.call(this, name, value);
  };
  const setAttributeNS = win.Element.prototype.setAttributeNS;
  win.Element.prototype.setAttributeNS = function (ns, name, value) {
    if (ns === XLINK && /(^|:)href$/i.test(String(name)) && this.localName === "image") {
      const url = wanted(value);
      if (url) return later(this, url, "", function (blob) { setAttributeNS.call(this, ns, name, blob); });
    }
    return setAttributeNS.call(this, ns, name, value);
  };
  // Elements added later with an address in them (innerHTML, document.write): the browser has already refused them;
  // they are loaded again from their blob: address. A script the page writes while it loads
  // (document.write of a script element with a src) runs as a new script element (after the scripts already there).
  const restyle = (style) => {
    if (style.__shimCss === style.textContent) return;
    const css = style.textContent || "";
    if (!offCss(css)) return;
    cssLater(css, (done) => {
      style.__shimCss = done;
      if (style.textContent === css) style.textContent = done;
    });
  };
  new win.MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === "characterData") {
        const parent = change.target.parentNode;
        if (parent && parent.localName === "style") restyle(parent);
        continue;
      }
      if (change.target && change.target.localName === "style") restyle(change.target);
      for (const node of change.addedNodes) {
        if (node.nodeType !== 1) continue;
        for (const element of [node, ...node.querySelectorAll("img, audio, video, source, track, link, script, image, [style], style")]) {
          if (element.localName === "style") { restyle(element); continue; }
          if (element.hasAttribute("style") && offCss(element.getAttribute("style"))) element.setAttribute("style", element.getAttribute("style"));
          if (element.hasAttribute("srcset") && srcsetWanted(element.getAttribute("srcset"))) element.setAttribute("srcset", element.getAttribute("srcset"));
          const attribute = element.localName === "link" || element.localName === "image" ? "href" : "src";
          const value = element.getAttribute(attribute) || (element.localName === "image" ? element.getAttributeNS(XLINK, "href") : null);
          if (!wanted(value)) continue;
          if (element.localName === "script" && win.document.readyState === "loading" && !element.__shimFresh) {
            const fresh = win.document.createElement("script");
            for (const one of element.attributes) if (one.name !== "src") setAttribute.call(fresh, one.name, one.value);
            fresh.__shimFresh = true;
            fresh.async = false;
            fresh.src = value; // through the hook
            element.replaceWith(fresh);
            continue;
          }
          element.setAttribute(attribute, value); // through the hook above
        }
      }
    }
  }).observe(win.document.documentElement, { childList: true, subtree: true, characterData: true });
  const NativeAudio = win.Audio;
  if (NativeAudio) {
    win.Audio = function Audio(src) {
      const audio = new NativeAudio();
      if (src !== undefined) audio.src = src; // through the hook
      return audio;
    };
    win.Audio.prototype = NativeAudio.prototype;
  }
  // new FontFace(family, "url(https://…)"): a real FontFace at once; load() and document.fonts.add() use the one
  // made from the loaded font when it is there.
  const NativeFontFace = win.FontFace;
  if (NativeFontFace) {
    const real = new WeakMap(); // the face handed out -> Promise of the face that loads
    win.FontFace = function FontFace(family, source, descriptors) {
      if (typeof source !== "string" || !offCss(source)) return new NativeFontFace(family, source, descriptors);
      const face = new NativeFontFace(family, "local(\"shim pending font\")", descriptors);
      const loaded = new Promise((resolve, reject) => cssLater(source, (css) => {
        const done = new NativeFontFace(family, css, descriptors);
        done.load().then(() => resolve(done), reject);
      }));
      real.set(face, loaded);
      let status = "unloaded"; // that of the face that loads
      loaded.then(() => { status = "loaded"; }, () => { status = "error"; });
      Object.defineProperty(face, "status", { get: () => status });
      Object.defineProperty(face, "load", { value: () => { status = status === "unloaded" ? "loading" : status; return loaded.then(() => face); } });
      Object.defineProperty(face, "loaded", { get: () => loaded.then(() => face) });
      return face;
    };
    win.FontFace.prototype = NativeFontFace.prototype;
    const fonts = win.document.fonts;
    if (fonts) {
      const add = fonts.add.bind(fonts);
      const has = fonts.has.bind(fonts);
      const added = new WeakSet();
      fonts.add = (face) => {
        const pending = real.get(face);
        if (!pending) return add(face);
        added.add(face);
        pending.then((done) => add(done), () => {});
        return fonts;
      };
      fonts.has = (face) => added.has(face) || has(face);
      const remove = fonts.delete.bind(fonts);
      fonts.delete = (face) => {
        const pending = real.get(face);
        if (!pending || !added.has(face)) return remove(face);
        added.delete(face);
        pending.then((done) => remove(done), () => {});
        return true;
      };
    }
  }
  // Workers: each one the app starts runs a small classic script first (this file, with its requests handed to this
  // page over a port of its own), then the app's script: a classic one (importScripts of addresses it names in quotes
  // is loaded beforehand), or a module through the same loader as the page's. The app gets a real Worker.
  const NativeWorker = win.Worker;
  if (NativeWorker && typeof shim === "string" && shim) {
    let boot = null;
    const bootUrl = () => boot || (boot = URL.createObjectURL(new Blob([shim + "\n;(" + __workerBoot.toString() + ")();"], { type: "text/javascript" })));
    win.Worker = function Worker(url, options) {
      if (!new.target) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator.");
      const isModule = Boolean(options && options.type === "module");
      const address = new URL(String(url), base()).href;
      const worker = new NativeWorker(bootUrl(), { name: (options && options.name) || "" });
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        net.ask(data.request).then((answer) => channel.port1.postMessage({ id: data.id, answer }, answer.bytes ? [answer.bytes] : []),
          (error) => channel.port1.postMessage({ id: data.id, error: error && error.message ? error.message : String(error) }));
      };
      (async () => {
        if (isModule) return { kind: "module", url: await net.load(address, [], true), preloaded: {}, from: address };
        const response = await net.fetch(address);
        if (!response.ok) throw new Error("HTTP " + response.status + " from worker script " + address);
        const from = response.url || address; // after redirects: what its relative addresses are relative to
        const code = await response.text();
        const preloaded = {};
        // importScripts("…") written in quotes, in the script and in the scripts it imports: loaded beforehand
        const preload = async (text, base) => {
          for (const call of text.matchAll(/\bimportScripts\s*\(([^)]*)\)/g)) {
            for (const literal of call[1].matchAll(/(["'])([^"'\n]+)\1/g)) {
              try {
                const target = new URL(literal[2], base).href;
                if (/^(blob|data):/i.test(target) || preloaded[target]) continue;
                const answer = await net.fetch(target);
                if (!answer.ok) continue;
                const final = answer.url || target;
                const source = await answer.text();
                const own = __mayImport(source) ? __rewriteImports(source, "__importFrom(" + JSON.stringify(final) + ")") : source;
                preloaded[target] = URL.createObjectURL(new Blob([own + "\n//# sourceURL=" + final], { type: "text/javascript" }));
                await preload(source, final);
              } catch {}
            }
          }
        };
        await preload(code, from);
        const own = __mayImport(code) ? __rewriteImports(code, "__importFrom(" + JSON.stringify(from) + ")") : code;
        return { kind: "classic", url: URL.createObjectURL(new Blob([own], { type: "text/javascript" })), preloaded, from };
      })().then((start) => {
        worker.postMessage({ __shimWorker: 1, ...start }, [channel.port2]);
      }, (error) => {
        worker.terminate();
        worker.dispatchEvent(new ErrorEvent("error", { message: "The worker could not start: " + (error && error.message ? error.message : error) }));
      });
      return worker;
    };
    win.Worker.prototype = NativeWorker.prototype;
  }
};

/**
 * WebRTC (RTCPeerConnection) opens connections of its own, which no policy of the frame can forbid (Chromium has no
 * CSP for it) and the relay cannot carry: it is taken away. A frame the app makes inside its page has an origin of
 * its own, which the app cannot reach into; of those, only a srcdoc page can run scripts (the policy refuses frames
 * by address, and javascript: into another origin does not run), so each srcdoc page gets this function first.
 */
var __noRtc = function noRtc(win, justTidy) {
  const NAMES = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport",
    "RTCDtlsTransport", "RTCSctpTransport", "RTCIceCandidate", "RTCSessionDescription"];
  const SAY = "WebRTC (RTCPeerConnection) is not available here.";
  for (const name of NAMES) {
    try {
      Object.defineProperty(win, name, { configurable: false, enumerable: false, get() { throw new win.Error(SAY); }, set() {} });
    } catch {}
  }
  const PATCH = "<" + "script>(" + noRtc.toString() + ")(window)<" + "/script>";
  const setAttribute = win.Element.prototype.setAttribute;
  const isScript = (url) => /^\s*javascript:/i.test(String(url || ""));
  // a frame by address: the policy refuses it, but Chromium connects to the address first; so none is set
  const framed = (url) => { const text = String(url || "").trim(); return Boolean(text) && !/^about:(blank|srcdoc)$/i.test(text); };
  // What would go past the frame's policy: a prerender (Chromium sends it regardless), a frame running javascript:,
  // and a srcdoc page without this first; also inside <template> (declarative shadow roots). Says if it changed any.
  const tidy = (root) => {
    let changed = false;
    for (const link of root.querySelectorAll("link[rel]")) {
      if (/\bprerender\b/i.test(link.getAttribute("rel"))) {
        link.remove();
        changed = true;
      }
    }
    for (const frame of root.querySelectorAll("iframe, frame")) {
      if (framed(frame.getAttribute("src"))) {
        setAttribute.call(frame, "src", "about:blank");
        changed = true;
      }
      const doc = frame.getAttribute("srcdoc");
      if (doc !== null && !doc.startsWith(PATCH)) {
        setAttribute.call(frame, "srcdoc", patched(doc)); // loaded again, with this first
        changed = true;
      }
    }
    for (const template of root.querySelectorAll("template")) if (tidy(template.content)) changed = true;
    return changed;
  };
  const patched = (html) => {
    if (String(html).startsWith(PATCH)) return String(html);
    const page = new win.DOMParser().parseFromString(String(html), "text/html");
    return PATCH + (tidy(page) ? page.documentElement.outerHTML : String(html));
  };
  if (justTidy) return tidy;
  const sweep = (root) => {
    try {
      tidy(root);
    } catch {}
  };
  const both = (node) => {
    sweep(win.document);
    if (node && node !== win.document && typeof node.querySelectorAll === "function") sweep(node);
    const root = node && typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (root && root !== win.document && typeof root.querySelectorAll === "function") sweep(root);
  };
  const after = (proto, name) => {
    const original = proto && proto[name];
    if (typeof original !== "function") return;
    proto[name] = function (...args) {
      const result = original.apply(this, args);
      both(this);
      return result;
    };
  };
  for (const name of ["appendChild", "insertBefore", "replaceChild"]) after(win.Node && win.Node.prototype, name);
  for (const name of ["append", "prepend", "before", "after", "replaceWith", "replaceChildren", "insertAdjacentElement",
    "insertAdjacentHTML", "setHTMLUnsafe"]) after(win.Element && win.Element.prototype, name);
  for (const name of ["append", "prepend", "replaceChildren", "write", "writeln", "close"]) after(win.Document && win.Document.prototype, name);
  for (const name of ["append", "prepend", "replaceChildren"]) after(win.DocumentFragment && win.DocumentFragment.prototype, name);
  after(win.Range && win.Range.prototype, "insertNode");
  after(win.ShadowRoot && win.ShadowRoot.prototype, "setHTMLUnsafe");
  for (const [proto, property] of [[win.Element && win.Element.prototype, "innerHTML"],
    [win.Element && win.Element.prototype, "outerHTML"], [win.ShadowRoot && win.ShadowRoot.prototype, "innerHTML"]]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      descriptor.set.call(this, value);
      both(this);
    } });
  }
  // srcdoc set on a frame, in any of the ways there are
  const frame = win.HTMLIFrameElement && win.HTMLIFrameElement.prototype;
  const srcdoc = frame && Object.getOwnPropertyDescriptor(frame, "srcdoc");
  if (srcdoc && srcdoc.set) {
    Object.defineProperty(frame, "srcdoc", { ...srcdoc, set(value) { srcdoc.set.call(this, patched(value)); } });
  }
  win.Element.prototype.setAttribute = function (name, value) {
    const attribute = String(name).toLowerCase();
    if (this.localName === "iframe" && attribute === "srcdoc") value = patched(value);
    if ((this.localName === "iframe" || this.localName === "frame") && attribute === "src" && framed(value)) value = "about:blank";
    if (this.localName === "link" && attribute === "rel") value = String(value).replace(/\bprerender\b/gi, "");
    return setAttribute.call(this, name, value);
  };
  for (const [proto, property, fix] of [
    [frame, "src", (value) => (framed(value) ? "about:blank" : value)],
    [win.HTMLFrameElement && win.HTMLFrameElement.prototype, "src", (value) => (framed(value) ? "about:blank" : value)],
    [win.HTMLLinkElement && win.HTMLLinkElement.prototype, "rel", (value) => String(value).replace(/\bprerender\b/gi, "")],
  ]) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) { descriptor.set.call(this, fix(value)); } });
  }
  const setAttributeNS = win.Element.prototype.setAttributeNS;
  win.Element.prototype.setAttributeNS = function (ns, name, value) {
    if (this.localName === "iframe" && String(name).toLowerCase() === "srcdoc") value = patched(value);
    return setAttributeNS.call(this, ns, name, value);
  };
  for (const property of ["value", "nodeValue", "textContent"]) {
    const proto = win.Attr && win.Attr.prototype;
    const descriptor = proto && (Object.getOwnPropertyDescriptor(proto, property)
      || Object.getOwnPropertyDescriptor(win.Node.prototype, property));
    if (!descriptor || !descriptor.set) continue;
    Object.defineProperty(proto, property, { ...descriptor, set(value) {
      const owner = this.ownerElement;
      descriptor.set.call(this, owner && owner.localName === "iframe" && this.name.toLowerCase() === "srcdoc" ? patched(value) : value);
    } });
  }
  for (const name of ["setAttributeNode", "setAttributeNodeNS"]) after(win.Element && win.Element.prototype, name);
  after(win.NamedNodeMap && win.NamedNodeMap.prototype, "setNamedItem");
  after(win.NamedNodeMap && win.NamedNodeMap.prototype, "setNamedItemNS");
  // Frames the parser makes from the page's own HTML: before any later script of it runs.
  new win.MutationObserver(() => sweep(win.document)).observe(win.document, { childList: true, subtree: true,
    attributes: true, attributeFilter: ["srcdoc", "src", "rel"] });
};
