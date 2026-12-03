// @ts-check
/**
 * Build DOM nodes without HTML strings. Text is always inserted as text, never parsed as markup.
 *
 * @param {string} tag
 * @param {Record<string, string | boolean | undefined>} [attributes]
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElement}
 */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    node.setAttribute(name, value === true ? "" : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

/**
 * Put text on the clipboard: navigator.clipboard where the page is secure, else the old way (a page served over
 * plain http on the internal network has no navigator.clipboard).
 * @param {string} value @returns {Promise<void>}
 */
export async function copyText(value) {
  if (globalThis.navigator?.clipboard?.writeText && globalThis.isSecureContext) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const area = /** @type {HTMLTextAreaElement} */ (el("textarea", { readonly: true, "aria-hidden": "true" }));
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const ok = document.execCommand("copy");
  area.replaceWith();
  if (!ok) throw new Error("The browser did not copy.");
}

/** @param {Record<string, string | boolean>} attributes */
export function input(attributes) {
  return /** @type {HTMLInputElement} */ (el("input", { type: "text", ...attributes }));
}

/**
 * A labelled form field.
 * @param {string} label
 * @param {HTMLInputElement} control
 * @param {...(Node | null)} extra a hint below it
 */
export function field(label, control, ...extra) {
  return el("div", { class: "field" }, el("label", { for: control.id }, label), control, ...extra);
}

/** One or two letters for an avatar. @param {string} name */
export function initials(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || "?")[0];
  return letters.toUpperCase();
}

const ICONS = {
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  close: "M6 6l12 12M18 6L6 18",
  back: "M19 12H5M12 19l-7-7 7-7",
  down: "M12 5v14M19 12l-7 7-7-7",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  copy: "M9 9h10v10H9zM5 15V5h10",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4",
  retry: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5",
  check: "M5 12l5 5L20 7",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.35-4.35",
  sidebar: "M4 5h16v14H4zM9 5v14",
  attach: "M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 6.9",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9M12 3c-2.5 2.5-3.5 5.5-3.5 9s1 6.5 3.5 9",
};

/**
 * A small line icon, decorative: whatever it is on says what it does in words (aria-label or text).
 * @param {keyof typeof ICONS} name
 */
export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `icon icon-${name}`);
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/**
 * What went wrong, as one line, and below it the whole answer that came (an API's error, as it came), folded:
 * the same everywhere an answer is shown (the session, the model form). @param {string} message @param {string} answer
 */
export function answerView(message, answer) {
  return el("div", { class: "ui-answer" }, el("span", {}, message),
    answer && !message.includes(answer) ? el("details", {}, el("summary", {}, "Whole answer"), el("pre", {}, answer)) : null);
}
