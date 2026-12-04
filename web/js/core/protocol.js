// @ts-check
/**
 * The shapes of a session as this page keeps it (runtime/store.js) and draws it (core/session.js).
 *
 * @typedef {{id: string, title: string, created_at: number, updated_at: number}} Session
 *   a session in the list: times in seconds
 * @typedef {{path: string}} FileEntry   a file of a session, as the sandbox lists it
 * @typedef {{wid: string, workspace: string, path: string, size: number, sha256?: string}} AttachedFile
 *   a file as a message named it: its path in the session and its size (wid and workspace are empty here)
 * @typedef {{id: string, name: string, input: Record<string, unknown>}} ToolCall
 * @typedef {{id: string, label: string, src: string, mime: string, data: string, width: number, height: number}} ImageRef
 *   an image the model sees (base64 data) in the step after it came, then its src in its place (core/openai.js);
 *   src: where it came from in the session's files ("plan.pdf#page=2&box=…", "photo.jpg")
 * @typedef {{id: string, type: "user", text: string, files?: AttachedFile[], images?: ImageRef[]}} UserItem
 * @typedef {{id: string, type: "assistant", model_id: string, text: string, thinking: string,
 *            tool_calls: ToolCall[], status: "complete" | "cancelled", api_items?: object[], stats?: Stats}} AssistantItem
 *   api_items: what a model on the Responses API sends to have back (its encrypted thinking; core/responses.js)
 * @typedef {{at: number, ms: number, first_ms?: number, input_tokens?: number, output_tokens?: number}} Stats
 *   a step's or a tool call's: when it began (ms since 1970), how long it took, until the model's first output, and
 *   the tokens the API counted (as it reported them); kept for the session's export, never sent
 * @typedef {{id: string, type: "tool_result", call_id: string, content: string, is_error: boolean,
 *            display?: unknown, images?: ImageRef[], stats?: Stats}} ToolResultItem
 *   content: what the model gets; display: what the call's card shows, if more than that; images: what the call
 *   showed the model (view_image)
 * @typedef {{id: string, type: "compaction", summary: string, tokens_before?: number, auto?: boolean,
 *            keep?: string}} CompactionItem
 *   the conversation before it, summarized: the model gets the summary in place of everything before it; keep: the
 *   id of the person's message that had no answer yet, which the model gets after the summary as it was written
 * @typedef {{id: string, type: "note", text: string, label?: string}} NoteItem   what the agent is told
 *   (runtime/state.js): the session's settings and what the user changed, as a user message that starts with
 *   "[Environment]"; label: the same in a few words, shown to the person ("Allowed example.org")
 * @typedef {UserItem | AssistantItem | ToolResultItem | CompactionItem | NoteItem} Item
 * @typedef {{type: "turn", id: string, by?: string, at?: number, model: string, status: "done" | "stopped" | "failed",
 *            items: Item[], usage?: {input_tokens: number, output_tokens: number} | null,
 *            error?: {code: string, message: string, retryable: boolean, answer?: string} | null}} Turn
 *   One turn of a session: from a message (or Continue) until the model answers, is stopped, or fails. by and at
 *   are stamped by the server.
 */

export {};
