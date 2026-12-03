// @ts-check
/**
 * A fetched web page as text a model can read: the title, headings (with their place on the page as {#id}, where
 * they have one), paragraphs, lists, tables (rows of cells
 * joined by " | ") and links as [text](address), from the page's main content. What a person would not read is
 * left out: scripts, styles, navigation, the page's own header and footer, forms, embedded things, and elements hidden
 * by the hidden attribute or an inline display:none or visibility:hidden, with everything inside them. (aria-hidden
 * hides from screen readers only: news sites put their headlines in such elements, shown on the page. A <header> or
 * <footer> inside an article or section is that article's, as its headline.) It is extracted text, not what a
 * browser would show: a stylesheet can still hide or reorder things this cannot see.
 *
 * This runs inside the code frame, in a worker of its own with linkedom's DOM and nothing else (no files, SQL or
 * PDFs), so a hostile page is parsed where nothing can run or load; the Node tests run it against linkedom too.
 * It imports nothing, so the frame can load it from text. linkedom does not add the <html> and <body> a page
 * leaves out, as browsers do: the page's top-level nodes are read as they come, the document being the root.
 */

const SKIP = new Set(["script", "style", "noscript", "template", "nav", "header", "footer", "aside", "form", "iframe",
  "object", "embed", "canvas", "audio", "video", "dialog", "svg", "math", "button", "select", "textarea", "head",
  "title", "link", "meta", "base", "img", "picture", "map"]);
const BLOCKS = new Set(["p", "div", "section", "article", "main", "blockquote", "figure", "figcaption", "address",
  "details", "summary", "dl", "dt", "dd", "hr", "body", "html", "center", "fieldset", "legend", "caption", "li"]);
/** Elements whose words join their neighbours without a space (a <b> in the middle of a word). */
const INLINE = new Set(["b", "i", "em", "strong", "span", "code", "small", "sub", "sup", "u", "mark", "abbr", "cite",
  "q", "s", "time", "var", "kbd", "samp", "bdi", "bdo", "data", "font", "label"]);
const LISTS = new Set(["ul", "ol"]);
const MAX_ADDRESS = 2_048;
const MAX_TITLE = 300;
const MAX_DEPTH = 256; // deeper than this, a page is read no further (and no stack runs out)

/**
 * A page as text: parsed with `Parser` (linkedom's DOMParser, in the frame and in the tests), then read.
 * @param {{new (): {parseFromString: (html: string, type: string) => Document}}} Parser
 * @param {string} html the page
 * @param {string} url where it came from: relative links are resolved against it
 * @returns {{title: string, text: string}}
 */
export function readPage(Parser, html, url) {
  return readable(new Parser().parseFromString(html, "text/html"), url);
}

/**
 * @param {Document} document the parsed page
 * @param {string} url where it came from: relative links are resolved against it
 * @returns {{title: string, text: string}}
 */
export function readable(document, url) {
  const title = squeeze(titleOf(document)?.textContent ?? "").slice(0, MAX_TITLE);
  // The main content if it has words to read, else the only article, else the whole page.
  const main = document.querySelector("main");
  const articles = document.querySelectorAll("article");
  for (const root of [main, articles.length === 1 ? articles[0] : null]) {
    if (root && visible(root)) {
      const text = textOf(root, url);
      if (text) return { title, text };
    }
  }
  return { title, text: textOf(document, url) };
}

/**
 * @param {ParentNode} root
 * @param {string} url
 */
function textOf(root, url) {
  /** @type {string[]} */
  const lines = [];
  let line = "";
  const flush = () => {
    const said = squeeze(line);
    if (said) lines.push(said);
    line = "";
  };
  const gap = () => {
    flush();
    if (lines.length && lines[lines.length - 1] !== "") lines.push("");
  };

  /**
   * The words of an element as they run, links as [text](address).
   * @param {Element} element @param {number} depth @param {boolean} [lists] whether nested lists count
   * @returns {string}
   */
  const words = (element, depth, lists = true) => {
    if (depth > MAX_DEPTH) return "";
    let out = "";
    for (const child of element.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue ?? "";
      if (child.nodeType !== 1 || skipped(/** @type {Element} */ (child))) continue;
      const inner = /** @type {Element} */ (child);
      if (!lists && LISTS.has(inner.localName)) continue;
      if (inner.localName === "a") out += link(inner, depth + 1);
      else if (INLINE.has(inner.localName)) out += words(inner, depth + 1); // a <b> inside a word adds no space
      else out += ` ${words(inner, depth + 1)} `;
    }
    return out;
  };

  /** @param {Element} anchor @param {number} depth */
  const link = (anchor, depth) => {
    const label = squeeze(words(anchor, depth));
    const address = absolute(anchor.getAttribute("href"), url);
    return label && address ? `[${label}](${address})` : label;
  };

  /**
   * Preformatted text as it is, line breaks and all, without what is hidden in it.
   * @param {Element} element @param {number} depth
   * @returns {string}
   */
  const raw = (element, depth) => {
    if (depth > MAX_DEPTH) return "";
    let out = "";
    for (const child of element.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue ?? "";
      else if (child.nodeType === 1 && !skipped(/** @type {Element} */ (child))) {
        const inner = /** @type {Element} */ (child);
        out += inner.localName === "br" ? "\n" : raw(inner, depth + 1);
      }
    }
    return out;
  };

  /** @param {Element} list @param {number} depth */
  const items = (list, depth) => {
    if (depth > MAX_DEPTH) return;
    let n = 0;
    for (const item of list.children) {
      if (item.localName !== "li" || skipped(item)) continue;
      n += 1;
      flush();
      const said = squeeze(words(item, depth + 1, false)); // its own words; the lists inside it follow
      if (said) lines.push(`${"  ".repeat(Math.min(depth, 20))}${list.localName === "ol" ? `${n}.` : "-"} ${said}`);
      for (const sub of item.children) if (LISTS.has(sub.localName) && !skipped(sub)) items(sub, depth + 1);
    }
  };

  /** @param {Element} table @param {number} depth */
  const rows = (table, depth) => {
    for (const row of table.querySelectorAll("tr")) {
      if (row.closest("table") !== table || !visible(row, table)) continue;
      const cells = [...row.children].filter((cell) => (cell.localName === "td" || cell.localName === "th") && !skipped(cell));
      const said = cells.map((cell) => squeeze(words(cell, depth + 1)));
      if (said.some(Boolean)) lines.push(said.join(" | "));
    }
  };

  /** @param {ParentNode} node @param {number} depth */
  const walk = (node, depth) => {
    if (depth > MAX_DEPTH) return;
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        line += child.nodeValue ?? "";
        continue;
      }
      if (child.nodeType !== 1) continue;
      const element = /** @type {Element} */ (child);
      const name = element.localName;
      if (skipped(element)) continue;
      if (/^h[1-6]$/.test(name)) {
        gap();
        const said = squeeze(words(element, depth + 1));
        // its place on the page ({#id}), so a link can lead to it: the heading's id, one inside it, or its own link
        const own = element.getAttribute("id") || element.querySelector("[id]")?.getAttribute("id")
          || /^#(.+)$/.exec(element.querySelector('a[href^="#"]')?.getAttribute("href") ?? "")?.[1] || "";
        const place = /^[\w.:%-]{1,100}$/.test(own) ? ` {#${own}}` : "";
        if (said) lines.push(`${"#".repeat(Number(name[1]))} ${said}${place}`);
        gap();
      } else if (name === "a") {
        const marker = element.hasAttribute("href") ? "" : element.getAttribute("name") || element.getAttribute("id") || "";
        // a place a link can lead to (old pages mark sections so): kept as {#name}
        if (marker && /^[\w.:%-]{1,100}$/.test(marker) && !squeeze(element.textContent ?? "")) line += ` {#${marker}} `;
        else line += link(element, depth + 1);
      } else if (name === "br") {
        flush();
      } else if (LISTS.has(name)) {
        gap();
        items(element, 0);
        gap();
      } else if (name === "table") {
        gap();
        rows(element, depth + 1);
        gap();
      } else if (name === "pre") {
        gap();
        lines.push(raw(element, depth + 1).replace(/\s+$/, "")); // one entry, however many lines
        gap();
      } else if (BLOCKS.has(name)) {
        gap();
        walk(element, depth + 1);
        gap();
      } else {
        walk(element, depth + 1); // inline: <span>, <b>, <em> and the like run on in the same line
      }
    }
  };

  walk(root, 0);
  flush();
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The page's title: the first <title> that is the document's own, not one inside an SVG, a skipped part or
 * anything hidden (the head and the root included).
 * @param {Document} document
 * @returns {Element | undefined}
 */
function titleOf(document) {
  return [...document.querySelectorAll("title")].find((title) => {
    if (hides(title)) return false;
    for (let node = title.parentNode; node && node.nodeType === 1; node = node.parentNode) {
      const element = /** @type {Element} */ (node);
      const frame = element.localName === "head" || element.localName === "html"; // where a title belongs
      if (frame ? hides(element) : skipped(element)) return false;
    }
    return true;
  });
}

/**
 * Whether nothing between an element and `top` (by default, the whole way up) hides it.
 * @param {Element} element
 * @param {ParentNode | null} [top]
 */
function visible(element, top = null) {
  for (let node = /** @type {Node | null} */ (element); node && node !== top && node.nodeType === 1; node = node.parentNode) {
    if (skipped(/** @type {Element} */ (node))) return false;
  }
  return true;
}

/** Whether an element is left out: what a person would not read, or what is hidden. @param {Element} element */
function skipped(element) {
  if ((element.localName === "header" || element.localName === "footer") && within(element, SECTIONS)) return hides(element);
  return SKIP.has(element.localName) || hides(element);
}

/** The elements whose <header> and <footer> are their own, not the page's (HTML's sectioning content). */
const SECTIONS = new Set(["article", "section", "main", "aside"]);

/** Whether one of an element's ancestors is one of these. @param {Element} element @param {Set<string>} names */
function within(element, names) {
  for (let node = element.parentNode; node && node.nodeType === 1; node = node.parentNode) {
    if (names.has(/** @type {Element} */ (node).localName)) return true;
  }
  return false;
}

/** Whether an element hides itself (and so all it holds). @param {Element} element */
function hides(element) {
  if (element.hasAttribute("hidden")) return true;
  const style = element.getAttribute("style") ?? "";
  return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(style);
}

/**
 * A link's address made absolute, if it is a web address of reasonable length that leads somewhere else than
 * this page.
 * @param {string | null} href
 * @param {string} base
 */
function absolute(href, base) {
  if (!href) return "";
  try {
    const target = new URL(href, base);
    if (target.protocol !== "http:" && target.protocol !== "https:") return "";
    const here = new URL(base);
    // a place on this page: its place only (#id), so an index or a table of contents still says where things are
    if (target.hash && target.href.split("#")[0] === here.href.split("#")[0]) return target.hash.length <= 101 ? target.hash : "";
    return target.href.length <= MAX_ADDRESS ? target.href : "";
  } catch {
    return "";
  }
}

/** @param {string} words */
function squeeze(words) {
  return words.replace(/\s+/g, " ").trim();
}
