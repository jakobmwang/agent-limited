// @ts-check
/**
 * What the agent is told about the session it works in. The instructions (the system prompt) are the same text in every
 * session and at every step: what can change (the date, the session's level and sites, the credentials, whether it may
 * read the other sessions, the files the user adds, changes or deletes) is told in short messages
 * (note items: "[Environment] Level: Unlimited."), at the start of a session, after a compaction, and when the user
 * changes something. What the agent did itself (a file it wrote) is not told back to it.
 *
 * The state last told is kept with the session (SessionMeta.told), so a reload does not tell it again.
 *
 * @typedef {{date: string, level: 1 | 2 | 3, sites: string[], credentials: string[], others: boolean,
 *            files: Record<string, number>}} Told
 *   date: today in the browser's time zone ("Friday, 4 December 2026"); files: each file's path and when it was last changed
 */

import { credentialSites } from "./net.js";
import { credentials } from "./credentials.js";
import { allowed } from "./prefs.js";
import { rulesOf } from "./rules.js";

/** The session's notes file, given again after a compaction (runtime/tools.js keeps the name). */
const NOTES = "NOTES.md";
const NOTES_CHARS = 12_000;

/** The levels by name, as the instructions name them. */
export const LEVEL_NAMES = /** @type {Record<1 | 2 | 3, string>} */ ({ 1: "Isolated", 2: "Limited", 3: "Unlimited" });
/** What each level allows, in a few words, after its name. */
const LEVEL_MEANS = /** @type {Record<1 | 2 | 3, string>} */ ({
  1: "no web; HTML files are plain reports: no scripts, styles or forms",
  2: "the allowed sites; for another, the user is asked to allow it; HTML files are plain reports: no scripts, styles or forms",
  3: "any public site; HTML files and web pages run their scripts",
});

/** The other sessions a session at each level may read: those at its level or more open. */
const READABLE = /** @type {Record<1 | 2 | 3, string>} */ ({ 1: "all sessions", 2: "Limited and Unlimited sessions", 3: "Unlimited sessions" });

/**
 * The session's state now.
 * @param {import("./store.js").Store} store @param {string} session @returns {Told}
 */
export function stateOf(store, session) {
  const rules = rulesOf(session);
  return {
    date: new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }),
    level: rules.level,
    sites: [...new Set([...rules.sites, ...credentialSites()])].sort(),
    credentials: credentials().map((c) => `{{${c.name}}} for ${c.hosts.join(", ")}`).sort(),
    others: allowed("others"),
    files: Object.fromEntries(store.list(session).map((file) => [file.path, file.modified])),
  };
}

/**
 * What to tell the agent: everything (before is null: a new session, or after a compaction), or the fields that changed
 * since `before`; text is "" when nothing did. Each field is one line ("Level: Unlimited."); a list that changed is
 * given whole (the allowed sites, the files), so what was taken away is told as well as what was added. label: the
 * same in a few words for the person ("Changed to Unlimited", "Allowed example.org"), shown in the session.
 * @param {Told | null} before @param {Told} now
 * @param {import("./store.js").Store} store @param {string} session
 * @returns {{text: string, label: string}}
 */
export function told(before, now, store, session) {
  const lines = [];
  const all = !before;
  const label = before ? changes(before, now) : [`Settings: ${LEVEL_NAMES[now.level]}${count(Object.keys(now.files).length, "file")}`];
  const changed = (/** @type {keyof Told} */ key) => all || flat(before[key]) !== flat(now[key]);
  if (changed("date")) lines.push(`Date: ${now.date}.`);
  if (changed("level")) lines.push(`Level: ${LEVEL_NAMES[now.level]} (${LEVEL_MEANS[now.level]}).`);
  if (now.level === 2 && (changed("level") || changed("sites"))) {
    const added = before && before.level === 2 ? now.sites.filter((site) => !before.sites.includes(site)) : [];
    lines.push(`Allowed sites: ${now.sites.length ? now.sites.join(", ") : "none yet"}.${added.length ? ` The user allowed ${added.join(", ")}.` : ""}`);
  }
  if (all ? now.credentials.length : changed("credentials")) {
    lines.push(now.credentials.length ? `Credentials: ${now.credentials.join("; ")}. Write {{name}} where the value goes in `
      + "a request to that address; it is put in after the request leaves the sandbox, so you never see it."
      : "Credentials: none.");
  }
  // a session reads the sessions at its own level or more open: nothing reaches a session that could send it further out
  if (changed("others") || (now.others && changed("level"))) {
    lines.push(now.others ? `Other sessions: on (readable: ${READABLE[now.level]}).` : "Other sessions: off.");
  }
  const files = store.list(session);
  if (changed("files")) {
    lines.push(`Files: ${files.length ? files.slice(0, 200).map((f) => `${f.path} (${size(f.size)}${f.note ? `; ${f.note}` : ""})`).join(", ")
      + (files.length > 200 ? `, and ${files.length - 200} more (fs.readdir() lists them)` : "") : "none"}.`);
  }
  const notes = store.get(NOTES, session);
  if (all ? notes : changed("files") && before.files[NOTES] !== now.files[NOTES]) {
    const text = notes ? new TextDecoder().decode(notes.bytes).trim() : "";
    const cut = text.length > NOTES_CHARS ? `${text.slice(0, NOTES_CHARS)}\n[… ${text.length - NOTES_CHARS} more characters: shorten the notes]` : text;
    lines.push(notes ? `Session notes (NOTES.md):\n${cut || "(empty)"}` : "Session notes: none.");
  }
  return { text: lines.join("\n"), label: label.join(" · ") || "Settings" };
}

/** What the user changed, in a few words each. @param {Told} before @param {Told} now */
function changes(before, now) {
  const out = [];
  const gone = (/** @type {string[]} */ a, /** @type {string[]} */ b) => a.filter((x) => !b.includes(x));
  if (before.date !== now.date) out.push(now.date);
  if (before.level !== now.level) out.push(`Changed to ${LEVEL_NAMES[now.level]}`);
  else if (now.level === 2) {
    const added = gone(now.sites, before.sites);
    const removed = gone(before.sites, now.sites);
    if (added.length) out.push(`Allowed ${names(added)}`);
    if (removed.length) out.push(`Removed ${names(removed)}`);
  }
  const named = (/** @type {string[]} */ list) => list.map((c) => c.split(" ")[0]);
  const credAdded = gone(named(now.credentials), named(before.credentials));
  const credRemoved = gone(named(before.credentials), named(now.credentials));
  const cred = (/** @type {string} */ verb, /** @type {string[]} */ list) => (list.length > 2 ? `${verb} ${list.length} credentials`
    : `${verb} ${list.length === 1 ? "credential" : "credentials"} ${list.join(", ")}`);
  if (credAdded.length) out.push(cred("Added", credAdded));
  if (credRemoved.length) out.push(cred("Removed", credRemoved));
  if (!credAdded.length && !credRemoved.length && flat(before.credentials) !== flat(now.credentials)) out.push("Changed credentials");
  if (before.others !== now.others) out.push(`Read other sessions: ${now.others ? "on" : "off"}`);
  const was = Object.keys(before.files);
  const is = Object.keys(now.files);
  const added = gone(is, was);
  const removed = gone(was, is);
  const edited = is.filter((path) => was.includes(path) && before.files[path] !== now.files[path]);
  if (added.length) out.push(`Added ${names(added, "file")}`);
  if (edited.length) out.push(`Changed ${names(edited, "file")}`);
  if (removed.length) out.push(`Deleted ${names(removed, "file")}`);
  return out;
}

/** Up to two names, else how many. @param {string[]} list @param {string} [what] */
function names(list, what = "site") {
  return list.length <= 2 ? list.join(", ") : `${list.length} ${what}s`;
}

/** " · 3 files", or "" for none. @param {number} n @param {string} what */
function count(n, what) {
  return n ? ` · ${n} ${what}${n === 1 ? "" : "s"}` : "";
}

/** A value as text to compare by, an object's keys in order (the files are kept in no particular order). @param {unknown} value */
function flat(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? JSON.stringify(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : JSON.stringify(value);
}

/** @param {number} n */
function size(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.ceil(n / 1024)} KiB`;
  return n === 1 ? "1 byte" : `${n} bytes`;
}
