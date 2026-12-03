// @ts-check
/**
 * Adding or changing a model: one form. What it needs is the API's address (and its key, if it wants one); the
 * models the API lists (GET <address>/models) are offered to choose from, and where it lists none the model's name
 * is typed. Advanced holds the rest, each as the person gives it: which API takes the requests (Chat Completions,
 * else Responses), the name the menu shows, the context window, whether the model sees images, and how its thinking
 * is set (the request's field and its levels). Nothing is tested or guessed, and nothing changes later because of
 * what an API answers. A real form with a password field, so the browser's password manager offers to keep the key;
 * it is kept in this page's memory only. Shown as the whole page before any model is connected, and in
 * the Models dialog.
 *
 * @typedef {import("../runtime/connection.js").Connection} Connection
 * @typedef {import("../runtime/connection.js").Preset} Preset
 */
import { COMPACT_AT, DEFAULT_CONTEXT, connectShared, forgetKey, keyOf, listModels, newConnectionId, offerToPasswordManager, offered,
  saveConnection } from "../runtime/connection.js";
import { answerView, el } from "./dom.js";

/** A labelled field. @param {string} label @param {HTMLElement} control @param {HTMLElement | string} [hint] */
const field = (label, control, hint = "") =>
  el("div", { class: "field" }, el("label", { for: control.id }, label), control,
    hint ? (typeof hint === "string" ? el("p", { class: "ui-note" }, hint) : hint) : null);

/** A request field's name: letters, digits, _ and -, with dots for a field inside another. */
const FIELD_NAME = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;

/** The select's choice that shows the box to type a model's name in. */
const TYPE_IT = "\u0000type";

/**
 * The form: a model to add, or (initial) one to change. onDone gets the connection once it is saved.
 * @param {{initial?: Connection | null, onDone: (c: Connection) => void, onCancel?: () => void, onRemove?: () => void,
 *          intro?: boolean}} options
 */
export function connectForm({ initial = null, onDone, onCancel, onRemove, intro = false }) {
  const input = (/** @type {Record<string, string>} */ attributes) => /** @type {HTMLInputElement} */ (el("input", attributes));
  const url = input({ type: "url", name: "username", id: "ui-model-url", required: "", autocomplete: "username",
    placeholder: "https://models.example.org/v1", spellcheck: "false", value: initial?.url ?? "" });
  const had = initial ? keyOf(initial) : ""; // the key this page has for it now
  const key = input({ type: "password", name: "password", id: "ui-model-key", autocomplete: "current-password",
    placeholder: initial?.keyed && !had ? "This page does not have it now: asked for when needed" : "Empty if the API needs none" });
  key.value = had;

  // The model: chosen from the API's list, or typed (the API lists none, or the person chooses "Type a name").
  const select = /** @type {HTMLSelectElement} */ (el("select", { id: "ui-model-pick" }));
  const typed = input({ type: "text", id: "ui-model-typed", spellcheck: "false", autocomplete: "off",
    placeholder: "The model's name, as its API calls it", value: initial?.model ?? "" });
  const modelLabel = el("label", { for: "ui-model-typed" }, "Model");
  const modelField = el("div", { class: "field" }, modelLabel, select, typed);
  select.hidden = true;
  modelField.hidden = !initial;

  // Advanced: each as the person gives it.
  const api = (/** @type {string} */ value, /** @type {string} */ path) => {
    const radio = input({ type: "radio", name: "ui-model-api", value });
    radio.checked = (initial?.api === "responses") === (value === "responses");
    return { radio, row: el("label", { class: "ui-radio" }, radio, el("span", {}, path)) };
  };
  const chatApi = api("chat", "/chat/completions");
  const responsesApi = api("responses", "/responses");
  const name = input({ type: "text", id: "ui-model-label", maxlength: "60", value: initial && initial.name !== initial.model ? initial.name : "",
    placeholder: initial?.model ?? "The model's name" });
  const context = input({ type: "number", id: "ui-model-context", step: "1", value: String(initial?.context ?? DEFAULT_CONTEXT) });
  const contextNote = el("p", { class: "ui-note" });
  const vision = input({ type: "checkbox", id: "ui-model-vision" });
  vision.checked = initial?.vision ?? true;
  const effortField = input({ type: "text", id: "ui-model-effort-field", spellcheck: "false", autocomplete: "off",
    placeholder: "e.g. reasoning_effort", value: initial?.effortSpec?.field ?? "" });
  const levels = input({ type: "text", id: "ui-model-levels", spellcheck: "false", autocomplete: "off",
    placeholder: "e.g. low, medium, high", value: initial?.effortSpec?.values.join(", ") ?? "" });
  const start = input({ type: "text", id: "ui-model-start", spellcheck: "false", autocomplete: "off",
    placeholder: "Default", value: initial?.effortSpec?.default ?? "" });
  const advanced = /** @type {HTMLDetailsElement} */ (el("details", { class: "ui-advanced" }, el("summary", {}, "Advanced"),
    el("fieldset", { class: "ui-api" }, el("legend", {}, "API"), el("div", { class: "ui-radio-row" }, chatApi.row, responsesApi.row)),
    field("Name in the menu", name),
    field("Context window (tokens)", context, contextNote),
    el("label", { class: "ui-check" }, vision, el("span", {}, "Sees images")),
    el("div", { class: "ui-two" },
      field("Reasoning field", effortField),
      field("Levels", levels),
      field("Starts at", start)),
    el("p", { class: "ui-note ui-effort-note" }, "The field the request sets the thinking with (a dot for one inside "
      + "another: reasoning.effort), and its levels, separated by commas, least thinking first. The menu beside the "
      + "model offers the levels, and Default (nothing sent) unless Starts at names a level; titles and summaries use "
      + "the first level. Empty: no menu, nothing sent.")));

  const status = el("div", { class: "ui-connect-status", role: "status" });
  const submit = el("button", { type: "submit", class: "button button-primary" }, initial ? "Save" : "Add");
  const cancel = onCancel ? el("button", { type: "button", class: "button button-quiet" }, "Cancel") : null;
  cancel?.addEventListener("click", () => onCancel?.());
  const remove = onRemove ? el("button", { type: "button", class: "button button-quiet ui-remove" }, "Remove") : null;
  remove?.addEventListener("click", () => onRemove?.());

  /** @param {string} text @param {boolean} [bad] @param {string} [answer] the whole answer that came, folded below */
  const say = (text, bad = false, answer = "") => {
    status.replaceChildren(answer ? answerView(text, answer) : text);
    status.classList.toggle("is-bad", bad);
  };

  /** What is wrong with a field, said right under it (Advanced opened for it); gone once the field is changed. @param {HTMLInputElement} control @param {string} text */
  const refuse = (control, text) => {
    if (advanced.contains(control)) advanced.open = true;
    const problem = el("p", { class: "ui-field-error", role: "alert" }, text);
    control.after(problem);
    control.setAttribute("aria-invalid", "true");
    control.focus();
    control.addEventListener("input", () => {
      problem.remove();
      control.removeAttribute("aria-invalid");
    }, { once: true });
  };

  // The models this installation offers that need the person's own key (on the first page also those it shares):
  // one click fills the form in as models.json says them.
  const offerList = el("div", { class: "ui-presets" });
  offerList.hidden = true;
  if (!initial) {
    void offered().then((all) => {
      const list = intro ? all : all.filter((one) => !one.shared);
      if (!list.length) return;
      offerList.hidden = false;
      offerList.replaceChildren(el("p", { class: "ui-presets-label" }, "Offered here"), ...list.map((one) => {
        const button = el("button", { type: "button", class: "ui-preset" }, el("span", { class: "ui-model-name" }, one.name),
          el("span", { class: "ui-note" }, [one.note, one.shared ? "Ready to use: no key needed." : "Needs your own key."].filter(Boolean).join(" ")));
        button.addEventListener("click", async () => {
          if (one.shared) { // the installation has its key: connect at once
            say(`Connecting to ${one.name}…`);
            try {
              onDone(await connectShared(one));
            } catch (error) {
              say(error instanceof Error ? error.message : String(error), true);
            }
            return;
          }
          url.value = one.url;
          typed.value = one.model;
          name.value = one.name;
          if (one.context) context.value = String(one.context);
          contextTouched = Boolean(one.context);
          if (typeof one.vision === "boolean") vision.checked = one.vision;
          (one.api === "responses" ? responsesApi : chatApi).radio.checked = true;
          effortField.value = one.effort?.field ?? "";
          levels.value = one.effort?.values.join(", ") ?? "";
          start.value = one.effort?.default ?? "";
          for (const other of offerList.querySelectorAll(".ui-preset")) other.classList.toggle("is-current", other === button);
          listedFor = "";
          key.focus();
        });
        return button;
      }));
    }).catch(() => {});
  }

  /** @type {{id: string, context: number | null}[] | null} */
  let models = null; // the API's list, once it gave one
  let listedFor = initial ? `${initial.url}\n${had}` : ""; // the address and key the list was last asked for
  /** @type {{at: string, promise: Promise<"listed" | "type" | "same">} | null} */
  let asking = null; // the asking under way
  // a window the person typed (now or before: contextSet) or models.json gave is kept; else it follows the model chosen
  let contextTouched = Boolean(initial?.contextSet);

  const address = () => url.value.trim().replace(/\/+$/, "");
  const modelId = () => (select.hidden || select.value === TYPE_IT ? typed.value : select.value).trim();

  /** Show the model's control: the list (with "Type a name") or the box. */
  const showModel = () => {
    const typing = select.hidden || select.value === TYPE_IT;
    typed.hidden = !typing;
    modelLabel.setAttribute("for", select.hidden ? typed.id : select.id);
    if (!typing && typed.value !== select.value) typed.value = select.value;
    name.placeholder = modelId() || "The model's name";
    // the context window the list gives for the model, unless the person set one
    const listed = models?.find((m) => m.id === modelId())?.context ?? null;
    // Edit, the saved model, no list (yet): its saved window stays
    const kept = contextTouched || (initial && !models && modelId() === initial.model);
    if (!kept) context.value = String(listed ?? DEFAULT_CONTEXT);
    contextFrom = kept ? "" : listed ? "From the API's model list. " : "The API's model list does not give it. ";
    describeContext();
  };
  let contextFrom = "";
  /** What the window does here: it is not sent; the chat is compacted at COMPACT_AT of it. */
  const describeContext = () => {
    const tokens = Math.round(Number(context.value));
    contextNote.textContent = `${contextFrom}Not sent to the model: the chat is compacted when it reaches `
      + `${COMPACT_AT * 100}% of it${tokens >= 1024 ? ` (${Math.round(tokens * COMPACT_AT).toLocaleString("en")} tokens)` : ""}.`;
  };
  describeContext();
  select.addEventListener("change", () => {
    if (select.value === TYPE_IT) typed.value = ""; // a name the list does not have: the box starts empty
    showModel();
    if (select.value === TYPE_IT) typed.focus();
  });
  typed.addEventListener("input", showModel);
  context.addEventListener("input", () => {
    contextTouched = true;
    contextFrom = "";
    describeContext();
  });

  /**
   * Ask the API for its models (again only for another address or key; while it is asked, the same asking).
   * @returns {Promise<"listed" | "type" | "same">}
   */
  const list = () => {
    const at = `${address()}\n${key.value}`;
    if (!address()) return Promise.resolve("same");
    if (asking?.at === at) return asking.promise;
    if (at === listedFor) return Promise.resolve("same");
    listedFor = at;
    const promise = ask(at);
    asking = { at, promise };
    return promise;
  };

  /** @param {string} at the address and key asked with @returns {Promise<"listed" | "type" | "same">} */
  const ask = async (at) => {
    say("Asking the API for its models…");
    let result;
    try {
      result = await listModels(address(), key.value);
    } catch (error) {
      result = { problem: { message: error instanceof Error ? error.message : String(error), answer: "" } };
    }
    if (asking && asking.at !== at) return asking.promise; // the address or key changed meanwhile: that asking counts
    asking = null;
    modelField.hidden = false;
    // a name the person typed stays typed if the list does not have it; a model chosen from an earlier list does not
    const before = modelId();
    const typing = (select.hidden || select.value === TYPE_IT) && Boolean(before);
    if ("models" in result && result.models.length) {
      models = result.models;
      select.replaceChildren(...models.map((m) => el("option", { value: m.id }, m.id)),
        el("option", { value: TYPE_IT }, "Type a name…"));
      select.value = models.some((m) => m.id === before) ? before : typing ? TYPE_IT : models[0].id;
      select.hidden = false;
      showModel();
      say(models.length === 1 ? "The API lists one model." : `The API lists ${models.length} models.`);
      return "listed";
    }
    models = null;
    select.hidden = true;
    showModel();
    if ("models" in result) {
      say("The API lists no models: type the model's name.");
      return "type";
    }
    // no list: what came instead, as it came; the model's name can be typed (or the address or key changed)
    status.replaceChildren(answerView(result.problem.message, result.problem.answer),
      el("span", { class: "ui-note" }, "Type the model's name above, or change the address or key."));
    status.classList.add("is-bad");
    return "type";
  };
  url.addEventListener("change", () => void list());
  key.addEventListener("change", () => void list());

  const form = /** @type {HTMLFormElement} */ (el("form", { class: "ui-connect-form", autocomplete: "on", novalidate: true },
    intro ? el("h1", {}, "Connect a model") : el("h2", {}, initial ? `Edit ${initial.name}` : "Add a model"),
    intro ? el("p", { class: "ui-connect-lead" }, "The agent runs in your browser and thinks with a model you connect: any "
      + "API that speaks OpenAI's Chat Completions or Responses (vLLM, Ollama, OpenAI, Azure and others). The address "
      + "stays in this browser. The key is kept by this page until it is closed or reloaded; your password manager can "
      + "keep it.") : null,
    offerList,
    field("API address", url, "Usually ends in /v1."),
    field("API key", key),
    modelField, status, advanced,
    el("div", { class: "form-actions" }, remove, cancel, submit)));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.hasAttribute("aria-busy")) return;
    submit.setAttribute("aria-busy", "true");
    try {
      for (const problem of form.querySelectorAll(".ui-field-error")) problem.remove();
      if (!address()) {
        refuse(url, "Give the API's address.");
        return;
      }
      const before = modelId();
      const outcome = await list();
      // listed just now: the person chooses among several (a model already chosen that the list has stays chosen)
      if (outcome === "listed" && models && models.length > 1 && !models.some((m) => m.id === before)) {
        say(`The API lists ${models.length} models: choose one, then ${submit.textContent}.`);
        select.focus();
        return;
      }
      const id = modelId();
      if (!id) {
        if (outcome !== "type") refuse(typed, "Type the model's name, as its API calls it."); // else: the answer is shown
        return;
      }
      const field = effortField.value.trim();
      const values = [...new Set(levels.value.split(",").map((v) => v.trim()).filter(Boolean))];
      if (field && !FIELD_NAME.test(field)) {
        refuse(effortField, "A request field's name: letters, digits, _ and -, with a dot for one inside another.");
        return;
      }
      if (field && !values.length) {
        refuse(levels, "Give this field's levels, or empty the field.");
        return;
      }
      if (!field && values.length) {
        refuse(effortField, "Name the field these levels are for, or empty the levels.");
        return;
      }
      const first = start.value.trim();
      if (first && !values.includes(first)) {
        refuse(start, values.length ? "One of the levels, or empty (Default)." : "Give the levels first, or empty this.");
        return;
      }
      const window = Math.round(Number(context.value));
      if (!(window >= 1024)) {
        refuse(context, "A number of tokens, at least 1024.");
        return;
      }
      // the key: as typed; one this page had and the person emptied is gone; one it did not have stays asked for
      const cleared = Boolean(initial && had && !key.value);
      if (cleared && initial) forgetKey(initial);
      /** @type {Connection} */
      const connection = { id: initial?.id ?? newConnectionId(), name: name.value.trim() || id, url: address(), model: id,
        key: key.value, keyed: key.value ? true : cleared ? false : Boolean(initial?.keyed),
        vision: vision.checked, context: window, ...(contextTouched ? { contextSet: true } : {}),
        reasoningField: initial?.reasoningField ?? null, extra: initial?.extra ?? {},
        effortSpec: field ? { field, values, ...(first ? { default: first } : {}) } : null, ...(initial?.effortChoice !== undefined ? { effortChoice: initial.effortChoice } : {}),
        ...(responsesApi.radio.checked ? { api: /** @type {const} */ ("responses") } : {}) };
      saveConnection(connection);
      if (key.value) void offerToPasswordManager(connection.url, key.value, connection.name);
      onDone(connection);
    } finally {
      submit.removeAttribute("aria-busy");
    }
  });

  if (initial) {
    showModel();
    // the API's list, to choose another model there; asked for now where the page can ask (it has the key, or none is needed)
    if (!initial.keyed || had) {
      listedFor = "";
      void list();
    }
  }
  return { form, focus: () => (initial ? url : url.value ? key : url).focus() };
}

/** The whole page, before any model is connected. @param {HTMLElement} root @param {(c: Connection) => void} onDone */
export function connectPage(root, onDone) {
  const { form, focus } = connectForm({ intro: true, onDone: (c) => {
    form.replaceWith(); // the form goes: the browser takes the form as sent, and offers to keep the key
    onDone(c);
  } });
  root.className = "app ui-connect-page";
  root.replaceChildren(el("main", { class: "ui-connect-card" }, form));
  focus();
}
