// The models an installation offers everyone (models.json beside server/, optional, set up by whoever runs it): where
// each is, what it can do, and, for a model everyone may use without a key of their own, its key. The key stays on
// the server: the page names the model by its id (X-Model-Preset), and the model relay puts the key on the call.
// Every other model, and every key a person has, lives in their own browser. Read on each request: a change needs
// no restart.
//
//   [{"id": "shared", "name": "Shared model", "url": "https://models.example.org/v1", "model": "model-name",
//     "key": "...", "default": true,
//     "effort": {"field": "reasoning_effort", "values": ["low", "medium", "high"], "default": "medium"}}]
//
// effort (optional): how the model's thinking is set, for the menu beside the model, as a person sets it in a model's
// form (Advanced): field is the request's field (dots for one inside another: reasoning.effort), values its levels,
// least thinking first (true, false and numbers are sent as such); default the level it starts at (without it the
// menu starts at Default: nothing sent). Without effort there is no menu and nothing is sent.
// api (optional): "responses" sends the model's requests to <url>/responses (OpenAI's Responses API), else
// <url>/chat/completions.

import { readFileSync } from "node:fs";

/** @returns {{id: string, name: string, url: string, model: string, key: string, context?: number, vision?: boolean,
 *             note?: string, effort?: {field: string, values: string[], default?: string}, api?: "responses",
 *             default: boolean}[]} */
export function presets() {
  let list;
  try {
    list = JSON.parse(readFileSync(new URL("../models.json", import.meta.url), "utf8"));
  } catch {
    return []; // none: people connect models themselves
  }
  if (!Array.isArray(list)) return [];
  return list.filter((m) => m && typeof m.url === "string" && /^https?:\/\//.test(m.url)).slice(0, 50).map((m, i) => ({
    id: String(m.id ?? `model-${i + 1}`).slice(0, 60),
    name: String(m.name ?? m.model ?? m.url).slice(0, 80),
    url: m.url.replace(/\/+$/, ""),
    model: typeof m.model === "string" ? m.model : "",
    key: typeof m.key === "string" ? m.key : "",
    ...(Number(m.context) > 0 ? { context: Number(m.context) } : {}),
    ...(typeof m.vision === "boolean" ? { vision: m.vision } : {}),
    ...(typeof m.note === "string" ? { note: m.note.slice(0, 300) } : {}),
    ...(effortOf(m.effort) ? { effort: effortOf(m.effort) } : {}),
    ...(m.api === "responses" ? { api: "responses" } : {}),
    default: m.default === true,
  }));
}

/** What the page may see of them: everything but the keys (shared: the server has the key). */
export function publicPresets() {
  return presets().map(({ key, ...rest }) => ({ ...rest, shared: Boolean(key) }));
}

/** A model's effort as models.json gives it, if it is one the page can use. @param {any} effort */
function effortOf(effort) {
  if (!effort || typeof effort.field !== "string" || !/^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(effort.field)) return null;
  const values = Array.isArray(effort.values) ? [...new Set(effort.values.filter((v) => ["string", "number", "boolean"].includes(typeof v))
    .map((v) => String(v).trim()).filter((v) => v && v.length <= 40))].slice(0, 20) : [];
  if (!values.length) return null;
  const start = effort.default === undefined ? "" : String(effort.default);
  return { field: effort.field, values, ...(values.includes(start) ? { default: start } : {}) };
}
