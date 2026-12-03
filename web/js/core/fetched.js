// @ts-check
/**
 * What a fetch_url call leaves in the session: a small, versioned JSON object, like run_js's and render_html's.
 *   {"fetch_url": 1, "status": "ok", "url": "...", "http_status": 200, "type": "text/html", "title": "...",
 *    "text": "...", "chars": 12345, "truncated": false, "hidden": 2, "styles": ["https://.../site.css"],
 *    "styles_missed": ["https://.../print.css"]}
 * "redirect" carries the "location" another site sent the request on to (not followed: the model may ask for
 * it); "error" carries the reason. The text is cut to fit the limit on a tool result, and "chars" says how long it
 * was. "hidden" counts the texts a person would not see, taken out; "styles" names the stylesheets the page
 * brought along (fetched too, so its hidden text could be seen as hidden), and "styles_missed" those that could
 * not be had: text they would hide may be in "text".
 */

export const RESULT_VERSION = 1;

/**
 * @typedef {{status: "ok" | "redirect" | "error", url?: string, http_status?: number, type?: string,
 *            title?: string, text?: string, chars?: number, truncated?: boolean, hidden?: number,
 *            location?: string, error?: string, styles?: string[], styles_missed?: string[], scripts_ran?: boolean,
 *            from?: number, next?: number, find?: string, matches?: number, note?: string, part?: string}} FetchResult
 *   scripts_ran (at Unlimited): whether the page's scripts ran before it was read; from, next: where the text given
 *   starts, and where to read on (read_url); find, matches: the words looked for, and how many passages hold them
 */

/**
 * The result as stored, within `limit` characters: the text is cut first (at a whole character), and a result
 * that still does not fit becomes an error.
 * @param {FetchResult} result
 * @param {number} [limit]
 * @param {string} [tool] the tool whose result it is (its name is the result's first key)
 * @returns {{content: string, is_error: boolean}}
 */
export function fetchResultText(result, limit = Infinity, tool = "fetch_url") {
  const full = (result.text ?? "").toWellFormed();
  // chars: the whole text's length, which the page reader may know beyond what it handed over.
  const total = Math.max(result.chars ?? 0, full.length);
  const shaped = (/** @type {string} */ text) => JSON.stringify({ [tool]: RESULT_VERSION, ...result,
    ...(result.title === undefined ? {} : { title: result.title.toWellFormed() }),
    // truncated: the text was cut to fit here (paging with from and next, and find's passages, are no cut)
    ...(result.text === undefined ? {} : { text, chars: total, truncated: text.length < full.length }) });
  let content = shaped(full);
  if (content.length > limit && full) {
    // Escapes make the stored text longer than the text: keep the share that fits, and less again if it did not.
    const room = limit - shaped("").length;
    let keep = Math.floor(full.length * Math.max(0, room) / (content.length - shaped("").length));
    for (;;) {
      content = shaped(full.slice(0, keep - (/[\uD800-\uDBFF]/.test(full[keep - 1] ?? "") ? 1 : 0)).toWellFormed());
      if (content.length <= limit || keep === 0) break;
      keep = Math.max(0, Math.floor(keep * room / (content.length - limit + room)) - 10);
    }
  }
  if (content.length > limit) {
    return { content: JSON.stringify({ [tool]: RESULT_VERSION, status: "error", error: "The result was too large to keep." }),
      is_error: true };
  }
  // a site that answered with an error (403, 404, 500) is a failed read too, with what it said
  return { content, is_error: result.status === "error" || (result.http_status ?? 0) >= 400 };
}

/**
 * A stored fetch_url result, or null if the text is not one.
 * @param {string} content
 * @returns {FetchResult | null}
 */
export function parseFetch(content) {
  if (!content.startsWith("{")) return null;
  try {
    const result = JSON.parse(content);
    const ok = result && (result.fetch_url === RESULT_VERSION || result.read_url === RESULT_VERSION)
      && ["ok", "redirect", "error"].includes(result.status)
      && ["url", "type", "title", "text", "location", "error", "part", "find", "note"].every((key) => result[key] === undefined
        || typeof result[key] === "string")
      && ["http_status", "chars", "hidden", "from", "next", "matches"].every((key) => result[key] === undefined || typeof result[key] === "number")
      && ["styles", "styles_missed"].every((key) => result[key] === undefined
        || (Array.isArray(result[key]) && result[key].every((/** @type {unknown} */ s) => typeof s === "string")));
    return ok ? result : null;
  } catch {
    return null;
  }
}

/**
 * The host of a web address, for a label ("example.org"), or the address itself if it is not one.
 * @param {string} url
 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * A site's HTML with its own address as its base (unless it names one), so its relative addresses lead to its site,
 * and without a policy of its own in a meta element (the frame's policy is the one that holds; the page's own would
 * only refuse the blob: addresses its scripts and styles are loaded as).
 * @param {string} html @param {string} url
 */
export function withBase(html, url) {
  const page = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "");
  // a base the page names itself (often a relative one, as "/"): made whole, against the page's address
  const own = /(<base\b[^>]*\bhref\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/i.exec(page);
  if (own) {
    let whole;
    try {
      whole = new URL(own[2].replace(/^["']|["']$/g, "").replace(/&amp;/g, "&"), url).href;
    } catch {
      whole = url;
    }
    return page.slice(0, own.index) + own[1] + `"${whole.replace(/"/g, "%22")}"` + page.slice(own.index + own[0].length);
  }
  const base = `<base href="${url.replace(/"/g, "%22")}">`;
  const head = /<head\b[^>]*>/i.exec(page);
  if (head) return page.slice(0, head.index + head[0].length) + base + page.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(page);
  return doctype ? doctype[0] + base + page.slice(doctype[0].length) : base + page;
}
