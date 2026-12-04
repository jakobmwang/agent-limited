// @ts-check
/**
 * OpenAI-compatible Chat Completions, the wire format of OpenAI, vLLM, Ollama and many others: the request built
 * from a session's items, and the streamed answer read back as events (ModelEvent). No DOM and no network: the
 * runtime (runtime/model.js) sends the request through the model relay and feeds the answer's events in here.
 *
 * Reading the answer, piece by piece (each piece is the data of one Server-Sent Event):
 * - "content" is the answer; "reasoning" (or "reasoning_content", the older name) is the model's thinking;
 * - "tool_calls" arrive in pieces by index: the first piece of a call names it, later ones add to its arguments;
 * - a finish reason ends the step, a piece without choices may carry the usage, and "[DONE]" ends the stream;
 * - an "error" piece is a failure the API reports after its answer began.
 * A stream that ends without "[DONE]" was cut off; the caller decides what that means.
 *
 * @typedef {import("./protocol.js").Item} Item
 * @typedef {"end" | "tool_calls" | "max_tokens" | "refusal"} FinishReason
 * @typedef {{type: "text_delta" | "thinking_delta", text: string}
 *   | {type: "tool_call_start", call_id: string, name: string}
 *   | {type: "tool_call_delta", call_id: string, text: string}
 *   | {type: "usage", input_tokens: number, output_tokens: number}
 *   | {type: "finish", reason: FinishReason}} ModelEvent
 * @typedef {{id: string, name: string, arguments: string}} RawToolCall   arguments as the model wrote them
 * @typedef {{text: string, thinking: string, tool_calls: RawToolCall[], finish: FinishReason | null,
 *            usage: {input_tokens: number, output_tokens: number} | null, done: boolean, api_items?: object[]}} StepResult
 *   api_items: what the Responses API sends to have back (core/responses.js): its encrypted thinking, its calls' ids
 */

/**
 * A failure on the way to the model or back. code: api (the model's API, or the relay on the way to it, answered with
 * an error: apiError), bad_response (an answer that cannot be read), interrupted (the answer stopped coming), auth (no
 * model, or no key given). answer: what came, as it came, for the person to read (an API's whole error answer).
 */
export class ModelError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {boolean} retryable
   * @param {string} [answer]
   */
  constructor(code, message, retryable, answer = "") {
    super(message);
    this.name = "ModelError";
    this.code = code;
    this.retryable = retryable;
    this.answer = answer;
  }
}

const FINISH = /** @type {Record<string, FinishReason>} */ ({
  stop: "end", tool_calls: "tool_calls", function_call: "tool_calls", length: "max_tokens", content_filter: "refusal",
});

/** Model steps an image is sent in after it came; later steps get its src in its place (altText). */
export const IMAGE_STEPS = 1;
/** Model steps after which a long tool result, or a whole file the model wrote, is cut short in the request: the
 *  files are still there (read_file shows them as they are now), and the call can be made again. */
export const OLD_STEPS = 6;
const LONG = 3000; // characters

/**
 * The request for one step of a session.
 * @param {{model: string, system: string, items: Item[], tools: object[], maxTokens?: number,
 *          reasoningField?: string | null, modelId?: string, vision?: boolean, apiItems?: boolean}} input
 *   model: the name the API knows the model by; tools: OpenAI function definitions (none for a title);
 *   reasoningField: for a model that wants its earlier thinking back, the field it goes in; modelId: that
 *   model's id here, since only its own thinking goes back to it (never another model's); vision: the model
 *   reads images (without it, every image is its src); apiItems: the request goes to the Responses API
 *   (core/responses.js), and a step's api_items go back with it, to the same model only
 */
export function buildRequest({ model, system, items, tools, maxTokens, reasoningField = null, modelId = "", vision = false,
  apiItems = false }) {
  /** @type {any[]} */
  const messages = system ? [{ role: "system", content: system }] : [];
  /** Consecutive user messages become one: some models want the roles to take turns. @param {any} message */
  const push = (message) => {
    const last = messages.at(-1);
    if (message.role === "user" && last?.role === "user") {
      last.content = [...parts(last.content), ...parts(message.content)];
    } else messages.push(message);
  };
  // How many model steps came after each item: an image is sent in IMAGE_STEPS of them.
  const after = new Array(items.length).fill(0);
  for (let i = items.length - 1, n = 0; i >= 0; i--) {
    after[i] = n;
    if (items[i].type === "assistant") n++;
  }
  const shown = (/** @type {number} */ i) => vision && after[i] < IMAGE_STEPS;
  let userAt = 0; // where the last person's message begins in the message it went into (consecutive ones are one)
  /** The person's message at items[i], with its images while they are shown. @param {number} i */
  const pushUser = (i) => {
    const item = /** @type {import("./protocol.js").UserItem} */ (items[i]);
    const before = messages.at(-1);
    userAt = before?.role === "user" ? parts(before.content).length : 0;
    const text = userText(item);
    const pictures = item.images ?? [];
    if (pictures.length && shown(i)) push({ role: "user", content: [{ type: "text", text }, ...shownParts(pictures)] });
    else push({ role: "user", content: pictures.length ? `${text}\n\n${pictures.map(altText).join("\n")}` : text });
  };
  // What came before the last compaction is its summary, then the message it kept as it was written.
  const compacted = items.findLastIndex((item) => item.type === "compaction");
  const from = compacted + 1;
  const summary = compacted >= 0 ? /** @type {import("./protocol.js").CompactionItem} */ (items[compacted]) : null;
  if (summary) {
    push({ role: "user", content: compactionText(summary.summary) });
    const kept = summary.keep ? items.findIndex((item) => item.id === summary.keep) : -1;
    if (kept >= 0 && kept < compacted && items[kept].type === "user") pushUser(kept);
  }
  /** Images of the tool results just pushed: they follow them, as a user message (tools can only return text). */
  /** @type {import("./protocol.js").ImageRef[]} */
  let images = [];
  const flush = () => {
    if (!images.length) return;
    push({ role: "user", content: [{ type: "text", text: "The images from the tool results above:" }, ...shownParts(images)] });
    images = [];
  };
  // A call without a result (a turn stopped before it ran) is never sent: the API would refuse the request.
  const answered = new Set(items.filter((item) => item.type === "tool_result").map((item) => item.call_id));
  for (let i = from; i < items.length; i++) {
    const item = items[i];
    if (item.type === "note") {
      flush();
      // just before the person's message it answers to (told when that message was sent), else on its own
      const note = { role: "user", content: `[Environment] ${item.text}` };
      const last = messages.at(-1);
      if (last?.role === "user" && items[i - 1]?.type === "user") {
        const all = parts(last.content);
        last.content = [...all.slice(0, userAt), ...parts(note.content), ...all.slice(userAt)];
      } else push(note);
    } else if (item.type === "user") {
      flush();
      pushUser(i);
    } else if (item.type === "assistant") {
      flush();
      // Without tool calls an answer is text, even an empty one: strict servers refuse a null there.
      /** @type {Record<string, unknown>} */
      const calls = item.tool_calls.filter((call) => answered.has(call.id));
      const message = { role: "assistant", content: item.text || (calls.length ? null : "") };
      if (reasoningField && item.thinking && item.model_id === modelId) message[reasoningField] = item.thinking;
      if (apiItems && item.api_items?.length && item.model_id === modelId) message.api_items = item.api_items;
      if (calls.length) {
        message.tool_calls = calls.map((call) => ({
          id: call.id, type: "function",
          function: { name: call.name, arguments: JSON.stringify(after[i] >= OLD_STEPS ? shortInput(call.input) : call.input) },
        }));
      }
      messages.push(message);
    } else if (item.type === "tool_result") {
      const pictures = item.images ?? [];
      if (pictures.length && shown(i)) {
        messages.push({ role: "tool", tool_call_id: item.call_id, content: after[i] >= OLD_STEPS ? shortResult(item.content) : item.content });
        images.push(...pictures);
      } else {
        const alts = pictures.map(altText).join("\n");
        const content = after[i] >= OLD_STEPS ? shortResult(item.content) : item.content;
        messages.push({ role: "tool", tool_call_id: item.call_id, content: alts ? `${content}\n\n${alts}` : content });
      }
    }
  }
  flush();
  return {
    model,
    messages,
    ...(tools.length ? { tools } : {}),
    stream: true,
    stream_options: { include_usage: true },
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  };
}

/** An old call's long text arguments (a whole file written, a long replacement), cut short. @param {Record<string, unknown>} input */
function shortInput(input) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] = typeof value === "string" && value.length > LONG
      ? `${value.slice(0, 600)}\n[… ${value.length - 600} more characters, left out of this old call …]`
      : value;
  }
  return out;
}

/** An old long tool result, cut short. @param {string} content */
function shortResult(content) {
  if (content.length <= LONG) return content;
  return `${content.slice(0, 1500)}\n[… ${content.length - 2000} characters of this old result left out: run the call again if you need them …]\n${content.slice(-500)}`;
}

/** A message's content as parts. @param {any} content @returns {any[]} */
function parts(content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** Images sent with a message: each after its src and size. @param {import("./protocol.js").ImageRef[]} images */
function shownParts(images) {
  return images.flatMap((image) => [{ type: "text", text: `[${image.src}, ${image.width}×${image.height} px]` },
    { type: "image_url", image_url: { url: `data:${image.mime};base64,${image.data}` } }]);
}

/** An image in a step after the one it was sent in: its src in its place. @param {import("./protocol.js").ImageRef} image */
export function altText(image) {
  return `[${image.src}]`;
}

/** The summary of a compacted conversation, as the model reads it. @param {string} summary */
export function compactionText(summary) {
  return "[Earlier conversation summary]\n\n" + summary;
}

/**
 * A message as the model reads it: what the person wrote, then one line naming the files it attached, each by the
 * path its code reads it at and its workspace's name (which reader suits which file is the tools' to say).
 * @param {import("./protocol.js").UserItem} item
 */
export function userText(item) {
  const files = item.files || [];
  if (!files.length) return item.text;
  const named = files.map((f) => `${f.path} (${size(f.size)})`);
  return `${item.text}\n\n[Attached files: ${named.join("; ")}]`;
}

/** @param {number} n bytes */
function size(n) {
  for (const [unit, step] of /** @type {const} */ ([["MiB", 1024 * 1024], ["KiB", 1024]])) {
    if (n >= step) return `${(n / step).toFixed(1).replace(/\.0$/, "")} ${unit}`;
  }
  return `${n} bytes`;
}

/** Reads one streamed answer: push each event's data, get its events (ModelEvent) back, and the whole step at the end. */
export class AnswerReader {
  /** @type {StepResult} */
  result = { text: "", thinking: "", tool_calls: [], finish: null, usage: null, done: false };
  /** @type {Map<number, RawToolCall>} */
  #calls = new Map();
  #callPrefix;

  /** @param {string} callPrefix makes up ids for calls an API sends without one: unique in the session */
  constructor(callPrefix) {
    this.#callPrefix = callPrefix;
  }

  /**
   * @param {string} data one Server-Sent Event's data
   * @returns {ModelEvent[]}
   */
  push(data) {
    if (this.result.done) return [];
    if (data === "[DONE]") {
      if (!this.result.finish) throw new ModelError("bad_response", "The model ended its answer without saying why.", true);
      this.result.done = true;
      return [];
    }
    let piece;
    try {
      piece = JSON.parse(data);
    } catch {
      throw new ModelError("bad_response", "The model sent something that is not JSON.", true, data);
    }
    if (!piece || typeof piece !== "object") throw new ModelError("bad_response", "The model sent an empty piece.", true, data);
    if (piece.error) throw apiError({ status: 200, body: data, inStream: true });
    /** @type {ModelEvent[]} */
    const events = [];
    const usage = piece.usage;
    if (usage && typeof usage === "object") {
      this.result.usage = { input_tokens: Number(usage.prompt_tokens) || 0, output_tokens: Number(usage.completion_tokens) || 0 };
      events.push({ type: "usage", ...this.result.usage });
    }
    const choice = Array.isArray(piece.choices) ? piece.choices.find((c) => (c?.index ?? 0) === 0) : null;
    if (!choice) return events;
    const delta = choice.delta || {};
    const thinking = (typeof delta.reasoning === "string" && delta.reasoning)
      || (typeof delta.reasoning_content === "string" && delta.reasoning_content) || "";
    if (thinking) {
      this.result.thinking += thinking;
      events.push({ type: "thinking_delta", text: thinking });
    }
    if (typeof delta.content === "string" && delta.content) {
      this.result.text += delta.content;
      events.push({ type: "text_delta", text: delta.content });
    }
    // The older single-call form (function_call) is one call at index 0.
    const parts = Array.isArray(delta.tool_calls) ? delta.tool_calls
      : delta.function_call && typeof delta.function_call === "object" ? [{ index: 0, function: delta.function_call }] : [];
    for (const part of parts) {
      const index = Number.isInteger(part?.index) ? part.index : this.#calls.size;
      let call = this.#calls.get(index);
      if (!call) {
        const name = part?.function?.name;
        if (typeof name !== "string" || !name) throw new ModelError("bad_response", "The model began a tool call without a name.", true);
        call = { id: typeof part.id === "string" && part.id ? part.id : `${this.#callPrefix}_${index + 1}`, name, arguments: "" };
        this.#calls.set(index, call);
        this.result.tool_calls.push(call);
        events.push({ type: "tool_call_start", call_id: call.id, name });
      }
      const more = part?.function?.arguments;
      if (typeof more === "string" && more) {
        call.arguments += more;
        events.push({ type: "tool_call_delta", call_id: call.id, text: more });
      }
    }
    if (choice.finish_reason) {
      const finish = Object.hasOwn(FINISH, choice.finish_reason) ? FINISH[choice.finish_reason] : null;
      if (!finish) throw new ModelError("bad_response", `The model ended its answer for a reason not known here (${choice.finish_reason}).`, true);
      if (finish === "tool_calls" && !this.result.tool_calls.length) {
        throw new ModelError("bad_response", "The model said it called tools, but sent no call.", true);
      }
      this.result.finish = finish;
      events.push({ type: "finish", reason: this.result.finish });
    }
    return events;
  }
}

/**
 * An error answer from the model's API, or from the relay on the way to it, as it came: nothing is read into it and
 * nothing is done because of it. The message is the HTTP status and the answer's own words (the relay's: its words),
 * found where the answer has them, in whatever shape it comes (OpenAI's {"error": {"message"}}, {"error": "…"},
 * FastAPI's {"detail": "…"} or [{"loc", "msg"}], {"message"}, {"errors": […]}, RFC 9457's {"title", "detail"}, a text
 * or an HTML page). answer is the whole answer, exactly as it came, for the person to unfold. Every such error can be
 * tried again (the person may have changed the model's settings meanwhile).
 * @param {{status: number, statusText?: string, body: string, fromApi?: boolean, inStream?: boolean, within?: string}} input
 *   body: the answer's text (in a stream: the event's data); fromApi false: the relay answered
 *   (server/relays/model.mjs), not the model's API; inStream: an error the API sent inside its streamed answer;
 *   within: where in the JSON its words are, when not at its top (a Responses event: "response")
 */
export function apiError({ status, statusText = "", body, fromApi = true, inStream = false, within = "" }) {
  /** @type {any} */
  let json;
  if (body.trim()) {
    try {
      json = JSON.parse(body);
    } catch { /* a text or a page */ }
  }
  let words = clip(json === undefined ? plainWords(body) : wordsIn(within ? json?.[within] : json), 600);
  const phrase = `${status}${statusText ? ` ${statusText}` : ""}`;
  if (words === statusText || words === phrase) words = ""; // a page that only repeats the status (nginx's "502 Bad Gateway")
  // the relay's own answers are its words alone ("Could not reach host (ECONNREFUSED)."); the API's: status and words
  const message = inStream ? `Error: ${words || "(no words)"}` : !fromApi && words ? words : `${phrase}${words ? `: ${words}` : ""}`;
  return new ModelError("api", message, true, body);
}

/** @param {string} text @param {number} most */
const clip = (text, most) => (text.length > most ? `${text.slice(0, most)}…` : text);

/** An answer's own words, from JSON in whatever shape it has them ("" if it has none). @param {unknown} value */
function wordsIn(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return depth ? String(value) : "";
  if (Array.isArray(value)) return [...new Set(value.map((one) => wordsIn(one, depth + 1)).filter(Boolean))].join("; ");
  if (typeof value !== "object") return "";
  const o = /** @type {Record<string, unknown>} */ (value);
  if (typeof o.msg === "string") return Array.isArray(o.loc) ? `${o.loc.join(".")}: ${o.msg.trim()}` : o.msg.trim();
  if (typeof o.title === "string" && typeof o.detail === "string") return `${o.title.trim()}: ${o.detail.trim()}`;
  for (const key of ["error", "detail", "message", "errors", "error_description", "error_message"]) {
    const found = wordsIn(o[key], depth + 1);
    if (found) return found;
  }
  return "";
}

/** A text answer's words; of an HTML page, its title, else its text. @param {string} text */
function plainWords(text) {
  if (/<(!doctype|html|head|body)\b/i.test(text)) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.trim();
    if (title) return title;
    text = text.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ");
  }
  return text.replace(/\s+/g, " ").trim();
}
