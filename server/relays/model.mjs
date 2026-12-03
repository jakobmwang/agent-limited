// The model relay: forwards the page's calls to the model API the person connected in their browser. The page names
// the API's address (X-Model-Url, e.g. https://models.example/v1) and sends its key (Authorization); the relay passes
// the call on and streams the answer back byte for byte. It keeps nothing: not the address, not the key, not what was
// said. It exists because a browser page cannot call most model APIs directly (no CORS). A model the installation
// offers everyone (models.json, server/presets.mjs) is named by its id instead (X-Model-Preset): the relay puts the
// server's key on the call, and the key never reaches the page (its address and note do: /api/presets).
//
//   POST /api/model         a Chat Completions request   -> POST <address>/chat/completions (streamed back)
//   POST /api/model/responses  a Responses request       -> POST <address>/responses (streamed back)
//   POST /api/model/models  (empty)                      -> GET  <address>/models (which models, their limits)

import http from "node:http";
import https from "node:https";
import { presets } from "../presets.mjs";

const IDLE_MS = 300_000; // a long prompt can take minutes before the first byte
const MAX_AT_ONCE = 32;
let running = 0;

/** The API's address the page named, or null if it is not an http(s) address. */
function addressOf(request) {
  const raw = String(request.headers["x-model-url"] || "").trim().replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function json(response, status, message) {
  if (response.headersSent) return response.destroy();
  // x-relay-error: the relay's own answer, not the model API's (the page says which answered)
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-relay-error": "1" });
  response.end(JSON.stringify({ error: { message } }));
}

async function handle(request, response, body) {
  const named = String(request.headers["x-model-preset"] || "");
  const preset = named ? presets().find((p) => p.id === named) : null;
  if (named && !preset) return json(response, 404, "This installation no longer offers that model.");
  const base = preset ? new URL(preset.url) : addressOf(request);
  if (!base) return json(response, 400, "Give the model API's address, e.g. https://models.example/v1.");
  const path = new URL(request.url, "http://local").pathname;
  const list = path === "/api/model/models";
  if (!list && !body?.length) return json(response, 400, "The request is empty.");
  if (running >= MAX_AT_ONCE) return json(response, 429, "Busy. Try again.");
  running++;
  let ended = false;
  const end = () => {
    if (!ended) {
      ended = true;
      running--;
    }
  };
  response.on("close", end);
  const target = new URL(`${base.href.replace(/\/+$/, "")}/${list ? "models" : path === "/api/model/responses" ? "responses" : "chat/completions"}`);
  const client = target.protocol === "https:" ? https : http;
  const headers = { accept: list ? "application/json" : "text/event-stream, application/json" };
  if (!list) Object.assign(headers, { "content-type": "application/json", "content-length": body.length });
  if (preset?.key) headers.authorization = `Bearer ${preset.key}`;
  else if (request.headers.authorization) headers.authorization = request.headers.authorization;
  const upstream = client.request(target, { method: list ? "GET" : "POST", headers, agent: false }, (answer) => {
    response.writeHead(answer.statusCode || 502, { "content-type": String(answer.headers["content-type"] || "application/octet-stream"),
      "cache-control": "no-store", "x-accel-buffering": "no" });
    answer.pipe(response);
    answer.on("error", () => response.destroy());
  });
  upstream.setTimeout(IDLE_MS, () => upstream.destroy(new Error("timeout")));
  upstream.on("error", (error) => {
    const timeout = error.message === "timeout";
    json(response, timeout ? 504 : 502, timeout ? `No answer in ${IDLE_MS / 60_000} minutes.`
      : `Could not reach ${base.host} (${error.code || error.message}).`);
  });
  response.on("close", () => {
    if (!response.writableFinished) upstream.destroy();
  });
  upstream.end(list ? undefined : body);
}

export default { paths: ["/api/model", "/api/model/models", "/api/model/responses"], maxBody: 32 * 1024 * 1024, handle };
