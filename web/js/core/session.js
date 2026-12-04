// @ts-check
/**
 * What one open session looks like: built from its saved turns, then changed in place while this browser writes the
 * next turn (the reply streaming in, the tools running). No DOM and no network: the views draw this, the session
 * (runtime/session.js) feeds it.
 *
 * Streaming pieces arrive many times a second, so applyEvent changes the state in place and says whether
 * anything visible changed; the views redraw on the next animation frame.
 *
 * @typedef {import("./protocol.js").Session} Session
 * @typedef {import("./protocol.js").Turn} Turn
 * @typedef {import("./protocol.js").Item} Item
 * @typedef {import("./openai.js").ModelEvent} ModelEvent
 * @typedef {{id: string, name: string, preview: string, input: Record<string, unknown> | null,
 *            result: {content: string, isError: boolean, display?: unknown,
 *                     images?: import("./protocol.js").ImageRef[]} | null,
 *            phase?: "queued" | "running" | "stopped", received?: number, started?: number}} ToolView
 *   phase: where this browser is with running the call (until its result is there)
 * @typedef {{kind: "user", id: string, text: string, files: import("./protocol.js").AttachedFile[],
 *            images: import("./protocol.js").ImageRef[]}} UserMessage
 * @typedef {{kind: "compaction", id: string, summary: string, tokensBefore: number, auto: boolean}} CompactionMessage
 * @typedef {{kind: "assistant", id: string, text: string, thinking: string, tools: ToolView[],
 *            status: "complete" | "cancelled" | "writing"}} AssistantMessage
 * @typedef {{kind: "note", id: string, text: string, label?: string}} NoteMessage   what the agent was told
 * @typedef {UserMessage | AssistantMessage | CompactionMessage | NoteMessage} Message
 * @typedef {{kind: "failed" | "interrupted" | "stopped" | "unfinished", code: string, message: string,
 *            retryable: boolean, answer?: string}} Outcome
 * @typedef {{
 *   session: Session,
 *   items: Item[],
 *   length: number,
 *   messages: Message[],
 *   unsaved: Message[],
 *   run: {live: AssistantMessage} | null,
 *   outcome: Outcome | null,
 * }} SessionState
 *   items: every saved item, turn after turn; length: the saved transcript's length (the next save names it);
 *   unsaved: turns written here that could not be saved (the session changed elsewhere), shown after the session;
 *   run: the model step being written
 */

export const PREVIEW_CHARS = 2048; // a tool call's arguments as they stream, shown as plain text, cut here

/** @type {Outcome} stopped before the model wrote a word */
export const STOPPED_EARLY = Object.freeze({ kind: "stopped", code: "cancelled", message: "", retryable: true });
/** @type {Outcome} the model asked for tools that have not run (Continue runs them) */
export const TOOLS_STOPPED = Object.freeze({ kind: "stopped", code: "tools", message: "", retryable: true });

/**
 * @param {Session} session
 * @param {Turn[]} turns
 * @param {number} length the transcript's length these turns came to
 * @returns {SessionState}
 */
export function fromTranscript(session, turns, length) {
  const items = turns.flatMap((turn) => turn.items);
  return { session: { ...session }, items, length, messages: messagesOf(items), unsaved: [], run: null,
    outcome: outcomeOf(turns.at(-1)) };
}

/**
 * How the last saved turn ended, if not with an answer: what the session then says, and offers.
 * @param {Turn | undefined} turn
 * @returns {Outcome | null}
 */
export function outcomeOf(turn) {
  if (!turn || turn.status === "done") return null;
  if (turn.status === "failed" && turn.error) {
    return { kind: turn.error.code === "interrupted" ? "interrupted" : "failed", ...turn.error };
  }
  const items = turn.items;
  const last = items.findLast((item) => item.type === "assistant");
  const answered = new Set(items.filter((item) => item.type === "tool_result").map((item) => item.call_id));
  if (last?.type === "assistant" && last.tool_calls.some((call) => !answered.has(call.id))) return TOOLS_STOPPED;
  return STOPPED_EARLY;
}

/**
 * Saved items as messages: tool results are shown with the call they answer; a note made for the person's message
 * before it stands before that message, where the model gets it (core/openai.js).
 * @param {Item[]} items
 * @returns {Message[]}
 */
export function messagesOf(items) {
  /** @type {Message[]} */
  const messages = [];
  /** @type {Map<string, ToolView>} */
  const calls = new Map();
  items.forEach((item, i) => {
    if (item.type === "user") {
      messages.push({ kind: "user", id: item.id, text: item.text, files: item.files ?? [], images: item.images ?? [] });
    } else if (item.type === "note") {
      const note = /** @type {NoteMessage} */ ({ kind: "note", id: item.id, text: item.text, label: item.label });
      if (items[i - 1]?.type === "user" && messages.at(-1)?.kind === "user") messages.splice(-1, 0, note);
      else messages.push(note);
    } else if (item.type === "compaction") {
      messages.push({ kind: "compaction", id: item.id, summary: item.summary, tokensBefore: item.tokens_before ?? 0,
        auto: Boolean(item.auto) });
    } else if (item.type === "assistant") {
      messages.push(assistantMessage(item, calls));
    } else if (item.type === "tool_result") {
      const call = calls.get(item.call_id);
      if (call) call.result = { content: item.content, isError: item.is_error, ...(item.display ? { display: item.display } : {}),
        ...(item.images?.length ? { images: item.images } : {}) };
    }
  });
  return messages;
}

/**
 * @param {import("./protocol.js").AssistantItem} item
 * @param {Map<string, ToolView>} [calls]
 * @returns {AssistantMessage}
 */
function assistantMessage(item, calls = new Map()) {
  const tools = item.tool_calls.map((call) => {
    /** @type {ToolView} */
    const view = { id: call.id, name: call.name, preview: "", input: call.input, result: null };
    calls.set(call.id, view);
    return view;
  });
  return { kind: "assistant", id: item.id, text: item.text, thinking: item.thinking || "", tools, status: item.status };
}

/** The model begins a step: its reply is drawn as it streams. @param {SessionState} state */
export function startStep(state) {
  state.run = { live: { kind: "assistant", id: "", text: "", thinking: "", tools: [], status: "writing" } };
  state.outcome = null;
}

/**
 * Apply one event of the step being written. Returns true if anything visible changed.
 * @param {SessionState} state
 * @param {ModelEvent} event
 * @returns {boolean}
 */
export function applyEvent(state, event) {
  const live = state.run?.live;
  if (!live) return false;
  switch (event.type) {
    case "text_delta":
      live.text += event.text;
      return true;
    case "thinking_delta":
      live.thinking += event.text;
      return true;
    case "tool_call_start":
      if (!live.tools.some((t) => t.id === event.call_id)) {
        live.tools.push({ id: event.call_id, name: event.name, preview: "", input: null, result: null, started: Date.now() });
      }
      return true;
    case "tool_call_delta": {
      const tool = live.tools.find((t) => t.id === event.call_id);
      if (!tool) return false;
      tool.received = (tool.received ?? 0) + event.text.length; // how much has come, for the card's progress
      if (tool.preview.length < PREVIEW_CHARS) tool.preview = (tool.preview + event.text).slice(0, PREVIEW_CHARS);
      return true;
    }
    default:
      return false;
  }
}

/**
 * The step is over: its reply becomes a message, its tool calls with what they were given. A step stopped before
 * it wrote anything leaves no message.
 * @param {SessionState} state
 * @param {import("./protocol.js").AssistantItem} item
 */
export function endStep(state, item) {
  state.run = null;
  if (item.text || item.thinking || item.tool_calls.length) state.messages.push(assistantMessage(item));
}

/**
 * A step that failed: nothing of it is kept, and the outcome says what happened.
 * @param {SessionState} state
 * @param {{code: string, message: string, retryable: boolean, answer?: string}} error
 */
export function failStep(state, error) {
  state.run = null;
  state.outcome = { kind: error.code === "interrupted" ? "interrupted" : "failed", code: error.code,
    message: error.message, retryable: error.retryable, ...(error.answer ? { answer: error.answer } : {}) };
}

/**
 * The user's message, shown at once.
 * @param {SessionState} state
 * @param {string} id
 * @param {string} text
 * @param {import("./protocol.js").AttachedFile[]} [files] what it attaches
 * @param {import("./protocol.js").ImageRef[]} [images] the images among them, as the model sees them
 */
export function addMessage(state, id, text, files = [], images = []) {
  state.messages.push({ kind: "user", id, text, files, images });
  state.outcome = null;
}

/**
 * The calls of the last reply that have no result yet.
 * @param {SessionState} state
 * @returns {{call_id: string, name: string, input: Record<string, unknown>}[]}
 */
export function pendingCalls(state) {
  const last = state.messages.findLast((message) => message.kind === "assistant");
  if (!last || last.kind !== "assistant") return [];
  return last.tools.filter((tool) => !tool.result && tool.input)
    .map((tool) => ({ call_id: tool.id, name: tool.name, input: tool.input ?? {} }));
}

/**
 * Show where this browser is with running a call: queued, running, or finished with its result.
 * @param {SessionState} state
 * @param {string} callId
 * @param {"queued" | "running" | "done"} phase
 * @param {{content: string, is_error?: boolean, images?: import("./protocol.js").ImageRef[]}} [result]
 * @returns {boolean} whether the call is on screen
 */
export function showToolPhase(state, callId, phase, result) {
  // Only the last reply has calls to run (an earlier reply may have used the same id).
  const last = state.messages.findLast((message) => message.kind === "assistant");
  const tool = last?.kind === "assistant" ? last.tools.find((t) => t.id === callId) : undefined;
  if (!tool) return false;
  if (phase === "done") {
    delete tool.phase;
    tool.result = { content: result?.content ?? "", isError: Boolean(result?.is_error),
      ...(/** @type {any} */ (result)?.display ? { display: /** @type {any} */ (result).display } : {}),
      ...(result?.images?.length ? { images: result.images } : {}) };
  } else {
    tool.phase = phase;
  }
  return true;
}

/**
 * Stop pressed while tools ran: every call of the step without a result is shown stopped, and the session offers
 * Continue, which runs them.
 * @param {SessionState} state
 */
export function stopTools(state) {
  const last = state.messages.findLast((message) => message.kind === "assistant");
  if (last?.kind === "assistant") {
    for (const tool of last.tools) {
      if (tool.result) continue;
      tool.phase = "stopped";
    }
  }
  state.outcome = TOOLS_STOPPED;
}
