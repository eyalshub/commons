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
    detail.state = { pages: [page], error: new Error(all), loading: false, marks: {} };
    expectTextOnly(detail.render());

    const zero = { requests: 1, turns: 1, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 1 }, context: { ok: 1 }, open_flags: 0 };
    expectTextOnly(
      overviewView({
        overview: {
          range: { from: "2026-10-19", to: "2026-10-25", tz: "UTC" }, spend: { agent: 0, side: 0, overhead: 0, unknown_rows: 1 },
          profiles: { [PAYLOADS[0]!]: zero, [PAYLOADS[1]!]: zero, [all]: zero }, top_conversations: [{ id: all, cost: 0, unknown_rows: 1 }], inbox_count: 0,
          storage: { db_bytes: 1, trajectories_bytes: 0, requests_per_day_30d: 1, bytes_per_day: 1, projected_bytes_30d: 1, warn: false },
          spend_today: { day: all, spent: 5, warn_usd: 1, hard_usd: 3, allowed_usd: 0, limit_usd: 3 },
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

import { listView as reflectionList, runView } from "../ui/pages/reflection.js";
import { view as costView } from "../ui/pages/cost.js";
import { view as modelsView, groupView } from "../ui/pages/models.js";
import { view as errorsView } from "../ui/pages/errors.js";
import { annotationView, evalRunView, listView as annotationList, Verdict } from "../ui/pages/annotations.js";
import { view as settingsView } from "../ui/pages/settings.js";

describe("XSS through the stage 6 pages (Review Focus 4)", () => {
  const T = "2026-10-25T10:00:00.000Z";
  const P = PAYLOADS;

  test("Reflection: runs, parked, maintenance events, a run's decisions and own calls, run now / dry-run / flag dialogs", () => {
    const run = { id: P[2], conversation_id: P[0], at: T, from_turn: 1, to_turn: 2, turns: 2, memories_returned: 1, saved: 0, unchanged: 0, failed: 1, failure: all, partial: false, parse_ok: 0, attempts: 2, model: P[1], usage_input: 1, usage_output: 1, ms: 5, prompt_hash: all, raw_reply_path: P[3] };
    const status = { parked: [{ id: P[0], project: all, last_failure: P[1], reflected_through: 1, last_at: T }], maintenance: [{ id: "e1", at: T, kind: "maintenance", code: P[0], message: all, ref_id: P[2], json: JSON.stringify({ x: P[1] }) }] };
    expectTextOnly(reflectionList({ items: [run], next: "c2" }, status, { failure: P[3]!, cursor: "c1" }, "UTC"));
    const own = { id: "r1", seq: 1, at: T, origin: "commons", purpose: all, served_model: P[1], ok: false, error: { code: P[0], owner: "provider", message: all }, context_items: [], cost: null, cost_unknown_reason: "error", cache_break: false };
    const d = { run, decisions: [{ id: "sd1", at: T, memory_id: P[2], outcome: P[0], relationship: P[1], judge: P[3], judge_ms: 1, candidates: 1, best_json: all, error_code: all }], requests: [own] };
    expectTextOnly(runView(d, "UTC", () => {}));
  });

  test("Cost, Models (catalog, aliases, bindings, latency, compare groups and a group side by side) and Errors", () => {
    expectTextOnly(costView({
      group: "model", range: { from: "2026-10-19", to: "2026-10-25", tz: "UTC" }, spend: { agent: 1, side: 0, overhead: 0, unknown_rows: 1 },
      groups: [{ key: all, agent: 1, side: 0, overhead: 0, total: 1, reported: 1, priced: 0, unknown_rows: 1 }],
      unknown: [{ request_id: P[0], conversation_id: P[2], at: T, model: P[1], reason: all }],
      runs: [{ id: P[3], version: all, started_at: T, prices: { [all]: { in: 1, out: 2 } } }],
    }, "UTC"));
    expectTextOnly(modelsView({
      range: { from: "2026-09-26", to: "2026-10-25", tz: "UTC" },
      catalog: [{ name: P[0], provider: P[1], kind: P[3], tier: all, price: null }], aliases: { [P[2]!]: { model: P[0] }, [all]: { pick: "fast" } },
      bindings: [{ conversation_id: P[2], bound_model: all, bound_at: T }],
      stats: [{ model: all, provider: P[1], requests: 1, errors: 1, error_rate: 1, switches: 0, translated: 0, native: 1, ttfb_ms_p50: null, ttfb_ms_p95: null, duration_ms_p95: 10 }],
      compare_groups: [{ id: all, requests: 2, first_at: T }],
      fallbacks: [{ model: all, count: 1, lastReason: all, lastAt: T }],
    }, "UTC"));
    const answer = { id: P[2], seq: 3, at: T, origin: "commons", purpose: "dashboard.compare", requested_model: all, served_model: P[1], served_provider: P[0], ok: false, error: { code: P[3], owner: "provider", message: all }, stop_reason: all, context_items: [], cost: null, cost_unknown_reason: all, cache_break: false };
    expectTextOnly(groupView({ id: all, requests: [answer], annotations: [{ id: P[0], target_kind: "request", target_id: P[2], label: P[1], note: all, status: P[3] }] }, "UTC"));
    expectTextOnly(errorsView({
      range: { from: "2026-10-24", to: "2026-10-25", tz: "UTC" },
      groups: [{ code: all, kind: P[0], owner: P[1], retry: P[3], count: 2, first_seen: T, last_at: T, by_day: { "2026-10-25": 2 }, samples: [{ at: T, conversation_id: P[2], request_id: P[0], message: all }] }],
    }, "UTC"));
  });

  test("Annotations: list (target, note, label, ref, group, resolution), the matrix, eval runs, a flag's page with its actions, a run's results with their details", () => {
    const a = { id: "an_1", target_kind: "memory", target_id: P[2], label: P[0], ref_id: P[1], note: all, status: "open", compare_group: P[3], resolution: all, created_at: T, resolved_at: null };
    const runs = [{ run: { id: "ev_1", at: T, version: all, source: P[0], cases: 1, passed: 0 }, results: [{ annotation_id: "an_1", label: P[1], passed: null, detail: { reason: all } }] }];
    expectTextOnly(annotationList({ items: [a, { ...a, id: "an_2", target_kind: "request", target_id: all }], next: "c" }, { items: runs.map((r) => r.run), details: runs }, { label: P[0]!, cursor: "c0" }, "UTC"));
    expectTextOnly(annotationView({ ...a, target_kind: "request" }, runs, "UTC", () => {}));
    const results = [
      { annotation_id: "an_1", label: "missed_memory", passed: 0, target_kind: "request", target_id: P[2], status: P[0], detail: { label: "missed_memory", ref_id: P[1], injected: [all] } },
      { annotation_id: "an_2", label: "slow", passed: null, target_kind: "request", target_id: P[2], status: "open", detail: { label: "slow", compare_group: P[3], lines: [all] } },
      { annotation_id: "an_3", label: "memory_baseline", passed: null, target_kind: "request", target_id: P[2], status: "open", detail: { label: "memory_baseline", model: P[0], a: { answer: all, error: null }, b: { answer: P[1], error: P[3] } } },
    ];
    expectTextOnly(evalRunView({ run: runs[0]!.run, results }, "UTC", () => {}));
  });

  test("the memory_baseline verdict view hides the arm until a verdict, then shows both arms' tokens, cost and duration", () => {
    const blind = { annotation_id: "an_3", label: "memory_baseline", passed: null, detail: { label: "memory_baseline", model: "m", a: { answer: `A says ${all}`, error: null }, b: { answer: `B says ${P[1]}`, error: null } } };
    const view = new Verdict({ runId: "ev_1", result: blind, onDone: () => {} });
    const before = textOf(view.render());
    expectTextOnly(view.render(), [`A says ${all}`, `B says ${P[1]}`]);
    expect(before).not.toMatch(/with memory|without memory|tokens|\$|ms\b/i);
    expect(walk(view.render()).filter((n) => n.type === "button").map((n) => textOf(n))).toEqual(["A better", "B better", "Same"]);

    const arm = (n: number) => ({ request_id: `rq${n}`, usage_input: 1000 * n, usage_output: 7 * n, cache_read: 0, cache_write: 0, cost: 0.01 * n, ms: 300 * n, error: null });
    const shown = new Verdict({ runId: "ev_1", result: { ...blind, passed: 0, detail: { ...blind.detail, order: ["with", "without"], with_memory: arm(2), without_memory: arm(1), memory_ids: [P[2]], verdict: "b", note: all } }, onDone: () => {} });
    const after = textOf(shown.render());
    expectTextOnly(shown.render(), [`A says ${all}`, all, P[2]!]);
    expect(after).toMatch(/Answer A \(with memory\)/);
    expect(after).toMatch(/Answer B \(without memory\)/);
    expect(after).toContain("2,000"); // with-memory input tokens
    expect(after).toContain("600 ms");
    expect(after).toContain("$0.02");
    expect(after).toMatch(/B better \(the answer without memory was better\)/);
  });

  test("Settings: config, providers and profiles with presence only, engine runs, tables and storage", () => {
    expectTextOnly(settingsView({
      config: { port: 8787, data_dir: P[3], timezone: P[1], providers: { [P[0]!]: { kind: all, url: P[2], key: true } }, clients: { [all]: { mode: "chat", project: P[1], side_models: [P[0]], session_header: P[3], token: false } }, dashboard: { storage_warn_gb: 10 }, aliases: { [all]: { model: P[0] } } },
      runs: [{ id: P[0], kind: "serve", command: all, started_at: T, version: P[1], git_sha: P[3], config_hash: P[2] }],
      tables: [{ name: all, rows: 1, bytes: null }],
      storage: { db_bytes: 1, trajectories_bytes: 0, requests_per_day_30d: 1, bytes_per_day: 1, projected_bytes_30d: 1, warn: false },
      dashboard_api_ms_p95: { value: null, reason: all },
    }, false, "UTC"));
  });

  test("every stage 6 action's dialog: form, confirmation with typed payloads and the estimate, the answer and a refusal, as text", () => {
    const cases: [string, string | null, string | undefined][] = [
      ["flag", P[2]!, "request"], ["flag", P[2]!, "conversation"], ["flag", P[2]!, "turn"], ["flag", P[2]!, "reflection_run"],
      ["run", P[2]!, undefined], ["run", null, undefined], ["dry_run", P[2]!, undefined], ["compare", P[2]!, undefined], ["compare", null, undefined], ["eval", P[2]!, undefined], ["eval", null, undefined], ["resolve", P[2]!, undefined],
    ];
    for (const [action, id, kind] of cases) {
      const act = new Act({ action, id, kind, defaults: { models: all, request_id: P[0]!, conversation_id: P[1]!, from_turn: "1" }, onDone: () => {} });
      expect(walk(act.render()).length).toBeGreaterThan(0);
      act.state = { ...act.state, step: "form" };
      expect(walk(act.render()).length).toBeGreaterThan(0);
      const input = { label: "other", note: all, ref_id: P[1], models: all, request_id: P[0], conversation_id: P[3], from_turn: "1", to_turn: "2", body: "forwarded", annotation_id: P[3], status: "open", resolution: all };
      act.state = { ...act.state, step: "confirm", input, est: { parts: [{ call: "completion", model: P[0], input_tokens: 1, output_tokens: 1, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: all }, estError: null };
      expectTextOnly(act.render(), [all]);
      act.state = { ...act.state, step: "done", result: { run: { id: P[2] }, group: all, evalRunId: P[0], note: all }, error: null };
      expectTextOnly(act.render(), [all]);
      act.state = { ...act.state, step: "confirm", result: null, est: null, error: new Error(`409: ${all}`) };
      expectTextOnly(act.render(), [all]);
    }
  });
});

import { toolsView } from "../ui/pages/tools.js";
import { compareView } from "../ui/pages/compare.js";

describe("XSS through the M10.6 pages (Review Focus 4)", () => {
  test("Tools: tool names, ids and the unused list render as text", () => {
    const P = PAYLOADS;
    expectTextOnly(toolsView({
      offered_mean: 1, def_share: 0.1,
      per_tool: [{ name: all, calls: 1, result_chars_p95: 1, error_rate: 0, oversized: 1 }],
      unused: [P[0], P[1]],
      oversized: [{ conversation_id: P[2], request_id: P[3], name: all, chars: 40000 }],
    }, "UTC"));
  });

  test("Compare: baseline labels and metric names from a file render as text", () => {
    const f = (label: string) => ({ label, metrics: { [PAYLOADS[2]!]: { value: 1 }, cost_per_turn_usd_p50: { value: null, reason: PAYLOADS[3] } } });
    expectTextOnly(table(compareView(f(PAYLOADS[0]!), f(PAYLOADS[1]!))), [PAYLOADS[0]!, PAYLOADS[1]!, PAYLOADS[3]!]);
  });
});

import { view as routingView } from "../ui/pages/routing.js";

describe("XSS through the Routing page (routing ladder §6.6)", () => {
  test("Routing: savings, ladder, classifier, agreement and recent decisions render model names, prompts and outcomes as text", () => {
    const P = PAYLOADS;
    const T = "2026-11-18T10:00:00.000Z";
    expectTextOnly(routingView({
      savings: {
        baseline: P[0], baseline_usd: 1, actual_usd: 0.5, overhead_usd: 0, saved_usd: 0.5, saved_pct: 0.5, reason: null, classifier_failures: 0,
        tiers: { fast: { conversations: 1, actual_usd: 0.5 } }, deciders: { model: 1 },
        regret: { by_tier: { fast: { pct: null, regretted: 0, conversations: 1 } }, by_model: {} },
        models: [{ model: P[1], tier: "fast", conversations: 1, explored: 0, actual_usd: 0.5 }],
      },
      cap: { cap_usd: null, spent_today_usd: 0, over: false },
      ladder: [{ family: "chat", rung: 1, model: P[2], conversations: 5, graded: 5, success: 0.9, judgeSuccess: 0.4, escalatedPct: 0.2, costPerConv: 0.001, tokensPerConv: 100, score: 0.89 }],
      classifier: [{ classifierModel: P[3], classifierPrompt: all, decisions: 1, labelOkReflection: 1, labelOkJudge: null, steppedByConfidencePct: 0 }],
      agreement: { conversations: 1, agreeTask: 1, agreeLabel: null },
      recent: [{ at: T, conversationId: all, family: "chat", score: 1, rung: 1, poolSize: 2, model: P[0], pick: "random", decidedBy: "model", latestTask: P[1] }],
    }, "UTC"));
  });
});
