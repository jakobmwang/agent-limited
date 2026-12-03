// @ts-check
/**
 * The left rail: a new chat, and every chat kept in this browser grouped by date (each can be renamed or
 * deleted). Chats are plain links (#id), so they open in a new tab with a middle click like any link.
 */

import { groupByDate } from "../core/history.js";
import { el, icon } from "./dom.js";
import { menu } from "./menu.js";
import { text } from "./strings.js";

/** @typedef {import("./menu.js").Menus} Menus */
/** @typedef {import("./theme.js").Theme} Theme */

/** @typedef {import("../core/protocol.js").Chat} Chat */

const PERIOD_NAMES = { today: text.periodToday, yesterday: text.periodYesterday, week: text.periodWeek, older: text.periodOlder };

export class RailView {
  /**
   * @param {{onOpen: (chatId: string | null) => void, onRename: (chatId: string, title: string) => Promise<boolean>,
   *          onDelete: (chat: Chat) => void, menus: Menus}} options
   */
  constructor({ onOpen, onRename, onDelete, menus }) {
    this.onOpen = onOpen;
    this.onRename = onRename;
    this.onDelete = onDelete;
    /** @type {Chat[]} */
    this.chats = [];
    /** @type {string | null} */
    this.current = null;
    this.renaming = "";
    this.menus = menus;
    this.stale = false; // the list changed while a menu or a rename was open: redraw once they close

    const newChat = el("a", { href: "#", class: "rail-new" }, icon("plus"), el("span", {}, text.newChat));
    this.newChat = newChat;
    newChat.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(null);
      }
    });
    this.list = el("nav", { class: "rail-chats", "aria-label": text.chats });
    this.query = "";
    this.search = /** @type {HTMLInputElement} */ (el("input", { type: "search", class: "ui-rail-search",
      placeholder: "Search chats", "aria-label": "Search chats" }));
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.#drawList();
    });
    this.element = el("div", { class: "rail-inner" },
      el("div", { class: "rail-top" }, brand(), newChat, this.search),
      this.list);
  }

  /** A menu closed: redraw now if the list changed while it was open. */
  menuClosed() {
    if (this.stale && !this.renaming) {
      queueMicrotask(() => !this.menus.open && !this.renaming && !document.querySelector("dialog[open]") && this.#draw());
    }
  }

  /**
   * @param {Chat[]} chats
   * @param {string | null} current
   * @param {Set<string>} [working] the chats whose agent is at work now (marked in the list)
   */
  update(chats, current, working = new Set()) {
    this.chats = chats;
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
    this.search.hidden = this.chats.length < 4 && !this.query; // a few chats need no search
    if (!this.chats.length) {
      this.list.replaceChildren(el("p", { class: "rail-empty" }, text.noChats));
      return;
    }
    const shown = this.query ? this.chats.filter((chat) => chat.title.toLowerCase().includes(this.query)) : this.chats;
    if (!shown.length) {
      this.list.replaceChildren(el("p", { class: "rail-empty" }, "No chat has that in its title."));
      return;
    }
    const groups = groupByDate(shown, new Date());
    this.list.replaceChildren(...groups.map(({ period, chats }) => {
      const id = `period-${period}`;
      return el("section", { class: "rail-group", "aria-labelledby": id },
        el("h2", { id, class: "rail-period" }, PERIOD_NAMES[period]),
        el("ul", {}, ...chats.map((chat) => this.#item(chat))));
    }));
  }

  /** @param {Chat} chat */
  #item(chat) {
    const title = chat.title || text.untitled;
    if (this.renaming === chat.id) return el("li", { class: "rail-item is-renaming" }, this.#renameForm(chat, title));
    const link = el("a", { href: `#${chat.id}`, class: "rail-link",
      "aria-current": chat.id === this.current ? "page" : undefined }, title);
    link.addEventListener("click", (event) => {
      if (isPlainClick(event)) {
        event.preventDefault();
        this.onOpen(chat.id);
      }
    });
    const button = el("button", { type: "button", class: "rail-more", "aria-label": `${text.chatActions}: ${title}` }, icon("more"));
    const actions = menu([
      [text.rename, () => {
        this.renaming = chat.id;
        this.#draw();
      }],
      [text.delete, () => this.onDelete(chat)],
    ]);
    this.menus.wire(button, actions);
    const busy = this.working?.has(chat.id);
    return el("li", { class: `rail-item menu-anchor${chat.id === this.current ? " is-current" : ""}${busy ? " is-working" : ""}`,
      title: busy ? "The agent is working" : undefined }, link, button, actions);
  }

  /**
   * @param {Chat} chat
   * @param {string} title
   */
  #renameForm(chat, title) {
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
      if (refocus) this.#focusItem(chat.id);
      if (save && value && value !== title) await this.onRename(chat.id, value);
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
    // Focus left (a click on another chat, say): finish a moment later, so the click lands on the list as it was.
    input.addEventListener("blur", () => setTimeout(() => void finish(true, false), 150));
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return form;
  }

  /** @param {string} chatId */
  #focusItem(chatId) {
    const link = /** @type {HTMLElement | null} */ (this.list.querySelector(`a[href="${`#${chatId}`}"]`));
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
