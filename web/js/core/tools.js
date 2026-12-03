// @ts-check
/**
 * Checking a tool call before it runs: the tool must be one this session offers, and its arguments must be JSON that
 * fits the tool's schema (the subset tools.json uses: type, properties, required, additionalProperties). A call
 * that does not fit never runs; the model gets the reason instead, and can fix its call. No DOM and no network.
 *
 * @typedef {{type: "function", function: {name: string, description: string, parameters: Schema}}} ToolOffer
 * @typedef {{type?: string, properties?: Record<string, Schema>, required?: string[],
 *            additionalProperties?: boolean}} Schema
 */

/**
 * @param {ToolOffer[]} offered the tools this session offers
 * @param {string} name
 * @param {string} argumentsJson as the model wrote them
 * @returns {{input: Record<string, unknown>, problem: null} | {input: null, problem: string}}
 */
export function checkCall(offered, name, argumentsJson) {
  const tool = offered.find((offer) => offer.function.name === name);
  if (!tool) return { input: null, problem: `There is no tool named ${JSON.stringify(name)} in this session.` };
  let value;
  try {
    value = JSON.parse(argumentsJson || "{}", (_key, item) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new SyntaxError(`${item} is too large`);
      return item;
    });
  } catch (error) {
    return { input: null, problem: `The arguments for ${name} are not valid JSON (${/** @type {Error} */ (error).message}).` };
  }
  const problem = check(value, tool.function.parameters, "arguments");
  if (problem) return { input: null, problem: `The arguments for ${name} are wrong: ${problem}.` };
  return { input: /** @type {Record<string, unknown>} */ (value), problem: null };
}

const TYPES = /** @type {Record<string, (v: unknown) => boolean>} */ ({
  string: (v) => typeof v === "string",
  integer: (v) => Number.isInteger(v),
  number: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
  array: (v) => Array.isArray(v),
});

/**
 * @param {unknown} value
 * @param {Schema} schema
 * @param {string} where
 * @returns {string | null}
 */
function check(value, schema, where) {
  const fits = schema.type ? TYPES[schema.type] : undefined;
  if (fits && !fits(value)) return `${where} must be of type ${schema.type}`;
  if (schema.type === "object") {
    const object = /** @type {Record<string, unknown>} */ (value);
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(object, key)) return `${where} is missing ${JSON.stringify(key)}`;
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(object).filter((key) => !Object.hasOwn(properties, key)).sort();
      if (extra.length) return `${where} has unexpected ${extra.map((key) => JSON.stringify(key)).join(", ")}`;
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (Object.hasOwn(object, key)) {
        const problem = check(object[key], sub, JSON.stringify(key));
        if (problem) return problem;
      }
    }
  }
  return null;
}
