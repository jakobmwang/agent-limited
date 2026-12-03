// @ts-check
/**
 * What the person allows the agent in every session (Settings), kept in this browser (localStorage):
 *   others  the agent may read the person's other sessions in this browser (the sessions tool): off, unless they turn it on
 *
 * @typedef {"others"} Pref
 */

const KEYS = { others: "read-sessions" };
/** @type {Set<() => void>} */
const listeners = new Set();

/** Whether the person allows it. @param {Pref} name */
export function allowed(name) {
  try {
    const value = localStorage.getItem(KEYS[name]);
    return value === "on";
  } catch {
    return false; // storage switched off: the default
  }
}

/** @param {Pref} name @param {boolean} on */
export function allow(name, on) {
  try {
    localStorage.setItem(KEYS[name], on ? "on" : "off");
  } catch {
    throw new Error("Could not save: the browser refused storage.");
  }
  for (const listener of listeners) listener();
}

/** Be told when one changes; the function returned stops it. @param {() => void} listener */
export function onAllowed(listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

globalThis.addEventListener?.("storage", (event) => {
  if (Object.values(KEYS).includes(String(event.key))) for (const listener of listeners) listener(); // another tab
});
