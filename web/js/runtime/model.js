// @ts-check
/**
 * One step of a model, called from the browser: the request goes through the model relay, the
 * answer streams back and comes out as events (ModelEvent) while it arrives, then the whole step. Stop is the caller's
 * AbortSignal: aborting ends the stream here and the relay ends the call to the model API with it.
 *
 * What can go wrong, and how it surfaces (nothing is read into an answer, and nothing is changed because of it):
 * - the model API, or the relay on the way to it, answers with an error: core/openai.js apiError, with the whole answer;
 * - the API sends an error after its answer began: the same, after the events that did arrive;
 * - the stream ends without "[DONE]" (connection lost, the API went away): ModelError "interrupted".
 *
 * @typedef {import("../core/openai.js").ModelEvent} ModelEvent
 * @typedef {import("../core/openai.js").StepResult} StepResult
 */
import { AnswerReader, ModelError, apiError } from "../core/openai.js";
import { ResponsesReader, toResponses } from "../core/responses.js";
import { SseParser } from "../core/sse.js";
import { modelKey } from "./connection.js";

/** The model API every call goes to: the connection the person chose (runtime/connection.js). */
/** @type {import("./connection.js").Connection | null} */
let target = null;

/** @param {import("./connection.js").Connection} connection */
export function setConnection(connection) {
  target = connection;
}

/**
 * @param {{api: import("./api.js").ApiClient, modelId: string, request: object, callPrefix: string,
 *          signal?: AbortSignal, onEvent?: (event: ModelEvent) => void}} input
 *   request: from core/openai.js buildRequest; callPrefix: for ids of calls an API sends without one
 * @returns {Promise<StepResult>}
 */
export async function runModelStep({ request, callPrefix, signal, onEvent = () => {} }) {
  const connection = target;
  if (!connection || (!connection.url && !connection.preset)) {
    throw new ModelError("auth", "No model is connected: connect one (the model menu beside the message box).", false);
  }
  const key = await modelKey(connection); // asked for, if this page does not have it
  signal?.throwIfAborted();
  if (connection.keyed && !connection.preset && !key) {
    throw new ModelError("auth", `The key for ${connection.name} was not given. Send again to be asked for it.`, true);
  }
  // a model whose API takes tools only on its Responses API (connection.api): the request in that form
  const responses = connection.api === "responses";
  const response = await fetch(new URL(responses ? "../../api/model/responses" : "../../api/model", import.meta.url), {
    method: "POST", signal, body: JSON.stringify(responses ? toResponses(request) : request),
    headers: { "content-type": "application/json", ...(connection.preset ? { "x-model-preset": connection.preset }
      : { "x-model-url": connection.url, ...(key ? { authorization: `Bearer ${key}` } : {}) }) },
  });
  /** The answer as text; Stop while it is read stays Stop. */
  const text = () => response.text().catch((error) => {
    if (signal?.aborted) throw error;
    return "";
  });
  if (!response.ok) {
    throw apiError({ status: response.status, statusText: response.statusText, body: await text(),
      fromApi: !response.headers.get("x-relay-error") });
  }
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "text/event-stream") {
    // not a stream: shown as it came (some servers answer a failure with 200 and a JSON error)
    const body = await text();
    throw apiError({ status: response.status, statusText: response.statusText, body });
  }
  if (!response.body) throw new ModelError("bad_response", "The model sent no answer.", true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const answer = responses ? new ResponsesReader(callPrefix) : new AnswerReader(callPrefix);
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ModelError("interrupted", "The connection was lost before the model finished.", true);
      }
      if (chunk.done) break;
      for (const data of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        for (const event of answer.push(data)) {
          onEvent(event);
          signal?.throwIfAborted(); // Stop in the middle of a piece: nothing after it counts
        }
      }
      if (answer.result.done) break;
    }
    for (const data of parser.push(decoder.decode())) {
      for (const event of answer.push(data)) {
        onEvent(event);
        signal?.throwIfAborted();
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  signal?.throwIfAborted();
  if (!answer.result.done) {
    throw new ModelError("interrupted", "The model's answer was cut off before it finished.", true);
  }
  return answer.result;
}
