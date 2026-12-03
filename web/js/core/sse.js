// @ts-check
/**
 * Server-Sent Events, as model APIs stream their answers: text arrives in pieces that may split a line or an
 * event anywhere, and each complete event's data comes out once its blank line has arrived. Lines end with CRLF,
 * LF or CR; a line starting with a colon is a comment; "data:" lines of one event are joined with newlines. Only
 * the data matters here (model APIs do not use event names, ids or retry times). No DOM and no network: the
 * caller decodes the bytes (a TextDecoder with stream: true keeps characters split across chunks whole).
 */

export class SseParser {
  #buffer = "";
  /** @type {string[]} */
  #data = [];
  #pendingCr = false;

  /**
   * @param {string} text the next piece of the stream
   * @returns {string[]} the data of every event this piece completed
   */
  push(text) {
    if (!text) return []; // an empty piece (a character still being decoded) must not end a pending CR
    if (this.#pendingCr && text.startsWith("\n")) text = text.slice(1); // the LF of a CRLF split across pieces
    this.#pendingCr = false;
    this.#buffer += text;
    /** @type {string[]} */
    const events = [];
    let start = 0;
    for (let i = 0; i < this.#buffer.length; i++) {
      const c = this.#buffer[i];
      if (c !== "\n" && c !== "\r") continue;
      this.#line(this.#buffer.slice(start, i), events);
      if (c === "\r") {
        if (i + 1 < this.#buffer.length) {
          if (this.#buffer[i + 1] === "\n") i++;
        } else {
          this.#pendingCr = true;
        }
      }
      start = i + 1;
    }
    this.#buffer = this.#buffer.slice(start);
    return events;
  }

  /**
   * The stream ended. An event without its blank line is incomplete and dropped, as the standard says.
   * @returns {boolean} whether anything was left unfinished
   */
  end() {
    const unfinished = this.#buffer.length > 0 || this.#data.length > 0;
    this.#buffer = "";
    this.#data = [];
    return unfinished;
  }

  /**
   * @param {string} line
   * @param {string[]} events
   */
  #line(line, events) {
    if (line === "") {
      if (this.#data.length) events.push(this.#data.join("\n"));
      this.#data = [];
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.#data.push(value);
  }
}
