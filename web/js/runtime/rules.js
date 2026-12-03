// @ts-check
/**
 * What a session's agent may do: the person's choice for each session, kept with the session (runtime/store.js) and held here
 * for the sessions the page has open, where the web (net.js), the tools and the frame (tools.js) read it.
 *
 *   level   1 Isolated: no web; HTML files are shown as pages (core/report.js)
 *           2 Limited: the web through the relay, only to the session's sites; HTML files are pages
 *           3 Unlimited: the web through the relay, and HTML files run as apps with scripts
 *   sites   the sites the agent may reach at level 2: those the person wrote in the session's messages (added as they
 *           send them), and those they added by hand; "example.org" also covers www.example.org and the rest under it
 * (Reading other sessions is the person's choice for every session: runtime/prefs.js.)
 *
 * @typedef {{level: 1 | 2 | 3, sites: string[]}} Rules
 */

/** @type {Rules} */
export const DEFAULT_RULES = Object.freeze({ level: 2, sites: [] });

/** @type {Map<string, Rules>} */
const rules = new Map();
/** @type {Set<(session: string, now: Rules, before: Rules) => void>} */
const listeners = new Set();

/** A session's rules (the defaults for one the page has not set). @param {string | null | undefined} session @returns {Rules} */
export function rulesOf(session) {
  return (session && rules.get(session)) || DEFAULT_RULES;
}

/** Set (part of) a session's rules. @param {string} session @param {Partial<Rules>} change */
export function setRules(session, change) {
  const before = rulesOf(session);
  const now = { ...before, ...change };
  rules.set(session, now);
  for (const listener of listeners) listener(session, now, before);
}

/** Be told when a session's rules change (the web stops what a closed session has under way). @param {(session: string, now: Rules, before: Rules) => void} listener */
export function onRules(listener) {
  listeners.add(listener);
}

// Top-level domains a bare name in a message is taken as a site by ("example.dk", "example.com"); two-letter country
// domains count too, but not those that are much more often file endings ("data.js", "notes.md").
const GENERIC = new Set(["com", "org", "net", "edu", "gov", "int", "mil", "info", "biz", "io", "ai", "app", "dev",
  "eu", "co", "me", "tv", "cc", "xyz", "online", "site", "tech", "cloud", "news", "blog", "page", "wiki", "museum",
  "aero", "coop", "jobs", "mobi", "name", "pro", "travel", "store", "shop", "agency", "digital", "media", "studio",
  "dk", "se", "no", "fi", "is", "de", "nl", "be", "fr", "uk", "ie", "es", "it", "pt", "at", "ch", "pl", "us", "ca"]);
/** Sites the tools themselves name, whose ending reads as a file's otherwise. */
const KNOWN = new Set(["esm.sh"]);
const FILE_ENDINGS = new Set(["js", "ts", "md", "py", "rb", "sh", "gz", "cs", "go", "rs", "so", "ps", "db", "mp", "gl", "hs", "ml"]);

/** The site a host name stands for: lower case, without a leading www. @param {string} host */
export function siteOf(host) {
  return String(host).trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

/**
 * The sites a person's message names: the hosts of its web addresses, and bare names such as example.dk (not an e-mail
 * address, not a file name such as data.csv).
 * @param {string} text @returns {string[]}
 */
export function sitesIn(text) {
  const found = new Set();
  for (const match of String(text).matchAll(/\bhttps?:\/\/([^/\s?#:@]+)/gi)) found.add(siteOf(match[1]));
  for (const match of String(text).matchAll(/(?<![@\w.\-/])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![\w-]|\.[a-z0-9])/gi)) {
    const ending = match[2].toLowerCase();
    if (GENERIC.has(ending) || (ending.length === 2 && !FILE_ENDINGS.has(ending)) || KNOWN.has(siteOf(match[1]))) {
      found.add(siteOf(match[1]));
    }
  }
  return [...found].filter((site) => /^[a-z0-9.-]+\.[a-z]{2,24}$/.test(site));
}

/** Whether a host is one of the sites (the site itself, or a name under it). @param {string} host @param {string[]} sites */
export function siteAllowed(host, sites) {
  const name = String(host).toLowerCase().replace(/\.$/, "");
  return sites.some((site) => name === site || name.endsWith(`.${site}`));
}
