// @ts-check
/**
 * Compaction: the conversation so far, summarized by the model, so a long session goes on in a context that is not
 * full. The summary becomes a compaction item; from then on the model gets it in place of everything before it
 * (core/openai.js). The person still sees the whole session.
 *
 * @typedef {import("../core/protocol.js").Item} Item
 * @typedef {import("../core/protocol.js").CompactionItem} CompactionItem
 */
import { CHARS_PER_TOKEN } from "../core/context.js";
import { altText, buildRequest } from "../core/openai.js";
import { runModelStep } from "./model.js";

const PROMPT = "You summarize a conversation between a user and an AI agent that works in the user's browser. The "
  + "agent continues from your summary and the files alone. Write the summary in the user's language, with these "
  + "parts:\n"
  + "1. The user: what they asked for and want, in their own words where it matters; every preference, correction "
  + "and decision they gave.\n"
  + "2. Done so far: the files made or changed (by path) and what each holds now; what was found in the data (with "
  + "the numbers); what was tested and how it went.\n"
  + "3. Open: what is unfinished, known bugs and errors, questions the user has not answered.\n"
  + "4. Next: what the agent was doing or should do next.\n"
  + "Be complete on facts (names, numbers, paths, measurements), brief on everything else. No preamble.";

/**
 * The summary's length in tokens: a quarter of the context window, at most 6000, and no more than the room the step
 * after it leaves (reserve: that step's request without the summary).
 * @param {number} contextWindow @param {number} reserve
 */
const answerOf = (contextWindow, reserve) => Math.max(500, Math.min(6000, Math.floor(contextWindow / 4),
  Math.floor(contextWindow - reserve - 1000)));

/** What the summary request can read, in characters. @param {number} contextWindow @param {number} ratio @param {number} answer */
const roomOf = (contextWindow, ratio, answer) => ((contextWindow * 0.7 - answer) * CHARS_PER_TOKEN) / ratio;

/** The longest text after /compact, in characters: half of what the summary request can read. @param {number} contextWindow @param {number} ratio */
export function focusLimit(contextWindow, ratio = 1) {
  return Math.floor(roomOf(contextWindow, ratio, answerOf(contextWindow, 0)) / 2);
}

/**
 * @param {{connection: import("./connection.js").Connection, items: Item[], model: string, extra?: object,
 *          signal?: AbortSignal, focus?: string, contextWindow: number, ratio?: number, reserve?: number}} input
 *   items: the session so far (from its last compaction on is what is summarized); focus: what the person asked
 *   the summary to keep; ratio: the session's tokens per counted token (core/context.js); reserve: the tokens of the
 *   step after the summary without it (the instructions and the message kept after it)
 * @returns {Promise<string>} the summary
 */
export async function summarize({ connection, items, model, extra = {}, signal, focus = "", contextWindow, ratio = 1, reserve = 0 }) {
  const from = items.findLastIndex((item) => item.type === "compaction");
  const part = items.slice(Math.max(0, from));
  // the message the last compaction kept goes after its summary, as the model read it
  const keep = from >= 0 ? /** @type {CompactionItem} */ (items[from]).keep : undefined;
  const kept = keep ? items.find((item) => item.id === keep) : undefined;
  const lines = render(kept ? [part[0], kept, ...part.slice(1)] : part);
  // What the model can read in one go, leaving room for the summary itself.
  const answer = answerOf(contextWindow, reserve);
  const text = fit(lines, Math.max(0, roomOf(contextWindow, ratio, answer) - focus.length));
  const request = { ...buildRequest({ model, system: PROMPT, tools: [], maxTokens: answer, items: [] }), ...extra };
  request.messages.push({ role: "user", content: `The conversation to summarize:\n\n${text}`
    + (focus ? `\n\nThe user asks that the summary keep in particular: ${focus}` : "") });
  const result = await runModelStep({ connection, request, callPrefix: "compact", signal });
  const summary = result.text.trim();
  if (!summary) throw new Error("The model wrote no summary.");
  return summary;
}

/** The session as text lines, one per item, long ones cut. @param {Item[]} items @returns {string[]} */
function render(items) {
  const cut = (/** @type {string} */ text, /** @type {number} */ max) => (text.length > max
    ? `${text.slice(0, max * 0.7)}\n[… ${text.length - max} characters left out …]\n${text.slice(-max * 0.3)}` : text);
  return items.map((item) => {
    if (item.type === "compaction") return `[Summary of what came before]\n${item.summary}`;
    if (item.type === "note") return `ENVIRONMENT: ${cut(item.text, 3000)}`;
    if (item.type === "user") {
      const images = (item.images ?? []).map(altText).join("\n");
      return `USER: ${cut(item.text, 6000)}${item.files?.length ? `\n[attached: ${item.files.map((f) => f.path).join(", ")}]` : ""}${images ? `\n${images}` : ""}`;
    }
    if (item.type === "assistant") {
      const calls = item.tool_calls.map((call) => `[calls ${call.name} ${cut(JSON.stringify(call.input), 1500)}]`).join("\n");
      return `AGENT: ${cut(item.text, 4000)}${calls ? `\n${calls}` : ""}`;
    }
    const images = (item.images ?? []).map(altText).join("\n");
    return `RESULT${item.is_error ? " (error)" : ""}: ${cut(item.content, 2000)}${images ? `\n${images}` : ""}`;
  });
}

/** The lines within room characters: results are cut harder first, then the oldest middle goes. @param {string[]} lines @param {number} room */
function fit(lines, room) {
  let text = lines.join("\n\n");
  if (text.length <= room) return text;
  const shorter = lines.map((line) => (line.startsWith("RESULT") && line.length > 400 ? `${line.slice(0, 400)} […]` : line));
  text = shorter.join("\n\n");
  if (text.length <= room) return text;
  // Keep the start (the task) and as much of the end as fits.
  const head = shorter.slice(0, 3).join("\n\n").slice(0, room * 0.25);
  const tail = [];
  let used = head.length;
  for (let i = shorter.length - 1; i >= 3; i--) {
    if (used + shorter[i].length > room) break;
    tail.unshift(shorter[i]);
    used += shorter[i].length + 2;
  }
  return `${head}\n\n[… the middle of the conversation is left out …]\n\n${tail.join("\n\n")}`;
}
