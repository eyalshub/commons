import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { bodyView, jsonView } from "../ui/lib/json-view.js";
import { table } from "../ui/lib/view.js";
import { conversationTable } from "../ui/pages/conversations.js";
import { Conversation, eventView, requestView, toolView } from "../ui/pages/conversation.js";
import { view as overviewView } from "../ui/pages/overview.js";
import { inboxSections, sectionView } from "../ui/pages/inbox.js";
import { listView, Preview } from "../ui/pages/memories.js";
import { Act, detailView } from "../ui/pages/memory.js";
import { textOf, texts, walk } from "./helpers/vnodes.ts";

const PAYLOADS = ["<script>alert(1)</script>", '<img src=x onerror="alert(2)">', "javascript:alert(3)", "</textarea><b>x</b>"];
const all = PAYLOADS.join(" ");

/** The rendered tree holds the payloads only as text: no raw HTML, no markup built from them, no link or handler carrying them. */
function expectTextOnly(tree: unknown, payloads = PAYLOADS) {
  const nodes = walk(tree);
  expect(nodes.length).toBeGreaterThan(0);
  for (const n of nodes) {
    expect(n.props.dangerouslySetInnerHTML, "dangerouslySetInnerHTML").toBeUndefined();
    expect(["script", "img", "textarea", "iframe", "object", "embed", "style"]).not.toContain(n.type);
    for (const [k, v] of Object.entries(n.props)) {
      if (k.startsWith("on") && v !== undefined) expect(typeof v, `${String(n.type)}.${k}`).toBe("function");
      if ((k === "href" || k === "src" || k === "action") && typeof v === "string") expect(v, `${String(n.type)}.${k}`).toMatch(/^(#\/|\/_commons\/)/);
    }
  }
  const text = textOf(tree);
  for (const p of payloads) expect(text).toContain(p);
  // each payload reaches the DOM inside a text child, never split into elements
  for (const p of payloads) expect(texts(tree).some((t) => t.text.includes(p)), p).toBe(true);
}

describe("XSS (Review Focus 4)", () => {
  test("XSS: bodies, memory content, tool names, event messages and errors with <script>, <img onerror>, javascript: and </textarea> render only as text through json-view and the table cells (Review Focus 4)", () => {
    // a request body as stored (masked JSON text), and as a non-JSON text
    const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: all }], [PAYLOADS[0]!]: PAYLOADS[1] });
    expectTextOnly(bodyView({ text: body, truncated: false, length: body.length }, { fullHref: "/_commons/api/v1/requests/r1?full=1" }));
    expectTextOnly(bodyView({ text: `not json ${all}`, truncated: true, length: 9_999_999 }, { fullHref: "/_commons/api/v1/requests/r1?full=1" }));
    expectTextOnly(jsonView({ tools: [{ name: PAYLOADS[0], description: PAYLOADS[3] }], keys: { [PAYLOADS[2]!]: [PAYLOADS[1], 1, null, true] } }));

    // table cells, ids that look like links
    expectTextOnly(table({ columns: [PAYLOADS[0]!], rows: [{ key: "1", href: `#/conversations/${encodeURIComponent(PAYLOADS[2]!)}`, cells: [all, { text: PAYLOADS[1]! }] }] }));
    expectTextOnly(
      table(
        conversationTable(
          [{ id: PAYLOADS[2], client: PAYLOADS[0], profile: PAYLOADS[1], project: PAYLOADS[3], project_source: all, bound_model: all, first_at: null, last_at: null, turns: 1, requests: 1, errors: 0, flags: 0, cost: null, cost_unknown_rows: 1 }],
          "UTC",
        ),
      ),
    );

    // a request in a conversation timeline: context items with memory titles, its typed error, tool calls and events
    const request = {
      id: "r1", seq: 1, at: "2026-10-25T10:00:00.000Z", endpoint: "messages", origin: "client", purpose: null, requested_model: PAYLOADS[0], served_model: PAYLOADS[1], served_provider: "p",
      stream: 1, usage_input: 10, usage_output: 5, cache_read: 0, cache_write: 0, first_byte_ms: 100, duration_ms: 200, stop_reason: PAYLOADS[3], switched_from: PAYLOADS[2],
      ok: false, context_status: "ok", route_source: all, provider_kind: "anthropic", translated: false, commons_ms: 3, identity_ms: 1, route_ms: 1, context_ms: 1, embed_ms: null,
      cost: null, cost_reported: false, cost_unknown_reason: "no_price", cache_break: true,
      context_items: [{ memory_id: PAYLOADS[2], rank: 1, score: 0.5, cosine: 0.4, keyword: 1, injected: true, memory_title: all, memory_deleted: false }],
      error: { code: PAYLOADS[0], owner: "upstream", retry: 0, message: all },
    };
    expectTextOnly(requestView(request, "UTC"));
    expectTextOnly(toolView({ request_id: "r1", tool_use_id: PAYLOADS[2], name: PAYLOADS[0], arguments_json: JSON.stringify({ q: PAYLOADS[1] }), result_request_id: "r2", result_text: PAYLOADS[3] }));
    expectTextOnly(eventView({ id: 1, at: "2026-10-25T10:00:00.000Z", kind: "error", code: PAYLOADS[0], owner: "commons", message: all, json: JSON.stringify({ e: PAYLOADS[1] }) }, "UTC"));

    // the inbox: memory content, annotation notes, error codes
    const inbox = {
      week: "2026-W43",
      unassigned: [{ id: "m1", kind: "fact", title: PAYLOADS[0], content: all, updated_at: "2026-10-25T10:00:00.000Z" }],
      open_annotations: [{ id: "a1", target_kind: "request", target_id: PAYLOADS[2], label: "bad_answer", ref_id: null, note: all, created_at: "2026-10-25T10:00:00.000Z" }],
      new_error_codes: [{ code: all, owner: "commons", kind: "error", first_at: "2026-10-25T10:00:00.000Z", last_at: "2026-10-25T10:00:00.000Z", count: 2 }],
      ui_memory: [], parked: [], baseline_sample: [], threshold_breaches: [], conversation_splits: [],
    };
    const sections = inboxSections(inbox, "UTC");
    expectTextOnly(sections.map(sectionView));
  });

  test("a hidden memory_baseline arm shows why, never a value", () => {
    const hidden = "a memory_baseline arm awaiting its verdict: body, usage, cost and duration are hidden until POST eval/results";
    const r = { id: "r9", seq: 2, at: "2026-10-25T10:00:00.000Z", origin: "commons", purpose: "dashboard.eval", served_model: "m", usage_input: null, usage_output: null, cache_read: null, cache_write: null,
      cost: null, cost_reported: false, cost_unknown_reason: null, first_byte_ms: null, duration_ms: null, cache_break: false, context_items: [], error: null, ok: true, hidden };
    const text = textOf(requestView(r, "UTC"));
    expect(text).toContain(hidden);
    expect(text).not.toContain("unknown"); // no cost line at all, not even "unknown"
  });

  test("XSS through the class components and page bodies: the conversation detail (header, prompts, reflection runs, events) and the Overview body", () => {
    const request = { id: "r1", seq: 1, at: "2026-10-25T10:00:00.000Z", origin: "client", served_model: PAYLOADS[1], ok: false, error: { code: PAYLOADS[0], owner: "upstream", message: all }, context_items: [], cost: null, cost_unknown_reason: "error", cache_break: false };
    const page = {
      conversation: { id: PAYLOADS[2], client: PAYLOADS[0], client_version: PAYLOADS[1], profile: PAYLOADS[3], project: all, project_source: all, bound_model: all, first_at: null, last_at: null, turn_count: 1, request_count: 1, reflected_through: 0, last_failure: all },
      turns: [{ id: "t1", idx: 1, status: PAYLOADS[3], prompt_text: all, requests: [request] }],
      unturned: [{ ...request, id: "r2", seq: 2, purpose: all }],
      tool_calls: [{ request_id: "r1", tool_use_id: PAYLOADS[2], name: PAYLOADS[0], arguments_json: all, result_request_id: null, result_text: all }],
      next: null,
      reflection_runs: [{ id: "rr1", at: "2026-10-25T10:00:00.000Z", from_turn: 1, to_turn: 1, memories_returned: 1, saved: 0, unchanged: 0, failed: 1, failure: all, model: PAYLOADS[1], ms: 5, prompt_hash: all }],
      events: [{ id: 1, at: "2026-10-25T10:00:00.000Z", kind: "error", code: PAYLOADS[0], owner: all, message: all, json: null }],
    };
    const detail = new Conversation({ id: PAYLOADS[2]!, tz: "UTC" });
    detail.state = { pages: [page], error: new Error(all), loading: false };
    expectTextOnly(detail.render());

    const zero = { requests: 1, turns: 1, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 1 }, context: { ok: 1 }, open_flags: 0 };
    expectTextOnly(
      overviewView({
        overview: {
          range: { from: "2026-10-19", to: "2026-10-25", tz: "UTC" }, spend: { agent: 0, side: 0, overhead: 0, unknown_rows: 1 },
          profiles: { [PAYLOADS[0]!]: zero, [PAYLOADS[1]!]: zero, [all]: zero }, top_conversations: [{ id: all, cost: 0, unknown_rows: 1 }], inbox_count: 0,
          storage: { db_bytes: 1, trajectories_bytes: 0, requests_per_day_30d: 1, bytes_per_day: 1, projected_bytes_30d: 1, warn: false },
        },
        metrics: { metrics: { cache_breaks: { value: null, reason: all, warn: true } } },
        cost: { groups: [{ key: PAYLOADS[3], agent: 1, side: 0, overhead: 0 }] },
      }),
      [PAYLOADS[0]!, PAYLOADS[1]!, all],
    );
  });

  test("XSS through the Memory pages: list, preview, detail (value, chain, audit diff, decisions, retrievals) and every action's dialog and answer", () => {
    const memory = {
      id: PAYLOADS[2], kind: "fact", project: PAYLOADS[3], title: PAYLOADS[0], content: all, state: "active", valid_from: "2026-10-01", superseded_by: null, confidence: 55,
      source_conversation_id: "cv1", recorded_by: PAYLOADS[1], has_embedding: false, created_at: "2026-10-25T10:00:00.000Z", updated_at: "2026-10-25T10:00:00.000Z", last_reviewed_at: null, source: all,
    };
    expectTextOnly(listView({ items: [memory], next: "c2" }, { q: all, cursor: "c1" }, "UTC"));
    const preview = new Preview({ project: PAYLOADS[3] });
    preview.state = { ...preview.state, q: all, project: PAYLOADS[3]!, step: "confirm", est: { parts: [], total_usd: 0, spent_today: 0, cap: 1, refusal: all } };
    expectTextOnly(preview.render());
    preview.state = { ...preview.state, q: all, project: PAYLOADS[3]!, step: "done", items: [{ ...memory, score: 0.5, cosine: 0.4, keyword: 1, injected: true }, { ...memory, id: "m2", injected: false }], error: new Error(all) };
    expectTextOnly(preview.render());

    const detail = {
      memory, deleted: false,
      chain: [{ ...memory, id: "m2", state: "superseded", superseded_by: PAYLOADS[2], content: all }],
      audit: [{ id: "a1", action: "supersede", reason: all, at: "2026-10-25T10:00:00.000Z", source: PAYLOADS[1], before: { title: PAYLOADS[0], content: PAYLOADS[3], embedding: [1] }, after: { title: PAYLOADS[1], content: all, embedding: null } }],
      decisions: [{ id: "sd1", at: "2026-10-25T10:00:00.000Z", source: PAYLOADS[0], reflection_run_id: PAYLOADS[2], outcome: PAYLOADS[1], relationship: PAYLOADS[3], judge: all, judge_ms: 3, candidates: 1, best_json: all, error_code: all }],
      source_conversation: { id: PAYLOADS[2], client: PAYLOADS[0], project: all, first_at: null, last_at: null, profile: PAYLOADS[1] },
      injected: [{ request_id: PAYLOADS[0], conversation_id: PAYLOADS[2], turn_id: PAYLOADS[1], at: "2026-10-25T10:00:00.000Z", rank: 1, score: 0.5, cosine: 0.4, keyword: 1, injected: true }],
      below_floor: [{ request_id: all, conversation_id: PAYLOADS[3], turn_id: null, at: "2026-10-25T10:00:00.000Z", rank: 9, score: 0.1, cosine: 0.1, keyword: 0, injected: false }],
    };
    expectTextOnly(detailView(detail, "UTC", () => {}));
    expectTextOnly(detailView({ ...detail, memory: null, deleted: true, chain: [], audit: [{ ...detail.audit[0], action: "remove" }] }, "UTC", () => {}), [PAYLOADS[0]!, PAYLOADS[3]!, all]);

    // each action's form, its confirmation (with the payloads typed in) and the server's answer or refusal
    for (const action of ["add", "correct", "move", "delete", "restore", "undelete", "flag"]) {
      const act = new Act({ action, id: PAYLOADS[2]!, memory, chain: detail.chain, onDone: () => {} });
      const input = { kind: "fact", title: PAYLOADS[0], content: all, project: PAYLOADS[3], label: "other", note: all };
      expect(walk(act.render()).length).toBeGreaterThan(0);
      act.state = { ...act.state, step: "confirm", input };
      expectTextOnly(act.render(), []); // inputs hold typed text as values; the structure is what is checked
      act.state = { ...act.state, est: { parts: [{ call: "judge", model: PAYLOADS[0], input_tokens: 1, output_tokens: 1, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: all }, estError: new Error(PAYLOADS[1]) };
      if (["add", "correct"].includes(action)) {
        expectTextOnly(act.render(), [PAYLOADS[1]!]);
        act.state = { ...act.state, estError: null };
        expectTextOnly(act.render(), [PAYLOADS[0]!, all]);
      }
      act.state = { ...act.state, est: null, estError: null };
      act.state = { ...act.state, step: "done", result: { live: { ...memory }, note: all }, error: null };
      expectTextOnly(act.render());
      act.state = { ...act.state, step: "confirm", result: null, error: new Error(`conflict: ${all}`) };
      expectTextOnly(act.render());
    }
  });

  test("no ui source writes HTML or evaluates strings", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? (n === "vendor" ? [] : files(p)) : [p];
      });
    const banned = [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /dangerouslySetInnerHTML/, /document\.write/, /\beval\(/, /new Function/, /style=/, /<script>[^<]/];
    const sources = files("ui").filter((f) => /\.(js|html)$/.test(f));
    expect(sources.length).toBeGreaterThan(5);
    for (const f of sources) {
      const src = readFileSync(f, "utf8");
      for (const b of banned) expect(b.test(src), `${f} matches ${b}`).toBe(false);
    }
  });
});
