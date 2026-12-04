// @ts-check
/**
 * The agent loop: one turn of a session, in the browser. The model writes a step; if it calls tools, they run here,
 * their results go back to it, and it writes the next step; until it answers without tools, Stop, a failure, or
 * MAX_STEPS. No DOM and no network: the caller passes the model step, the tools and listeners, and saves the turn.
 *
 * Every call is checked against the tools this session offers before it runs (core/tools.js); one that does not fit
 * never runs, and the model gets the reason as its result, to fix its call. Calls run one after another (they share
 * the locked frames, and a later call may build on what an earlier one printed).
 *
 * Stop ends the step being written (what it wrote so far is kept, marked cancelled) or the tool running (its
 * result is not kept; calls without a result are what Continue runs).
 *
 * Tools run only for a step that ended to call them (or simply ended): a step cut off at the model's output limit,
 * or stopped by its service, may hold a call that is not what the model meant, so none of its calls run, and the
 * turn ends saying why.
 *
 * @typedef {import("./protocol.js").Item} Item
 * @typedef {import("./protocol.js").AssistantItem} AssistantItem
 * @typedef {import("./protocol.js").ToolResultItem} ToolResultItem
 * @typedef {import("./openai.js").ModelEvent} ModelEvent
 * @typedef {import("./openai.js").StepResult} StepResult
 * @typedef {import("./tools.js").ToolOffer} ToolOffer
 * @typedef {{call_id: string, name: string, input: Record<string, unknown>}} Call
 * @typedef {(call: Call, signal: AbortSignal | undefined) => Promise<{content: string, is_error?: boolean,
 *            display?: unknown, images?: import("./protocol.js").ImageRef[]}>} ToolRunner
 * @typedef {(callId: string, phase: "queued" | "running" | "done", result?: ToolResultItem) => void} ToolListener
 * @typedef {(items: Item[], signal: AbortSignal | undefined, onEvent: (event: ModelEvent) => void) =>
 *            Promise<StepResult>} ModelStep
 * @typedef {{status: "done" | "stopped" | "failed", items: Item[],
 *            usage: {input_tokens: number, output_tokens: number} | null,
 *            error: {code: string, message: string, retryable: boolean, answer?: string} | null}} TurnResult
 */
import { checkCall } from "./tools.js";

export const MAX_STEPS = 60; // model steps in one turn before the loop hands back (Continue goes on): building and testing takes many
const CUT_OFF = Object.freeze({ code: "max_tokens", message: "The model reached the most it may write in one answer.",
  retryable: true });
const REFUSED = Object.freeze({ code: "refusal", message: "The model's service stopped the answer.", retryable: false });

/**
 * @param {{history: Item[], start: Item[], step: ModelStep, tools: Map<string, ToolRunner>, offered: () => ToolOffer[],
 *          modelId: () => string, newId: () => string, signal?: AbortSignal, onEvent?: (event: ModelEvent) => void,
 *          onStepStart?: () => void, onStepEnd?: (item: AssistantItem) => void, onTool?: ToolListener,
 *          onFailure?: (error: {code: string, message: string, retryable: boolean, answer?: string}) => void,
 *          prepare?: (items: Item[], signal: AbortSignal | undefined) => Promise<Item | null | (Item | null)[]>,
 *          onItem?: (item: Item) => void, onUsage?: (usage: {input_tokens: number, output_tokens: number}) => void}} options
 *   history: the saved items before this turn; start: what begins it (the person's message, or the results of
 *   calls Continue ran); offered, modelId: the tools offered and the model, asked at each step (they may change); prepare: runs before each step, and may add an item to the turn (a compaction), which
 *   onItem is told of
 * @returns {Promise<TurnResult>}
 */
export async function runTurn({ history, start, step, tools, offered, modelId, newId, signal, onEvent = () => {},
  onStepStart = () => {}, onStepEnd = () => {}, onTool = () => {}, onFailure = () => {}, prepare, onItem = () => {}, onUsage = () => {} }) {
  /** @type {Item[]} */
  const items = [...start];
  /** @type {{input_tokens: number, output_tokens: number} | null} */
  let usage = null;
  for (let count = 1; ; count++) {
    if (prepare) {
      try {
        // a compaction, and what the agent is told before the step (runtime/state.js)
        for (const added of [await prepare([...history, ...items], signal)].flat()) {
          if (!added) continue;
          items.push(added);
          onItem(added);
        }
      } catch (error) {
        if (signal?.aborted) return { status: "stopped", items, usage, error: null };
        const failure = describe(error);
        onFailure(failure);
        return { status: "failed", items, usage, error: failure };
      }
    }
    onStepStart();
    const model = modelId();
    const offer = offered();
    const partial = { text: "", thinking: "" };
    // when the step began, and how long until the model's first word, thought or call and until its end (ms)
    const at = Date.now();
    let first = 0;
    const timing = () => ({ at, ...(first ? { first_ms: first - at } : {}), ms: Date.now() - at });
    /** @type {StepResult} */
    let result;
    try {
      result = await step([...history, ...items], signal, (event) => {
        if (!first && /delta|start/.test(event.type)) first = Date.now();
        if (event.type === "text_delta") partial.text += event.text;
        if (event.type === "thinking_delta") partial.thinking += event.text;
        onEvent(event);
      });
    } catch (error) {
      if (signal?.aborted) {
        /** @type {AssistantItem} */
        const stopped = { id: newId(), type: "assistant", model_id: model, text: partial.text, thinking: partial.thinking,
          tool_calls: [], status: "cancelled", stats: timing() };
        onStepEnd(stopped);
        if (stopped.text || stopped.thinking) items.push(stopped);
        return { status: "stopped", items, usage, error: null };
      }
      const failure = describe(error);
      // What the model wrote before the failure stays, marked as cut off.
      if (partial.text || partial.thinking) {
        /** @type {AssistantItem} */
        const cut = { id: newId(), type: "assistant", model_id: model, text: partial.text, thinking: partial.thinking,
          tool_calls: [], status: "cancelled", stats: timing() };
        onStepEnd(cut);
        items.push(cut);
      }
      onFailure(failure);
      return { status: "failed", items, usage, error: failure };
    }
    if (result.usage) {
      usage = { input_tokens: (usage?.input_tokens ?? 0) + result.usage.input_tokens,
        output_tokens: (usage?.output_tokens ?? 0) + result.usage.output_tokens };
      onUsage(result.usage);
    }
    /** @type {AssistantItem} */
    const reply = { id: newId(), type: "assistant", model_id: model, text: result.text, thinking: result.thinking,
      tool_calls: [], status: "complete", ...(result.api_items?.length ? { api_items: result.api_items } : {}),
      stats: { ...timing(), ...(result.usage ? { input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens } : {}) } };
    const cut = result.finish === "max_tokens" ? CUT_OFF : result.finish === "refusal" ? REFUSED : null;
    /** @type {Call[]} */
    const calls = [];
    /** @type {ToolResultItem[]} */
    const refused = [];
    for (const raw of cut ? [] : result.tool_calls) {
      const { input, problem } = checkCall(offer, raw.name, raw.arguments);
      reply.tool_calls.push({ id: raw.id, name: raw.name, input: input ?? {} });
      if (problem) refused.push({ id: newId(), type: "tool_result", call_id: raw.id, content: problem, is_error: true });
      else calls.push({ call_id: raw.id, name: raw.name, input: /** @type {Record<string, unknown>} */ (input) });
    }
    items.push(reply);
    onStepEnd(reply);
    if (cut) {
      onFailure(cut);
      return { status: "failed", items, usage, error: cut };
    }
    for (const answer of refused) onTool(answer.call_id, "done", answer);
    items.push(...refused);
    if (!reply.tool_calls.length) return { status: "done", items, usage, error: null };
    try {
      await runTools(tools, calls, signal, onTool, newId, items); // each result joins the turn as it finishes
    } catch (error) {
      if (!signal?.aborted) throw error;
      return { status: "stopped", items, usage, error: null };
    }
    if (count >= MAX_STEPS) return { status: "stopped", items, usage, error: null };
  }
}

/**
 * Run tool calls one after another, saying when each starts and ends, and adding each result to `into` as it
 * finishes. Stop (the signal) ends the one running and skips the rest; the results that finished are kept.
 * @param {Map<string, ToolRunner>} tools
 * @param {Call[]} calls
 * @param {AbortSignal | undefined} signal
 * @param {ToolListener} onTool
 * @param {() => string} newId
 * @param {Item[]} into
 */
export async function runTools(tools, calls, signal, onTool, newId, into) {
  for (const call of calls) onTool(call.call_id, "queued");
  for (const call of calls) {
    signal?.throwIfAborted();
    onTool(call.call_id, "running");
    const result = await runTool(tools, call, signal, newId);
    onTool(call.call_id, "done", result);
    into.push(result);
  }
}

/**
 * @param {Map<string, ToolRunner>} tools
 * @param {Call} call
 * @param {AbortSignal | undefined} signal
 * @param {() => string} newId
 * @returns {Promise<ToolResultItem>}
 */
async function runTool(tools, call, signal, newId) {
  const run = tools.get(call.name);
  const base = { id: newId(), type: /** @type {const} */ ("tool_result"), call_id: call.call_id };
  if (!run) return { ...base, content: `The tool ${call.name} is not available here.`, is_error: true };
  const at = Date.now();
  try {
    const result = await run(call, signal);
    return { ...base, content: result.content, is_error: Boolean(result.is_error),
      ...(result.display !== undefined ? { display: result.display } : {}),
      ...(result.images?.length ? { images: result.images } : {}), stats: { at, ms: Date.now() - at } };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, content: `The tool failed: ${message}`, is_error: true, stats: { at, ms: Date.now() - at } };
  }
}

/**
 * A failure as the session says it: the model's own errors (core/openai.js) keep their code, and the whole answer of an
 * API that answered with one (answer); anything else is a lost connection.
 * @param {unknown} error
 * @returns {{code: string, message: string, retryable: boolean, answer?: string}}
 */
function describe(error) {
  const known = /** @type {{code?: unknown, message?: unknown, retryable?: unknown, answer?: unknown}} */ (error);
  if (error instanceof Error && typeof known.code === "string") {
    return { code: known.code, message: error.message, retryable: Boolean(known.retryable),
      ...(typeof known.answer === "string" && known.answer ? { answer: known.answer } : {}) };
  }
  return { code: "interrupted", message: "The connection was lost before the model finished.", retryable: true };
}
