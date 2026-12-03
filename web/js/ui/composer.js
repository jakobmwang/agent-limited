// @ts-check
/**
 * Where the user writes. Enter sends, Shift+Enter starts a new line, and Enter while an input method is
 * composing (Japanese, Chinese, …) belongs to the input method. While a reply is being written, Send becomes
 * Stop (Escape, anywhere on the page, stops too: see app.js). The text is kept as a draft until the server has
 * the message; the app clears it then.
 *
 * The box has the text on top and a bar under it: the paperclip on the left; on the right what the page adds
 * (addControl: the model menu), Stop and Send.
 *
 * Files are attached with the paperclip, by pasting files (not text that comes with a picture of itself, as
 * spreadsheet cells do), or by dropping them on the chat (app.js). Each shows as a chip under the box while it is
 * read in; Send waits until every chip is ready or removed.
 *
 * @typedef {{key: string, name: string, size: number, state: "uploading" | "ready" | "failed", error?: string}} Chip
 */

import { el, icon } from "./dom.js";
import { text } from "./strings.js";

export class ComposerView {
  /**
   * @param {{onSend: (text: string) => Promise<unknown>, onStop: () => void, onDraft: (text: string) => void,
   *          onFiles: (files: File[]) => void, onRemoveChip: (key: string) => void, onSendNow: () => void,
   *          maxChars: number, signal: AbortSignal}} options
   *   signal: ends the listener on the visual viewport when the app closes; onSendNow: Ctrl+Enter while the agent
   *   works (what is written goes into the queue first): the agent stops and the queue is sent now
   */
  constructor({ onSend, onStop, onDraft, onFiles, onRemoveChip, onSendNow, maxChars, signal }) {
    this.onSend = onSend;
    this.onSendNow = onSendNow;
    this.onStop = onStop;
    this.onDraft = onDraft;
    this.onFiles = onFiles;
    this.onRemoveChip = onRemoveChip;
    /** @type {Chip[]} */
    this.chips = [];
    this.pending = false; // the draft's saved files are being matched with the chat's: Send waits
    this.running = false;
    this.stopping = false;
    this.sending = false;
    this.sends = 0;
    this.input = /** @type {HTMLTextAreaElement} */ (el("textarea", {
      id: "message", rows: "1", placeholder: text.messagePlaceholder, "aria-label": text.messageLabel,
      maxlength: String(maxChars), autocomplete: "off", spellcheck: "true",
    }));
    this.button = /** @type {HTMLButtonElement} */ (el("button", { type: "submit", class: "send" }));
    // While the agent works and a message is being written (Send queues it), Stop stays at hand beside it.
    this.stopButton = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "composer-stop",
      "aria-label": text.stop, title: text.stop }, icon("stop")));
    this.stopButton.hidden = true;
    this.stopButton.addEventListener("click", () => this.onStop());
    this.picker = /** @type {HTMLInputElement} */ (el("input", { type: "file", multiple: true, hidden: true,
      tabindex: "-1", "aria-hidden": "true" }));
    this.attach = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "attach",
      "aria-label": text.attachFiles, title: text.attachFiles }, icon("attach")));
    this.chipList = el("ul", { class: "composer-chips", "aria-label": text.attachedFiles });
    this.chipList.hidden = true;
    this.controls = el("div", { class: "composer-controls" });
    this.element = el("form", { class: "composer", "aria-label": text.messageLabel },
      el("div", { class: "composer-box" }, this.input,
        el("div", { class: "composer-bar" }, this.attach, this.controls, this.stopButton, this.button)),
      this.chipList, this.picker);
    this.attach.addEventListener("click", () => this.picker.click());
    this.picker.addEventListener("change", () => {
      const files = [...(this.picker.files ?? [])];
      this.picker.value = ""; // the same file can be chosen again
      if (files.length) this.onFiles(files);
    });
    // Files pasted on their own are attached; text is pasted as text, even when a picture of it comes along.
    this.input.addEventListener("paste", (event) => {
      const data = event.clipboardData;
      if (!data || !data.files.length || data.getData("text/plain")) return;
      event.preventDefault();
      this.onFiles([...data.files]);
    });
    this.input.addEventListener("input", () => {
      this.#grow();
      this.onDraft(this.input.value);
      this.#drawButton();
    });
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing && this.running) {
        event.preventDefault(); // send now: what is written joins the queue, and the queue goes at once
        if (this.input.value.trim() || this.#ready()) void this.#send().then(() => this.onSendNow());
        else this.onSendNow();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (this.running && !this.input.value.trim()) return; // Enter on an empty box never stops the agent: Stop does
        this.element.requestSubmit(); // while a reply is written, the app puts the message in the queue
      }
    });
    // An on-screen keyboard shrinks the visible area: keep the box within what is left.
    window.visualViewport?.addEventListener("resize", () => this.#grow(), { signal });
    this.element.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.running && !this.input.value.trim()) this.onStop();
      else void this.#send();
    });
    this.#drawButton();
  }

  /** @param {string} value */
  setText(value) {
    this.input.value = value;
    this.#grow();
    this.#drawButton();
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  /**
   * @param {{running: boolean, stopping: boolean, disabled: boolean}} state
   */
  update({ running, stopping, disabled }) {
    this.running = running;
    this.stopping = stopping;
    this.input.disabled = disabled;
    this.attach.disabled = disabled;
    this.#drawButton();
  }

  /** Put a control in the bar, left of Stop and Send (the model menu). @param {HTMLElement} control */
  addControl(control) {
    this.controls.append(control);
  }

  /** Show the files attached so far. @param {Chip[]} chips */
  setChips(chips) {
    this.chips = chips;
    this.chipList.hidden = !chips.length;
    this.chipList.replaceChildren(...chips.map((chip) => {
      const remove = el("button", { type: "button", class: "chip-remove", "aria-label": text.removeFile(chip.name),
        title: text.removeFile(chip.name) }, icon("close"));
      remove.addEventListener("click", () => this.onRemoveChip(chip.key));
      const status = chip.state === "uploading" ? text.uploading : chip.state === "failed" ? chip.error || text.uploadFailed
        : text.size(chip.size);
      return el("li", { class: `file-chip is-${chip.state}`, "data-key": chip.key }, icon("file"),
        el("span", { class: "file-chip-name" }, chip.name),
        el("span", { class: "file-chip-size", role: chip.state === "failed" ? "alert" : undefined }, status), remove);
    }));
    this.#drawButton();
  }

  async #send() {
    const message = this.input.value;
    if ((!message.trim() && !this.#ready()) || this.sending || this.#waiting()) return; // files alone may be sent
    this.sending = true;
    const mine = ++this.sends;
    this.#drawButton();
    try {
      await this.onSend(message);
    } finally {
      if (mine === this.sends) { // not a send from a chat that was left meanwhile (reset)
        this.sending = false;
        this.#drawButton();
      }
    }
  }

  /**
   * The server has the message: clear it, unless the person has started writing something else meanwhile.
   * @param {string} message
   */
  sent(message) {
    if (this.input.value === message) this.setText("");
  }

  /** A new chat was opened: whatever send was under way belongs to the old one. */
  reset() {
    this.sends++;
    this.sending = false;
    this.#drawButton();
  }

  /** The draft's saved files are (or are no longer) being found again in the chat. @param {boolean} pending */
  setPending(pending) {
    this.pending = pending;
    this.#drawButton();
  }

  /** Whether files are attached and ready (they may be sent without words). */
  #ready() {
    return this.chips.some((chip) => chip.state === "ready");
  }

  /** Whether a file is still uploading, failed and not yet removed, or still being found again: Send waits. */
  #waiting() {
    return this.pending || this.chips.some((chip) => chip.state !== "ready");
  }

  #drawButton() {
    const stop = this.running && !this.input.value.trim();
    const waiting = !stop && this.#waiting();
    const label = stop ? (this.stopping ? text.stopping : text.stop) : waiting ? text.sendWaits
      : this.running ? "Add to the queue (sent when the agent is done)" : text.send;
    this.button.replaceChildren(icon(stop ? "stop" : "send"));
    this.button.setAttribute("aria-label", label);
    this.button.title = label;
    this.button.classList.toggle("is-stop", stop);
    this.button.disabled = stop ? this.stopping
      : this.sending || waiting || (!this.input.value.trim() && !this.#ready()) || this.input.disabled;
    this.button.classList.toggle("is-queue", this.running && !stop);
    this.stopButton.hidden = !(this.running && !stop);
    this.stopButton.disabled = this.stopping;
  }

  /** Grow with the text up to eight lines, and never past 40% of what is visible (an open keyboard counts). */
  #grow() {
    // CSSOM (not a style attribute), which the page's Content-Security-Policy allows.
    const line = parseFloat(getComputedStyle(this.input).lineHeight) || 24;
    const visible = window.visualViewport?.height ?? window.innerHeight;
    const cap = Math.max(line * 2, Math.min(line * 8 + 12, visible * 0.4));
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, cap)}px`;
    this.input.style.overflowY = this.input.scrollHeight > cap ? "auto" : "hidden";
  }
}
