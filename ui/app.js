// @ts-check
// The dashboard shell: left navigation, hash routes, keyboard (`/`, j/k), the browser's time zone, the memory pipeline alert banner. Pages live in ui/pages/.
import { Component, render } from "./vendor/preact.module.js";
import { html } from "./lib/view.js";
import { link, route } from "./lib/url.js";
import { browserTz } from "./lib/format.js";
import { get } from "./lib/api.js";
import { Overview } from "./pages/overview.js";
import { Inbox } from "./pages/inbox.js";
import { Conversations } from "./pages/conversations.js";
import { Conversation } from "./pages/conversation.js";
import { Memories } from "./pages/memories.js";
import { Memory } from "./pages/memory.js";
import { Reflection } from "./pages/reflection.js";
import { Cost } from "./pages/cost.js";
import { Routing } from "./pages/routing.js";
import { Models } from "./pages/models.js";
import { Errors } from "./pages/errors.js";
import { Tools } from "./pages/tools.js";
import { Compare } from "./pages/compare.js";
import { Annotations } from "./pages/annotations.js";
import { Settings } from "./pages/settings.js";

/** @typedef {{ id: string | null, state: Record<string, string>, tz: string }} PageProps */

/** @type {{ key: string, title: string, view: (p: PageProps) => any }[]} */
export const PAGES = [
  { key: "overview", title: "Overview", view: Overview },
  { key: "inbox", title: "Inbox", view: Inbox },
  { key: "conversations", title: "Conversations", view: (p) => (p.id === null ? html`<${Conversations} ...${p} />` : html`<${Conversation} id=${p.id} tz=${p.tz} />`) },
  { key: "memories", title: "Memory", view: (p) => (p.id === null ? html`<${Memories} ...${p} />` : html`<${Memory} ...${p} id=${p.id} />`) },
  { key: "reflection", title: "Reflection", view: Reflection },
  { key: "cost", title: "Cost", view: Cost },
  { key: "routing", title: "Routing", view: Routing },
  { key: "models", title: "Models", view: Models },
  { key: "errors", title: "Errors", view: Errors },
  { key: "tools", title: "Tools", view: Tools },
  { key: "compare", title: "Compare", view: Compare },
  { key: "annotations", title: "Annotations & eval", view: Annotations },
  { key: "settings", title: "Settings", view: Settings },
];

const tz = browserTz();

/** @typedef {{ code: string, message: string }} SensorAlert */

/**
 * Memory Stage 1c: the open sensor alerts above every page, each with a link to Overview; nothing when none. Text children only (ui rule 1).
 * @param {SensorAlert[]} alerts
 */
export function alertBanner(alerts) {
  if (!alerts.length) return null;
  return html`<div class="alert-banner" role="status">
    <strong>Memory pipeline</strong>
    <ul>${alerts.map((a) => html`<li key=${a.code}>${a.message} <a href=${link("overview")}>See Overview</a></li>`)}</ul>
  </div>`;
}

/** @extends {Component<{}, { hash: string, alerts: SensorAlert[] }>} */
class App extends Component {
  constructor() {
    super();
    this.state = { hash: location.hash, alerts: [] };
    // fetched on load and on every route change; a failed fetch keeps the last answer (the page shows its own error)
    this.loadAlerts = () => {
      get("sensors").then((b) => this.setState({ alerts: b.alerts ?? [] }), () => {});
    };
    this.onHash = () => {
      this.setState({ hash: location.hash });
      this.loadAlerts();
      document.getElementById("main")?.focus({ preventScroll: true });
      scrollTo(0, 0);
    };
  }
  componentDidMount() {
    this.loadAlerts();
    addEventListener("hashchange", this.onHash);
    addEventListener("keydown", onKey);
  }
  componentWillUnmount() {
    removeEventListener("hashchange", this.onHash);
    removeEventListener("keydown", onKey);
  }
  render() {
    const r = route(this.state.hash);
    const page = PAGES.find((p) => p.key === r.page);
    document.title = `${page?.title ?? "Not found"} · Commons`;
    return html`<a class="skip" href="#main" onClick=${skip}>Skip to content</a>
      <nav class="nav" aria-label="Pages">
        <p class="brand">Commons</p>
        <ul>${PAGES.map((p) => html`<li><a href=${link(p.key)} aria-current=${p.key === r.page ? "page" : undefined}>${p.title}</a></li>`)}</ul>
        <p class="tz" title="Times and days are shown in this zone">${tz}</p>
      </nav>
      <main id="main" tabindex="-1">${alertBanner(this.state.alerts)}${page ? html`<${page.view} key=${this.state.hash} id=${r.id} state=${r.state} tz=${tz} />` : html`<h1>Not found</h1><p class="empty">No page "${r.page}". Pick one on the left.</p>`}</main>`;
  }
}

/** The skip link moves focus without touching the hash (the hash is the route). @param {MouseEvent} e */
function skip(e) {
  e.preventDefault();
  document.getElementById("main")?.focus();
}

/** `/` focuses the page's search; j/k move between list rows (§7.2). Typing in a field is left alone. @param {KeyboardEvent} e */
function onKey(e) {
  const t = /** @type {HTMLElement} */ (e.target);
  if (e.ctrlKey || e.metaKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
  if (e.key === "/") {
    const search = /** @type {HTMLElement | null} */ (document.querySelector("[data-search]"));
    if (search) {
      e.preventDefault();
      search.focus();
    }
    return;
  }
  if (e.key !== "j" && e.key !== "k") return;
  const rows = /** @type {HTMLElement[]} */ ([...document.querySelectorAll("a[data-row]")]);
  if (!rows.length) return;
  const at = rows.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const next = at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + (e.key === "j" ? 1 : -1)));
  rows[next]?.focus();
  e.preventDefault();
}

const root = document.getElementById("app");
if (root) {
  root.textContent = "";
  render(html`<${App} />`, root);
}
