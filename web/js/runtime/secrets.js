// @ts-check
/**
 * Secrets: the keys of the models the person connected, and the credentials the agent's requests use. They are kept
 * in this page's memory only, never in localStorage or anywhere else this page writes: the person types each into
 * a password field, where the browser's password manager can keep it and fill it in again. After a reload, a secret
 * is asked for again when something needs it (the page registers how: onAsk).
 *
 * @typedef {{id: string, title: string, lead: string, username: string, label: string}} Ask
 *   id: "model:<connection id>" or "credential:<name>"; username: what the password manager files it under (the
 *   model's API address, or the credential's name); label: what the field is called ("API key", "Value")
 */

/** @type {Map<string, string>} */
const values = new Map();
/** @type {Map<string, Promise<string>>} */
const asking = new Map();
/** @type {((ask: Ask) => Promise<string | null>) | null} */
let asker = null;

/** The secret, if this page has it now ("" if not). @param {string} id */
export function secret(id) {
  return values.get(id) ?? "";
}

/** Keep a secret for this page ("" forgets it). @param {string} id @param {string} value */
export function setSecret(id, value) {
  if (value) values.set(id, value);
  else values.delete(id);
}

/** How the page asks the person for a secret (a dialog with a password field). @param {(ask: Ask) => Promise<string | null>} how */
export function onAsk(how) {
  asker = how;
}

/**
 * The secret, asked for if this page does not have it ("" if the person would not give it). One question per secret
 * at a time: requests that need it meanwhile wait for the same answer.
 * @param {Ask} ask @returns {Promise<string>}
 */
export function needSecret(ask) {
  const have = values.get(ask.id);
  if (have) return Promise.resolve(have);
  if (!asker) return Promise.resolve("");
  let pending = asking.get(ask.id);
  if (!pending) {
    pending = asker(ask).then((value) => {
      if (value) values.set(ask.id, value);
      return value ?? "";
    }, () => "").finally(() => asking.delete(ask.id));
    asking.set(ask.id, pending);
  }
  return pending;
}
