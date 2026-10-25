// @ts-check
// Inbox (§7.1, §13 step 2): what needs me? Every list from `GET inbox`, each with what fills it when empty, and the week's memory_baseline sample.
import { html, Load, table, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { metricText, num } from "../lib/format.js";

/** A link to a conversation as a cell. @param {string | null | undefined} id */
const conv = (id) => (id ? { text: id, href: link("conversations", id) } : "—");

/**
 * The Inbox as titled table models, in §7.1 order, the baseline sample last.
 * @param {any} inbox @param {string} tz
 * @returns {{ key: string, title: string, table: import("../lib/view.js").TableModel & { empty: string } }[]}
 */
export function inboxSections(inbox, tz) {
  return [
    {
      key: "unassigned", title: "Memories with no project",
      table: {
        columns: ["Title", "Kind", "Content", "Updated"],
        rows: inbox.unassigned.map((/** @type {any} */ m) => ({ key: m.id, href: link("memories", m.id), cells: [m.title, m.kind, m.content, whenCell(m.updated_at, tz)] })),
        empty: "No memory waits for a project. Reflection files a memory under _unassigned when its conversation had none; you move it to a project from the Memory page.",
      },
    },
    {
      key: "open_annotations", title: "Open flags",
      table: {
        columns: ["Label", "Target", "Id", "Expected", "Note", "Flagged"],
        rows: inbox.open_annotations.map((/** @type {any} */ a) => ({
          key: a.id, cells: [a.label, a.target_kind, a.target_kind === "conversation" ? conv(a.target_id) : a.target_id, a.ref_id ?? "—", a.note ?? "—", whenCell(a.created_at, tz)],
        })),
        empty: "No open flag. A flag set on a request, turn, conversation or memory (with a label and a line) waits here until it is resolved.",
      },
    },
    {
      key: "new_error_codes", title: "Error codes first seen this week",
      table: {
        columns: ["Code", "Owner", "Kind", "First seen", "Last seen", "Count"],
        rows: inbox.new_error_codes.map((/** @type {any} */ e) => ({ key: `${e.code}|${e.owner}|${e.kind}`, cells: [e.code, e.owner ?? "—", e.kind, whenCell(e.first_at, tz), whenCell(e.last_at, tz), { text: num(e.count), cls: "num" }] })),
        empty: `No error, refusal or auth code appeared for the first time in ${inbox.week}. A code never seen before this week lands here.`,
      },
    },
    {
      key: "threshold_breaches", title: "Warnings (last 7 days)",
      table: {
        columns: ["Metric", "Value"],
        rows: inbox.threshold_breaches.map((/** @type {any} */ b) => ({ key: b.name, cls: "warn", cells: [b.name.replaceAll("_", " "), metricText(b.name, b)] })),
        empty: "No metric crossed its warning threshold over the last 7 days (thresholds: dashboard.thresholds, or the §8 defaults).",
      },
    },
    {
      key: "ui_memory", title: "Chat UIs sending their own memory",
      table: {
        columns: ["Conversation", "Profile", "Requests", "Last"],
        rows: inbox.ui_memory.map((/** @type {any} */ u) => ({ key: u.conversation_id, href: link("conversations", u.conversation_id), cells: [u.conversation_id, u.profile ?? "agent", { text: num(u.requests), cls: "num" }, whenCell(u.last_at, tz)] })),
        empty: "No chat request this week carried the UI's own memory. When LibreChat or Open WebUI inject theirs next to Commons', the conversation shows here.",
      },
    },
    {
      key: "parked", title: "Reflection parked",
      table: {
        columns: ["Conversation", "Project", "Reflected through turn", "Last"],
        rows: inbox.parked.map((/** @type {any} */ c) => ({ key: c.id, href: link("conversations", c.id), cells: [c.id, c.project ?? "—", { text: num(c.reflected_through), cls: "num" }, whenCell(c.last_at, tz)] })),
        empty: "No conversation is parked. Reflection parks one when saving its memories fails, and retries it later.",
      },
    },
    {
      key: "conversation_splits", title: "Conversation splits (last 7 days)",
      table: {
        columns: ["Earlier", "Later", "Kind", "Profile", "Project"],
        rows: inbox.conversation_splits.map((/** @type {any} */ p) => ({ key: `${p.a}|${p.b}`, cells: [conv(p.a), conv(p.b), p.kind, p.profile ?? "agent", p.project ?? "—"] })),
        empty: "No conversation split in two. A chat whose history was trimmed, or whose key changed mid-history, shows here as a pair.",
      },
    },
    {
      key: "baseline_sample", title: `memory_baseline sample for ${inbox.week}`,
      table: {
        columns: ["Request", "Conversation", "At", "Injected memories"],
        rows: inbox.baseline_sample.map((/** @type {any} */ r) => ({ key: r.request_id, href: link("conversations", r.conversation_id), cells: [r.request_id, conv(r.conversation_id), whenCell(r.at, tz), r.memory_ids.join(", ")] })),
        empty: "No sample yet: it draws 5 turn-starting requests that had a memory injected, from before this week. Requests with injected memories fill it.",
      },
    },
  ];
}

/** @param {ReturnType<typeof inboxSections>[number]} s */
export const sectionView = (s) => html`<section class="inbox" aria-labelledby=${`s-${s.key}`}>
  <h2 id=${`s-${s.key}`}>${s.title} <span class="count">${`(${s.table.rows.length})`}</span></h2>
  ${table(s.table)}
</section>`;

/** @param {import("../app.js").PageProps} p */
export function Inbox({ tz }) {
  return html`<h1>Inbox</h1>
    <p class="muted">The weekly pass (§13): triage memories with no project, read the flags and the warnings, flag the memory_baseline sample. Flagging comes with the Annotations page (stage 6).</p>
    <${Load} load=${() => get("inbox")} poll view=${(/** @type {any} */ d) => inboxSections(d, tz).map(sectionView)} />`;
}
