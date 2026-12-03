// @ts-check
/**
 * OpenAI's Responses API (POST <address>/responses), for a model the person set to it (Advanced › API in the model's
 * form): newer OpenAI models on Chat Completions refuse function tools together with thinking.
 * Every request is built as Chat Completions (core/openai.js); for such a model the request is turned into
 * a Responses one here, and the streamed answer read back into the same events and step (core/openai.js AnswerReader).
 * No DOM and no network.
 *
 * The model's thinking goes back to it: nothing is kept at the API (store: false), so the API sends its thinking
 * encrypted with each answer (include: reasoning.encrypted_content), it is kept with the step
 * (AssistantItem.api_items), and sends it back before that step's calls, to the same model only.
 * What the person sees of the thinking is the API's summary of it (reasoning.summary: auto).
 *
 * @typedef {import("./openai.js").ModelEvent} ModelEvent
 * @typedef {import("./openai.js").StepResult} StepResult
 * @typedef {import("./openai.js").RawToolCall} RawToolCall
 */
import { ModelError, apiError } from "./openai.js";

/**
 * A Chat Completions request (core/openai.js buildRequest, with the effort set) as a Responses request. Fields it
 * does not know (the effort's, as the person named it) go as they are; reasoning gets summary: auto added.
 * max_tokens is left out: there the limit counts the model's thinking too, and a limit sized for a short answer
 * (a title) would cut the thinking off before the answer.
 * @param {any} request
 */
export function toResponses(request) {
  const { model, messages = [], tools = [], stream: _stream, stream_options: _options, max_tokens: _max,
    reasoning, ...rest } = request;
  /** @type {string[]} */
  const instructions = [];
  /** @type {any[]} */
  const input = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") instructions.push(textOf(message.content));
    else if (message.role === "user") input.push({ role: "user", content: userContent(message.content) });
    else if (message.role === "assistant") {
      /** @type {any[]} */
      const kept = Array.isArray(message.api_items) ? message.api_items : [];
      const text = textOf(message.content);
      // its thinking, before what came of it (never alone: the API refuses thinking without what followed it)
      if (text || message.tool_calls?.length) input.push(...kept.filter((item) => item?.type === "reasoning"));
      if (text) input.push({ role: "assistant", content: text });
      for (const call of message.tool_calls ?? []) {
        const id = kept.find((item) => item?.type === "function_call" && item.call_id === call.id)?.id;
        input.push({ type: "function_call", ...(id ? { id } : {}), call_id: call.id, name: call.function.name,
          arguments: call.function.arguments });
      }
    } else if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: textOf(message.content) });
    }
  }
  return {
    model,
    ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}),
    input,
    // strict: false, as on Chat Completions (the Responses API makes functions strict unless told)
    ...(tools.length ? { tools: tools.map((/** @type {any} */ tool) => ({ type: "function", name: tool.function.name,
      description: tool.function.description, parameters: tool.function.parameters, strict: false })) } : {}),
    reasoning: { ...(reasoning ?? {}), summary: "auto" },
    store: false,
    include: ["reasoning.encrypted_content"],
    stream: true,
    ...rest,
  };
}

/** A message's content as text. @param {unknown} content */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text").map((part) => part.text).join("\n\n");
}

/** A user message's content: text, or text and images. @param {unknown} content */
function userContent(content) {
  if (!Array.isArray(content)) return textOf(content);
  return content.map((part) => part?.type === "image_url"
    ? { type: "input_image", image_url: part.image_url?.url ?? part.image_url, detail: part.image_url?.detail ?? "auto" }
    : { type: "input_text", text: String(part?.text ?? "") });
}

/** Reads one streamed Responses answer: the same events and step as core/openai.js AnswerReader. */
export class ResponsesReader {
  /** @type {StepResult} */
  result = { text: "", thinking: "", tool_calls: [], finish: null, usage: null, done: false, api_items: [] };
  /** the calls by the API's item id: the arguments arrive by it @type {Map<string, RawToolCall>} */
  #calls = new Map();
  #callPrefix;
  #refused = false;

  /** @param {string} callPrefix makes up ids for calls the API sends without one */
  constructor(callPrefix) {
    this.#callPrefix = callPrefix;
  }

  /**
   * @param {string} data one Server-Sent Event's data
   * @returns {ModelEvent[]}
   */
  push(data) {
    if (this.result.done || data === "[DONE]") return [];
    let piece;
    try {
      piece = JSON.parse(data);
    } catch {
      throw new ModelError("bad_response", "The model sent something that is not JSON.", true, data);
    }
    if (!piece || typeof piece !== "object") throw new ModelError("bad_response", "The model sent an empty piece.", true, data);
    /** @type {ModelEvent[]} */
    const events = [];
    const thinking = (/** @type {string} */ text) => {
      if (!text) return;
      this.result.thinking += text;
      events.push({ type: "thinking_delta", text });
    };
    switch (piece.type) {
      case "error":
        throw apiError({ status: 200, body: data, inStream: true });
      case "response.failed":
        throw apiError({ status: 200, body: data, inStream: true, within: "response" });
      case "response.reasoning_summary_part.added": // a new paragraph of the summary
        if (this.result.thinking && !this.result.thinking.endsWith("\n\n")) thinking("\n\n");
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": // the thinking itself, from APIs that send it (vLLM)
        thinking(typeof piece.delta === "string" ? piece.delta : "");
        break;
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof piece.delta === "string" && piece.delta) {
          if (piece.type === "response.refusal.delta") this.#refused = true;
          this.result.text += piece.delta;
          events.push({ type: "text_delta", text: piece.delta });
        }
        break;
      case "response.output_item.added":
        if (piece.item?.type === "function_call") this.#call(piece.item, events);
        break;
      case "response.function_call_arguments.delta": {
        const call = this.#calls.get(String(piece.item_id));
        if (!call) throw new ModelError("bad_response", "The model sent arguments for a call it did not begin.", true);
        if (typeof piece.delta === "string" && piece.delta) {
          call.arguments += piece.delta;
          events.push({ type: "tool_call_delta", call_id: call.id, text: piece.delta });
        }
        break;
      }
      case "response.output_item.done": {
        const item = piece.item;
        if (item?.type === "function_call") {
          const call = this.#calls.get(String(item.id)) ?? this.#call(item, events);
          // the whole arguments, if the pieces did not bring them all
          if (typeof item.arguments === "string" && item.arguments.length > call.arguments.length && item.arguments.startsWith(call.arguments)) {
            const more = item.arguments.slice(call.arguments.length);
            call.arguments = item.arguments;
            events.push({ type: "tool_call_delta", call_id: call.id, text: more });
          }
          this.result.api_items?.push({ type: "function_call", id: item.id, call_id: call.id });
        } else if (item?.type === "reasoning" && typeof item.encrypted_content === "string") {
          // kept to go back to the model (only with its encrypted content: nothing is stored at the API)
          this.result.api_items?.push({ type: "reasoning", id: item.id, summary: item.summary ?? [],
            encrypted_content: item.encrypted_content });
        }
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = piece.response ?? {};
        const usage = response.usage;
        if (usage && typeof usage === "object") {
          this.result.usage = { input_tokens: Number(usage.input_tokens) || 0, output_tokens: Number(usage.output_tokens) || 0 };
          events.push({ type: "usage", ...this.result.usage });
        }
        const reason = response.incomplete_details?.reason;
        this.result.finish = piece.type === "response.incomplete"
          ? (reason === "content_filter" ? "refusal" : "max_tokens")
          : this.#refused ? "refusal" : this.result.tool_calls.length ? "tool_calls" : "end";
        events.push({ type: "finish", reason: this.result.finish });
        this.result.done = true;
        break;
      }
      default: // the rest (created, in progress, parts begun and done) says nothing new
    }
    return events;
  }

  /** A call the API began. @param {any} item @param {ModelEvent[]} events */
  #call(item, events) {
    const name = item.name;
    if (typeof name !== "string" || !name) throw new ModelError("bad_response", "The model began a tool call without a name.", true);
    /** @type {RawToolCall} */
    const call = { id: typeof item.call_id === "string" && item.call_id ? item.call_id : `${this.#callPrefix}_${this.#calls.size + 1}`,
      name, arguments: typeof item.arguments === "string" ? item.arguments : "" };
    this.#calls.set(String(item.id ?? call.id), call);
    this.result.tool_calls.push(call);
    events.push({ type: "tool_call_start", call_id: call.id, name });
    if (call.arguments) events.push({ type: "tool_call_delta", call_id: call.id, text: call.arguments });
    return call;
  }
}
