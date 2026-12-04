// @ts-check
/**
 * The left rail: a new session, and every session kept in this browser grouped by date (each can be renamed or
 * deleted). Sessions are plain links (#id), so they open in a new tab with a middle click like any link.
 */

import { groupByDate } from "../core/history.js";
import { el, icon } from "./dom.js";
import { menu } from "./menu.js";
import { text } from "./strings.js";

/** @typedef {import("./menu.js").Menus} Menus */
/** @typedef {import("./theme.js").Theme} Theme */

/** @typedef {import("../core/protocol.js").Session} Session */

const PERIOD_NAMES = { today: text.periodToday, yesterday: text.periodYesterday, week: text.periodWeek, older: text.periodOlder };

export class RailView {
  /**
   * @param {{onOpen: (sessionId: string | null) => void, onRename: (sessionId: string, title: string) => Promise<boolean>,
   *          onDelete: (session: Session) => void, onExport: (session: Session, kind: "input" | "session") => void,
   *          menus: Menus}} options
   */
  constructor({ onOpen, onRename, onDelete, onExport, menus }) {
    this.onOpen = onOpen;
    this.onRename = onRename;
    this.onDelete = onDelete;
    this.onExport = onExport;
    /** @type {Session[]} */
    this.sessions = [];
    /** @type {string | null} */
    this.current = null;
    this.renaming = "";
    this.menus = menus;
    this.stale = false; // the list changed while a menu or a rename was open: redraw once they close

    const newSession = el("a", { href: "#", class: "rail-new" }, icon("plus"), el("span", {}, text.newSession));
    this.newSession = newSession;
    newSession.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(null);
      }
    });
    this.list = el("nav", { class: "rail-sessions", "aria-label": text.sessions });
    this.query = "";
    this.search = /** @type {HTMLInputElement} */ (el("input", { type: "search", class: "ui-rail-search",
      placeholder: "Search sessions", "aria-label": "Search sessions" }));
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.#drawList();
    });
    this.element = el("div", { class: "rail-inner" },
      el("div", { class: "rail-top" }, brand(), newSession, this.search),
      this.list);
  }

  /** A menu closed: redraw now if the list changed while it was open. */
  menuClosed() {
    if (this.stale && !this.renaming) {
      queueMicrotask(() => !this.menus.open && !this.renaming && !document.querySelector("dialog[open]") && this.#draw());
    }
  }

  /**
   * @param {Session[]} sessions
   * @param {string | null} current
   * @param {Set<string>} [working] the sessions whose agent is at work now (marked in the list)
   */
  update(sessions, current, working = new Set()) {
    this.sessions = sessions;
    this.current = current;
    this.working = working;
    // Redrawing would throw away a rename being typed, a menu being used, or the button a dialog gives focus back
    // to: wait until they close.
    if (this.renaming || this.menus.open || document.querySelector("dialog[open]")) this.stale = true;
    else this.#draw();
  }

  #draw() {
    this.stale = false;
    // Focus in the list stays where it was (a title that arrives while someone moves through the list).
    const active = document.activeElement;
    const focused = active && this.list.contains(active) ? active.closest(".rail-item")?.querySelector(".rail-link") : null;
    const kind = active?.classList.contains("rail-more") ? ".rail-more" : ".rail-link";
    const href = focused?.getAttribute("href");
    this.#drawList();
    if (href) {
      const again = /** @type {HTMLElement | null} */ (this.list.querySelector(`a[href="${href}"]`)?.closest(".rail-item")
        ?.querySelector(kind) ?? null);
      again?.focus();
    }
  }

  #drawList() {
    this.search.hidden = this.sessions.length < 4 && !this.query; // a few sessions need no search
    if (!this.sessions.length) {
      this.list.replaceChildren(el("p", { class: "rail-empty" }, text.noSessions));
      return;
    }
    const shown = this.query ? this.sessions.filter((session) => session.title.toLowerCase().includes(this.query)) : this.sessions;
    if (!shown.length) {
      this.list.replaceChildren(el("p", { class: "rail-empty" }, "No matches"));
      return;
    }
    const groups = groupByDate(shown, new Date());
    this.list.replaceChildren(...groups.map(({ period, sessions }) => {
      const id = `period-${period}`;
      return el("section", { class: "rail-group", "aria-labelledby": id },
        el("h2", { id, class: "rail-period" }, PERIOD_NAMES[period]),
        el("ul", {}, ...sessions.map((session) => this.#item(session))));
    }));
  }

  /** @param {Session} session */
  #item(session) {
    const title = session.title || text.untitled;
    if (this.renaming === session.id) return el("li", { class: "rail-item is-renaming" }, this.#renameForm(session, title));
    const link = el("a", { href: `#${session.id}`, class: "rail-link",
      "aria-current": session.id === this.current ? "page" : undefined }, title);
    link.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(session.id);
      }
    });
    const button = el("button", { type: "button", class: "rail-more", "aria-label": `${text.sessionActions}: ${title}` }, icon("more"));
    const actions = menu([
      [text.rename, () => {
        this.renaming = session.id;
        this.#draw();
      }],
      [text.exportSession, () => this.onExport(session, "session")],
      [text.exportInput, () => this.onExport(session, "input")],
      [text.delete, () => this.onDelete(session)],
    ]);
    this.menus.wire(button, actions);
    const busy = this.working?.has(session.id);
    return el("li", { class: `rail-item menu-anchor${session.id === this.current ? " is-current" : ""}${busy ? " is-working" : ""}`,
      title: busy ? "The agent is working" : undefined }, link, button, actions);
  }

  /**
   * @param {Session} session
   * @param {string} title
   */
  #renameForm(session, title) {
    const input = /** @type {HTMLInputElement} */ (el("input", { type: "text", value: title, maxlength: "200", "aria-label": text.renameLabel }));
    const form = el("form", { class: "rail-rename" }, input);
    let done = false;
    /** @param {boolean} save @param {boolean} refocus (not when focus went elsewhere on its own: a blur) */
    const finish = async (save, refocus = true) => {
      if (done) return;
      done = true;
      const value = input.value.trim();
      this.renaming = "";
      this.#draw(); // the old title until the server has the new one (the app redraws with what it saved)
      if (refocus) this.#focusItem(session.id);
      if (save && value && value !== title) await this.onRename(session.id, value);
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void finish(true);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void finish(false);
      }
    });
    // Focus left (a click on another session, say): finish a moment later, so the click lands on the list as it was.
    input.addEventListener("blur", () => setTimeout(() => void finish(true, false), 150));
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return form;
  }

  /** @param {string} sessionId */
  #focusItem(sessionId) {
    const link = /** @type {HTMLElement | null} */ (this.list.querySelector(`a[href="${`#${sessionId}`}"]`));
    link?.focus();
  }
}

/** @param {MouseEvent} event A click that should stay in this tab (not middle, not with a modifier). */
function isPlainClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * The corner above New: the logo and the name, each as site.json says (server/serve.mjs puts them on <html>:
 * data-name, data-logo, data-show-name, data-show-logo); nothing when both are off.
 */
function brand() {
  const site = document.documentElement.dataset;
  const name = site.showName !== "0" && text.appName ? text.appName : "";
  const logo = site.showLogo !== "0" && site.logo ? el("img", { src: site.logo, alt: name ? "" : text.appName }) : null;
  return logo || name ? el("div", { class: "brand" }, logo, name ? el("span", {}, name) : null) : null;
}
