// @ts-check
/**
 * A short message ("Copied.", "web.html is shown."), read out to screen readers, gone after a moment. It shows
 * above the message box, in the middle of the session (setToastHost), or at the bottom of the screen before there is one.
 */

import { el, icon } from "./dom.js";

/** @type {HTMLElement | null} */
let host = null;
/** @type {HTMLElement | null} */
let place = null;

/** Where toasts show from now on (the element they sit just above). @param {HTMLElement} element */
export function setToastHost(element) {
  place = element;
  if (host && host.parentElement !== place) host.remove();
}

/**
 * @param {string} message
 * @param {{error?: boolean, action?: {label: string, run: () => void}}} [options] error: something did not work (said
 *   at once, and shown longer); action: a button beside the message (it stays longer)
 */
export function toast(message, { error = false, action } = {}) {
  if (!host || !host.isConnected) {
    host = el("div", { class: "toasts", role: "status", "aria-live": "polite" });
    (place?.isConnected ? place : document.body).append(host);
  }
  const button = action ? el("button", { type: "button", class: "toast-action" }, action.label) : null;
  const node = el("div", { class: `toast${error ? " toast-error" : ""}`, role: error ? "alert" : undefined },
    error ? icon("close") : null, el("span", {}, message), button);
  button?.addEventListener("click", () => {
    node.remove();
    action?.run();
  });
  host.append(node);
  setTimeout(() => {
    node.classList.add("is-leaving");
    setTimeout(() => node.remove(), 200);
  }, error ? 6000 : action ? 6000 : 2600);
}
