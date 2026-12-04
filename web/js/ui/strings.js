// @ts-check
/** Every piece of text the interface shows, in one place, so the interface can be translated. */
export const text = Object.freeze({
  // the page's name (site.json, else its default in server/serve.mjs, which puts it on <html>)
  appName: document.documentElement.dataset.name ?? "",

  // The rail
  sessions: "Sessions",
  newSession: "New session",
  noSessions: "No sessions yet",
  periodToday: "Today",
  periodYesterday: "Yesterday",
  periodWeek: "Previous 7 days",
  periodOlder: "Older",
  untitled: "New session",
  sessionActions: "Session actions",
  rename: "Rename",
  renameLabel: "New name for the session",
  export: "Export",
  exportSession: "Full session (JSON)",
  exportContext: "Context only (text)",
  delete: "Delete",
  cancel: "Cancel",

  // The session
  emptyTitle: "Ready?",
  jumpToLatest: "Jump to latest",
  copyAnswer: "Copy answer",
  /** @param {number} seconds */
  thoughtFor: (seconds) => `Thought for ${seconds} s`,
  thought: "Thought",
  messagePlaceholder: "A task or a question…",
  messageLabel: "Message",
  send: "Send",
  stop: "Stop",
  stopping: "Stopping…",
  you: "You",
  assistant: "Agent",
  thinkingNow: "Thinking…",
  /** What a tool is called on its card. @type {Record<string, string>} */
  toolNames: { run_js: "JavaScript", read_file: "read_file", write_file: "write_file", edit_file: "edit_file", run_app: "run_app",
    view_image: "view_image", fetch_url: "fetch_url", read_url: "read_url", open_page: "open_page", sessions: "sessions" },
  /** @param {string} name */
  toolWriting: (name) => `Writing ${name}…`,
  /** @param {string} name */
  toolQueued: (name) => `Waiting to run ${name}…`,
  /** @param {string} name */
  toolRunning: (name) => `Running ${name}…`,
  /** @param {string} name @param {number | undefined} seconds */
  toolRan: (name, seconds) => (seconds === undefined ? `Ran ${name}`
    : `Ran ${name} · ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`),
  /** @param {string} name */
  toolFailed: (name) => `${name} failed`,
  toolStopped: "Stopped",
  /** @param {string} name */
  toolNotRun: (name) => `${name} has not run yet`,
  toolCode: "Code",
  toolValue: "Returned",
  toolConsole: "Console",
  toolError: "Error",
  toolNote: "Note",
  chartAlt: "Chart drawn by the code",
  stopped: "Stopped.",
  table: "Table",
  imageLink: (alt) => `Image: ${alt || "untitled"}`,
  copy: "Copy",
  copied: "Copied",
  writing: "The agent is writing…",

  // What went wrong, and the way forward
  // What a call did with files
  toolFiles: "Files",
  /** @param {string} name */
  wroteFile: (name) => `Wrote ${name}`,
  /** @param {string} name */
  readFile: (name) => `Read ${name}`,
  /** @param {number} count */
  moreFiles: (count) => `and ${count} more`,
  // Web pages (fetch_url)
  fetchWriting: "Writing a web address…",
  fetchQueued: "Waiting to fetch a page…",
  /** @param {string} host */
  fetching: (host) => `Fetching ${host}…`,
  /** @param {string} host @param {number | undefined} status */
  fetched: (host, status) => (status && status >= 400 ? `Fetched ${host} (${status})` : `Fetched ${host}`),
  /** @param {string} host */
  fetchRedirected: (host) => `${host} sent the request to another site`,
  /** @param {string} host */
  /** @param {string} host @param {number} [status] */
  fetchFailed: (host, status) => `${host ? `Could not fetch ${host}` : "Could not fetch the page"}${status ? ` (${status})` : ""}`,
  fetchNotRun: "The page has not been fetched yet",
  fetchAddress: "Address",
  fetchFrom: "Fetched from",
  fetchGot: "What the model got",
  fetchNothing: "(no text)",
  fetchSentOn: "Redirect destination",
  fetchStyles: "Stylesheets fetched with it",
  fetchStylesMissed: "Stylesheets not fetched",

  // Files
  attachFiles: "Attach files",
  /** @param {string | null} name */
  attachedFiles: "Attached files",
  /** @param {string} name */
  removeFile: (name) => `Remove ${name}`,
  uploading: "Uploading…",
  uploadFailed: "Could not upload.",
  sendWaits: "Send (waiting for files)",
  // File history
  /** @param {number} bytes */
  size: (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MiB`),
  notSaved: "Not saved",
  /** @param {string} code */
  failed: (code) => ({
    bad_response: "Unreadable reply from the model.",
    internal: "Server error.",
    not_found: "This session no longer exists.",
    unknown_files: "An attached file no longer exists. Remove it and send again.",
    max_tokens: "Output limit reached.",
    refusal: "Stopped by the model's API.",
  })[code] || "Something went wrong.",
});
