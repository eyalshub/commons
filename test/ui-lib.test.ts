import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { dayBuckets, dayRange, localDay, localMidnight, metricText, money, when } from "../ui/lib/format.js";
import { readState, route, writeState } from "../ui/lib/url.js";
import { bar, line, scale, sparkline, stackedBar } from "../ui/lib/chart.js";
import { textOf, walk } from "./helpers/vnodes.ts";

describe("format", () => {
  test("money: null unknown, 0.0012345 → $0.001235, 1.5 → $1.50", () => {
    expect(money(null)).toBe("unknown");
    expect(money(undefined)).toBe("unknown");
    expect(money(0.0012345)).toBe("$0.001235");
    expect(money(1.5)).toBe("$1.50");
    expect(money(0)).toBe("$0.00");
    expect(money(0.009999)).toBe("$0.009999");
    expect(money(1234.5)).toBe("$1,234.50");
  });

  test("local days and midnights in Asia/Jerusalem across midnight and the DST change", () => {
    expect(localDay("2026-10-24T21:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-25"); // 00:30 local, +3
    expect(localDay("2026-10-24T20:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-24");
    // Israel leaves summer time on 2026-10-25 at 02:00: midnight is +3 that day, +2 the next
    expect(localMidnight("2026-10-25", "Asia/Jerusalem")).toBe("2026-10-24T21:00:00.000Z");
    expect(localMidnight("2026-10-26", "Asia/Jerusalem")).toBe("2026-10-25T22:00:00.000Z");
    expect(localMidnight("2026-03-01", "UTC")).toBe("2026-03-01T00:00:00.000Z");
    expect(when("2026-10-24T21:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-25 00:30");
    expect(when(null, "UTC")).toBe("—");
  });

  test("dayBuckets: rows by local day, gaps filled, in order", () => {
    const rows = [{ at: "2026-10-24T21:30:00.000Z", n: 1 }, { at: "2026-10-22T10:00:00.000Z", n: 2 }, { at: "2026-10-24T20:59:00.000Z", n: 3 }];
    expect(dayBuckets(rows, "Asia/Jerusalem")).toEqual([
      { day: "2026-10-22", rows: [rows[1]] },
      { day: "2026-10-23", rows: [] },
      { day: "2026-10-24", rows: [rows[2]] },
      { day: "2026-10-25", rows: [rows[0]] },
    ]);
    expect(dayBuckets([], "UTC")).toEqual([]);
    expect(dayRange("2026-10-30", "2026-11-02")).toEqual(["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
  });

  test("metric values by unit, n/a with its reason", () => {
    expect(metricText("agent_spend_usd", { value: 0.5 })).toBe("$0.50");
    expect(metricText("error_rate", { value: 0.0123 })).toBe("1.2%");
    expect(metricText("commons_added_ms_p95", { value: 12.4 })).toBe("12 ms");
    expect(metricText("unknown_cost_rows", { value: 3 })).toBe("3");
    expect(metricText("cache_breaks", { value: null, reason: "no agent rows" })).toBe("n/a: no agent rows");
  });
});

describe("url state", () => {
  test("url state round trip for every list filter", () => {
    const lists = {
      conversations: { client: "librechat", profile: "openwebui", project: "a b&c", model: "claude-sonnet-4-5", from: "2026-10-01", to: "2026-10-25", has_error: "1", has_flag: "0", min_cost: "0.5", q: "שלום % _", cursor: "MjAyNnx4" },
      memories: { project: "personal", state: "active", kind: "fact", source: "dashboard", q: "x=y", cursor: "abc" },
      annotations: { status: "open", label: "missed_memory", target_kind: "request" },
      overview: { range: "30d" },
    };
    for (const state of Object.values(lists)) expect(readState(writeState(state))).toEqual(state);
    expect(writeState({ a: "", b: undefined, c: null, d: "1" })).toBe("?d=1");
    expect(writeState({})).toBe("");
    expect(readState("?a=&b=2")).toEqual({ b: "2" });
  });

  test("route: page, id and state from the hash", () => {
    expect(route("")).toEqual({ page: "overview", id: null, state: {} });
    expect(route("#/conversations?client=librechat")).toEqual({ page: "conversations", id: null, state: { client: "librechat" } });
    expect(route("#/conversations/cv%2F1?cursor=x")).toEqual({ page: "conversations", id: "cv/1", state: { cursor: "x" } });
  });
});

describe("charts", () => {
  test("chart scales and table models for each chart kind", () => {
    const y = scale([0, 10], [100, 0]);
    expect(y(0)).toBe(100);
    expect(y(5)).toBe(50);
    expect(scale([0, 0], [100, 0])(0)).toBe(100); // a flat domain does not divide by zero

    const data = { title: "Spend", labels: ["d1", "d2", "d3"], series: [{ name: "agent", values: [1, null, 4] }, { name: "side", values: [1, 2, 0] }], format: money };
    const rows = (t: any) => walk(t).filter((n) => n.type === "tr");
    const shapes = (svg: any, type: string) => walk(svg).filter((n) => n.type === type);

    const b = bar({ ...data, series: [data.series[0]!] });
    const bars = shapes(b.svg, "rect");
    expect(bars).toHaveLength(3);
    expect(bars[1]!.props.height).toBe(0); // unknown draws nothing, its table cell says so
    expect(bars[2]!.props.height).toBeCloseTo(bars[0]!.props.height * 4);
    expect(rows(b.table)).toHaveLength(4); // header + one per label
    expect(textOf(rows(b.table)[2])).toBe("d2unknown");

    const s = stackedBar(data);
    const stacked = shapes(s.svg, "rect");
    expect(stacked).toHaveLength(6);
    expect(textOf(rows(s.table)[0])).toBe("agentside");
    expect(textOf(rows(s.table)[3])).toBe("d3$4.00$0.00");
    // d3's stack: agent 4 then side 0 on top of it; the tallest stack (4) reaches the top of the plot
    const top = Math.min(...stacked.map((r: any) => r.props.y));
    expect(stacked.find((r: any) => r.props.y === top)!.props.height).toBeGreaterThan(0);

    const l = line(data);
    const paths = shapes(l.svg, "path");
    expect(paths).toHaveLength(2);
    expect(paths[0]!.props.d.match(/M/g)).toHaveLength(2); // a null breaks the line in two
    expect(rows(l.table)).toHaveLength(4);

    const sp = sparkline({ title: "Daily", labels: ["a", "b"], series: [{ name: "total", values: [1, 2] }] });
    expect(shapes(sp.svg, "path")).toHaveLength(1);
    expect(textOf(rows(sp.table)[2])).toBe("b2");
  });
});

describe("ui files", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? (n === "vendor" ? [] : files(p)) : [p];
    });

  test("every ui script is type-checked (// @ts-check)", () => {
    const scripts = files("ui").filter((f) => f.endsWith(".js"));
    expect(scripts.length).toBeGreaterThan(5);
    for (const f of scripts) expect(readFileSync(f, "utf8").startsWith("// @ts-check"), f).toBe(true);
  });
});

// ---- Task 18: page models ----------------------------------------------------------------------------------

import { metricTiles, profileTable } from "../ui/pages/overview.js";
import { inboxSections } from "../ui/pages/inbox.js";
import { conversationTable, toQuery } from "../ui/pages/conversations.js";
import { mergePages } from "../ui/pages/conversation.js";
import { spendText } from "../ui/lib/format.js";

const zero = { requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: { ok: 0, cached: 0, empty: 0, timeout: 0, error: 0, skipped: 0 }, open_flags: 0 };

describe("page models", () => {
  test("spend: known cost with unknown rows beside it, never an unknown shown as $0", () => {
    expect(spendText(1.5, 0)).toBe("$1.50");
    expect(spendText(1.5, 2)).toBe("$1.50 + 2 unknown");
    expect(spendText(0, 3)).toBe("unknown (3 rows)");
    expect(spendText(0, 0)).toBe("$0.00");
    expect(spendText(null, 0)).toBe("unknown");
  });

  test("Overview compares librechat, openwebui and agent side by side (D1), empty columns included, other profiles after them", () => {
    const t = profileTable({
      agent: { ...zero, requests: 10, turns: 4, cost: { agent: 1, side: 0.25, overhead: 0.004, unknown_rows: 1 }, context: { ...zero.context, ok: 3, timeout: 1 }, open_flags: 2 },
      commons: { ...zero, requests: 0, cost: { agent: 0, side: 0, overhead: 0.5, unknown_rows: 0 } },
      librechat: { ...zero, requests: 3, turns: 2, context: { ...zero.context, cached: 2 } },
    });
    expect(t.columns).toEqual(["", "librechat", "openwebui", "agent", "commons"]);
    const row = (label: string) => t.rows.find((r: any) => r.cells[0] === label)!.cells.slice(1).map((c: any) => (typeof c === "object" ? c.text : c));
    expect(row("Requests")).toEqual(["3", "0", "10", "0"]);
    expect(row("Turns")).toEqual(["2", "0", "4", "0"]);
    expect(row("Cost")).toEqual(["$0.00", "$0.00", "$1.25 + 1 unknown", "$0.50"]);
    expect(row("Context ok")).toEqual(["0", "0", "3 (75.0%)", "0"]);
    expect(row("Context cached")).toEqual(["2 (100.0%)", "0", "0", "0"]);
    expect(row("Context timeout")).toEqual(["0", "0", "1 (25.0%)", "0"]);
    expect(row("Open flags")).toEqual(["0", "0", "2", "0"]);
    expect(t.rows.map((r: any) => r.cells[0])).toEqual(["Requests", "Turns", "Cost", "Context ok", "Context cached", "Context empty", "Context timeout", "Context error", "Context skipped", "Open flags"]);
  });

  test("metric tiles: value by unit, warning named in text, n/a with its reason", () => {
    const tiles = metricTiles({ agent_spend_usd: { value: 2 }, error_rate: { value: 0.02, warn: true }, cache_breaks: { value: null, reason: "no agent rows", warn: false } });
    expect(tiles).toEqual([
      { name: "agent_spend_usd", label: "agent spend usd", text: "$2.00", warn: false, na: false },
      { name: "error_rate", label: "error rate", text: "2.0%", warn: true, na: false },
      { name: "cache_breaks", label: "cache breaks", text: "n/a: no agent rows", warn: false, na: true },
    ]);
  });

  test("conversation filters become the API query: local days as instants in the browser's zone, the rest as given", () => {
    expect(toQuery({ client: "other", from: "2026-10-25", to: "2026-10-25", has_error: "1", min_cost: "0.1", q: "x", cursor: "c" }, "Asia/Jerusalem")).toEqual({
      client: "other", from: "2026-10-24T21:00:00.000Z", to: "2026-10-25T22:00:00.000Z", has_error: "1", min_cost: "0.1", q: "x", cursor: "c", limit: 50,
    });
    expect(toQuery({}, "UTC")).toEqual({ limit: 50 });
  });

  test("conversation rows: link, project source, cost never $0 when unknown, side calls named", () => {
    const t = conversationTable(
      [
        { id: "cv_1", client: "claude_code", profile: null, project: "alpha", project_source: "header", bound_model: null, first_at: "2026-10-24T21:30:00.000Z", last_at: "2026-10-25T08:00:00.000Z", turns: 2, requests: 5, errors: 1, flags: 0, cost: 0, cost_unknown_rows: 2, side: false },
        { id: "cv_side", client: "other", profile: "librechat", project: null, project_source: null, bound_model: "m", first_at: null, last_at: null, turns: 0, requests: 1, errors: 0, flags: 1, cost: 0.002, cost_unknown_rows: 0, side: true },
      ],
      "Asia/Jerusalem",
    );
    expect(t.columns).toEqual(["Conversation", "Client", "Profile", "Project", "Bound model", "First", "Last", "Turns", "Requests", "Cost", "Errors", "Flags"]);
    expect(t.rows[0]!.href).toBe("#/conversations/cv_1");
    const text = (r: any) => r.cells.map((c: any) => (c && typeof c === "object" ? c.text : c ?? "—"));
    expect(text(t.rows[0])).toEqual(["cv_1", "claude_code", "agent", "alpha (header)", "—", "2026-10-25 00:30", "2026-10-25 10:00", "2", "5", "unknown (2 rows)", "1", "0"]);
    expect(text(t.rows[1]).slice(0, 4)).toEqual(["cv_side (side calls)", "other", "librechat", "—"]);
    expect(text(t.rows[1])[9]).toBe("$0.002");
  });

  test("inbox sections: every §7.1 item and the memory_baseline sample, each saying what fills it when empty", () => {
    const inbox = {
      week: "2026-W43", unassigned: [], open_annotations: [], new_error_codes: [], ui_memory: [], parked: [], threshold_breaches: [], conversation_splits: [],
      baseline_sample: [{ request_id: "rq_1", conversation_id: "cv_1", at: "2026-10-20T10:00:00.000Z", memory_ids: ["mem_1", "mem_2"] }],
    };
    const s = inboxSections(inbox, "UTC");
    expect(s.map((x: any) => x.key)).toEqual(["unassigned", "open_annotations", "new_error_codes", "threshold_breaches", "ui_memory", "parked", "conversation_splits", "baseline_sample"]);
    for (const x of s.slice(0, 7)) {
      expect(x.table.rows).toHaveLength(0);
      expect(x.table.empty.length).toBeGreaterThan(20);
    }
    const sample = s[7]!;
    expect(sample.title).toContain("2026-W43");
    expect(sample.table.rows[0]!.href).toBe("#/conversations/cv_1");
    expect(sample.table.rows[0]!.cells.map((c: any) => (c && typeof c === "object" ? c.text : c))).toEqual(["rq_1", "cv_1", "2026-10-20 10:00", "mem_1, mem_2"]);
  });

  test("timeline pages merge: a turn split across pages is one turn, later lists appended, next from the last page", () => {
    const p1 = { conversation: { id: "cv" }, turns: [{ id: "t1", idx: 1, requests: [{ id: "a" }] }], unturned: [{ id: "s1" }], tool_calls: [{ tool_use_id: "x" }], next: "n1", reflection_runs: [1], events: [1] };
    const p2 = { conversation: { id: "cv" }, turns: [{ id: "t1", idx: 1, requests: [{ id: "b" }] }, { id: "t2", idx: 2, requests: [{ id: "c" }] }], unturned: [], tool_calls: [{ tool_use_id: "y" }], next: null, reflection_runs: [1], events: [1] };
    const m = mergePages([p1, p2]);
    expect(m.turns.map((t: any) => [t.id, t.requests.map((r: any) => r.id)])).toEqual([["t1", ["a", "b"]], ["t2", ["c"]]]);
    expect(m.unturned).toEqual([{ id: "s1" }]);
    expect(m.tool_calls.map((t: any) => t.tool_use_id)).toEqual(["x", "y"]);
    expect(m.next).toBeNull();
    expect(m.events).toEqual([1]);
  });
});

// ---- review round 1: edges --------------------------------------------------------------------------------

describe("edges", () => {
  test("money edges: negatives keep their sign, -0 is $0.00, NaN and infinities are unknown", () => {
    expect(money(-1.5)).toBe("-$1.50");
    expect(money(-0.004)).toBe("-$0.004");
    expect(money(-0)).toBe("$0.00");
    expect(money(NaN)).toBe("unknown");
    expect(money(Infinity)).toBe("unknown");
    expect(money(-Infinity)).toBe("unknown");
    for (const v of [-0, -0.0000001, 0.0000001, -0.004, Infinity]) {
      expect(money(v)).not.toBe("-$0.00");
      expect(money(v)).not.toContain("∞");
    }
  });

  test("chart edges: empty data, one point, negative bars, values beyond zero stay inside the viewBox", () => {
    const rows = (t: any) => walk(t).filter((n) => n.type === "tr");
    const shapes = (svg: any, type: string) => walk(svg).filter((n) => n.type === type);
    const nums = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

    for (const kind of [line, bar, stackedBar, sparkline]) {
      const empty = kind({ title: "Empty", labels: [], series: [] });
      expect(walk(empty.svg)[0]!.type).toBe("svg");
      expect(rows(empty.table)).toHaveLength(1); // the header only
    }

    const one = line({ title: "One", labels: ["d1"], series: [{ name: "a", values: [3] }] });
    const d = shapes(one.svg, "path")[0]!.props.d;
    expect(d).toMatch(/^M[\d.]+ [\d.]+ h0$/); // a zero-length segment, drawn as a dot by the round cap (style.css)

    const neg = bar({ title: "Neg", labels: ["a", "b"], series: [{ name: "v", values: [-2, 4] }] });
    const rects = shapes(neg.svg, "rect");
    expect(rects[0]!.props.height).toBe(0); // bars show values ≥ 0; the table keeps the real one
    expect(textOf(rows(neg.table)[1])).toBe("a-2");
    for (const r of rects) expect(r.props.y + r.props.height).toBeLessThanOrEqual(160);

    const wide = line({ title: "Wide", labels: ["a", "b", "c"], series: [{ name: "v", values: [-5, 10, Infinity] }] });
    const [, h] = [600, 160];
    const ys = nums(shapes(wide.svg, "path")[0]!.props.d).filter((_, i) => i % 2 === 1);
    expect(ys.length).toBe(2); // Infinity is no value
    for (const y of ys) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(h);
    }
  });
});

// ---- stage 5: Memory pages --------------------------------------------------------------------------------

import { memoryQuery, memoryTable, previewTable } from "../ui/pages/memories.js";
import { Act, actionRequest, actionsFor, auditDiff, chainTable, confirmText, decisionTable, estimateText, onEscape, oneLine, retrievalTable } from "../ui/pages/memory.js";

const cells = (r: any) => r.cells.map((c: any) => (c && typeof c === "object" ? c.text : c));

describe("memory pages", () => {
  test("memory filters become the API query: scope global or _unassigned wins over a project, the rest as given", () => {
    expect(memoryQuery({ project: "alpha", state: "active", kind: "fact", source: "reflection", q: "rsync", cursor: "c1" })).toEqual({ project: "alpha", state: "active", kind: "fact", source: "reflection", q: "rsync", cursor: "c1", limit: 50 });
    expect(memoryQuery({ scope: "global", project: "alpha" })).toEqual({ global: 1, limit: 50 });
    expect(memoryQuery({ scope: "unassigned" })).toEqual({ unassigned: 1, limit: 50 });
    expect(memoryQuery({})).toEqual({ limit: 50 });
  });

  test("memory rows: link, global and _unassigned named, scheduled with its date, confidence, source unknown before M6, updated", () => {
    const t = memoryTable(
      [
        { id: "m1", kind: "fact", project: null, title: "Deploy", content: "rsync", state: "active", valid_from: "2026-10-01", confidence: 60, source: "cli", updated_at: "2026-10-25T10:00:00.000Z" },
        { id: "m2", kind: "preference", project: "_unassigned", title: "Editor", content: "helix", state: "scheduled", valid_from: "2099-01-01", confidence: 55, source: null, updated_at: "2026-10-24T10:00:00.000Z" },
      ],
      "UTC",
    );
    expect(t.columns).toEqual(["Memory", "Content", "Kind", "Project", "State", "Confidence", "Source", "Updated"]);
    expect(t.rows[0]!.href).toBe("#/memories/m1");
    expect(cells(t.rows[0])).toEqual(["Deploy", "rsync", "fact", "global", "active", "60", "cli", "2026-10-25 10:00"]);
    expect(cells(t.rows[1])).toEqual(["Editor", "helix", "preference", "_unassigned (no project yet)", "scheduled (from 2099-01-01)", "55", "unknown (before M6)", "2026-10-24 10:00"]);
    expect(memoryTable([], "UTC").empty).toMatch(/commons memory add|reflection/);
  });

  test("preview rows: injected or below the floor, scores, each linked to its memory", () => {
    const t = previewTable([
      { id: "m1", title: "Deploy", project: null, state: "active", valid_from: "2026-10-01", score: 0.81234, cosine: 0.7, keyword: 1, injected: true },
      { id: "m2", title: "Editor", project: "alpha", state: "scheduled", valid_from: "2099-01-01", score: 0.2, cosine: 0.1, keyword: 0, injected: false },
    ]);
    expect(t.rows[0]!.href).toBe("#/memories/m1");
    expect(cells(t.rows[0])).toEqual(["1", "Deploy", "global", "0.812", "0.700", "1", "injected"]);
    expect(cells(t.rows[1])).toEqual(["2", "Editor (from 2099-01-01)", "alpha", "0.200", "0.100", "0", "below the floor"]);
    expect(previewTable([]).empty).toMatch(/nothing would be injected/i);
  });

  test("audit diff: an insert shows every field added, a supersede only what changed, the vector summarised, a remove every field gone", () => {
    const before = { id: "m1", kind: "fact", title: "Editor", content: "uses vim", confidence: 60, embedding: [0.1, 0.2], updated_at: "a" };
    const after = { ...before, content: "uses helix", confidence: 55, embedding: [0.3, 0.4], updated_at: "b" };
    expect(auditDiff(before, after)).toEqual([
      { field: "content", before: "uses vim", after: "uses helix" },
      { field: "confidence", before: "60", after: "55" },
      { field: "embedding", before: "vector of 2 numbers", after: "vector of 2 numbers (changed)" },
      { field: "updated_at", before: "a", after: "b" },
    ]);
    expect(auditDiff(null, { id: "m1", title: "t", embedding: null })).toEqual([
      { field: "id", before: "—", after: "m1" }, { field: "title", before: "—", after: "t" }, { field: "embedding", before: "—", after: "none" },
    ]);
    expect(auditDiff({ id: "m1", project: null }, null)).toEqual([{ field: "id", before: "m1", after: "—" }, { field: "project", before: "global", after: "—" }]);
    expect(auditDiff({ a: { x: 1 } }, { a: { x: 1 } })).toEqual([]);
  });

  test("chain rows: the live value, older superseded values and scheduled ones, each linked", () => {
    const live = { id: "m1", state: "active", superseded_by: null };
    const chain = [
      { id: "m2", state: "superseded", superseded_by: "m1", title: "Editor", content: "uses vim", valid_from: "2026-01-01", updated_at: "2026-10-20T10:00:00.000Z" },
      { id: "m3", state: "scheduled", superseded_by: "m1", title: "Editor", content: "uses zed", valid_from: "2099-01-01", updated_at: "2026-10-21T10:00:00.000Z" },
    ];
    const t = chainTable(chain, live, "UTC");
    expect(t.rows.map((r: any) => r.href)).toEqual(["#/memories/m2", "#/memories/m3"]);
    expect(cells(t.rows[0])).toEqual(["m2", "older value (superseded)", "Editor", "uses vim", "2026-01-01", "2026-10-20 10:00"]);
    expect(cells(t.rows[1])[1]).toBe("scheduled from 2099-01-01");
    const old = chainTable([{ id: "m1", state: "active", superseded_by: null, title: "Editor", content: "uses helix", valid_from: "2026-10-25", updated_at: "2026-10-25T10:00:00.000Z" }], { id: "m2", state: "superseded", superseded_by: "m1" }, "UTC");
    expect(cells(old.rows[0])[1]).toBe("live value");
  });

  test("decision and retrieval rows: outcome, relationship, judge, judge_ms; injections and below-floor candidates linked to their conversation", () => {
    const d = decisionTable([{ id: "sd1", at: "2026-10-25T10:00:00.000Z", source: "reflection", reflection_run_id: "rr1", outcome: "superseded", relationship: "conflict", judge: "conflict", judge_ms: 412, candidates: 3, error_code: null }], "UTC");
    expect(d.columns).toEqual(["At", "Source", "Outcome", "Relationship", "Judge", "Judge time", "Candidates", "Reflection run", "Error"]);
    expect(cells(d.rows[0])).toEqual(["2026-10-25 10:00", "reflection", "superseded", "conflict", "conflict", "412 ms", "3", "rr1", "—"]);
    const r = retrievalTable([{ request_id: "rq1", conversation_id: "cv1", turn_id: "t1", at: "2026-10-25T10:00:00.000Z", rank: 1, score: 0.5, cosine: 0.4, keyword: 1 }], "UTC", "none");
    expect(r.rows[0]!.href).toBe("#/conversations/cv1");
    expect(cells(r.rows[0])).toEqual(["2026-10-25 10:00", "cv1", "t1", "rq1", "1", "0.500", "0.400", "1"]);
  });

  test("actions by state: active can be corrected, moved, deleted, flagged; superseded restored; scheduled deleted; deleted undeleted", () => {
    const of = (memory: any, deleted = false) => actionsFor({ memory, deleted, audit: [] });
    expect(of({ id: "m1", state: "active" })).toEqual(["correct", "move", "delete", "flag"]);
    expect(of({ id: "m1", state: "superseded" })).toEqual(["restore", "delete", "flag"]);
    expect(of({ id: "m1", state: "scheduled" })).toEqual(["delete", "flag"]);
    expect(actionsFor({ memory: null, deleted: true, audit: [{ action: "insert" }, { action: "remove" }] })).toEqual(["undelete", "flag"]);
    expect(actionsFor({ memory: null, deleted: true, audit: [{ action: "remove" }, { action: "expire" }] })).toEqual(["flag"]); // expired: gone for good
  });

  test("confirmation text says what happens, which models it may call and, for delete, how to undo", () => {
    const memory = { id: "m1", state: "active", project: "personal", title: "Editor", content: "uses vim", superseded_by: null };
    const chain = [{ id: "m2", state: "superseded", superseded_by: "m1" }];
    const add = confirmText("add", { input: { kind: "fact", title: "Deploy", content: "rsync to deploy@host", project: "alpha" } });
    expect(add).toContain("alpha");
    expect(add).toMatch(/embedding model.*judge up to 3 times/);
    expect(confirmText("add", { input: { kind: "fact", title: "t", content: "c", global: true } })).toMatch(/global/);

    const correct = confirmText("correct", { memory, chain, input: { content: "uses helix" } });
    expect(correct).toMatch(/supersede/i);
    expect(correct).toMatch(/restor/i); // the old value stays restorable
    expect(correct).toMatch(/embedding model once/);
    expect(correct).not.toMatch(/judge/);
    expect(confirmText("correct", { memory, chain, input: { content: "uses zed", valid_from: "2099-01-01" } })).toMatch(/schedul.*2099-01-01/i);

    const move = confirmText("move", { memory, chain, input: { global: true } });
    expect(move).toMatch(/from personal to global/);
    expect(move).toMatch(/every project/);
    expect(move).toMatch(/1 older or scheduled value/);
    expect(move).toMatch(/no model call/i);
    expect(confirmText("move", { memory, chain: [], input: { project: "alpha" } })).toMatch(/from personal to alpha/);

    const del = confirmText("delete", { memory, chain });
    expect(del).toMatch(/2 rows/);
    expect(del).toMatch(/undo/i);
    expect(del).toContain("commons memory restore m1");
    expect(del).toMatch(/Undelete on this page/);
    expect(del).toMatch(/no model call/i);

    expect(confirmText("restore", { memory: { ...memory, id: "m2", state: "superseded", superseded_by: "m1" }, chain })).toMatch(/m1.*superseded row/);
    expect(confirmText("undelete", { memory: null, chain: [], id: "m1" })).toMatch(/back.*as (it|they) w/);
    expect(confirmText("flag", { memory, chain, input: { label: "memory_wrong" } })).toMatch(/memory_wrong.*Inbox/);
    const preview = confirmText("preview", { input: { q: "which editor", project: "alpha" } });
    expect(preview).toMatch(/project alpha/);
    expect(preview).toMatch(/nothing is saved/i);
  });

  test("estimate text: the server's dollars per call and in total, unknown never $0, the refusal when over the cap, today's spend against the cap", () => {
    const judge = { call: "judge", model: "claude-haiku-4-5", input_tokens: 1334, output_tokens: 1024, usd: 0.006454 };
    const embedding = { call: "embedding", model: "embed-x", input_tokens: 9, output_tokens: 0, usd: 0.001 };
    const priced = estimateText({ parts: [judge, judge, judge, embedding], total_usd: 0.020362, spent_today: 0.05, cap: 1, refusal: null });
    expect(priced).toBe(
      "Estimated cost: at most $0.02 (input at 3 characters a token, the whole output budget). Calls: 3 × judge on claude-haiku-4-5 (1,334 in / 1,024 out tokens each, $0.006454 each); embedding on embed-x (9 in tokens, $0.001). Dashboard actions spent $0.05 today of the $1.00 daily cap (dashboard.daily_spend_cap_usd).",
    );
    const unpriced = estimateText({ parts: [{ ...judge, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: "no price for claude-haiku-4-5: a dashboard action needs a priced model to stay under dashboard.daily_spend_cap_usd" });
    expect(unpriced).toMatch(/^It will be refused before any call: no price for claude-haiku-4-5/);
    expect(unpriced).toMatch(/no price\)/);
    expect(unpriced).not.toMatch(/\$0\.00 \(/);
    expect(estimateText({ parts: [{ ...judge, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: null })).toMatch(/at most unknown/);
    expect(estimateText({ parts: [], total_usd: 0, spent_today: 0, cap: 1, refusal: null })).toMatch(/^No model call/);
    expect(estimateText({ parts: [embedding], total_usd: 0.001, spent_today: 0.9995, cap: 1, refusal: "dashboard.daily_spend_cap_usd: $0.9995 spent today of $1; this action needs about $0.0010" })).toMatch(/^It will be refused before any call: dashboard\.daily_spend_cap_usd/);
  });

  test("Correct pre-fills one line (a browser input drops line breaks), and Escape cancels a dialog", () => {
    expect(oneLine("  uses vim\r\n  and tmux \n\nalways ")).toBe("uses vim and tmux always");
    const act = new Act({ action: "correct", id: "m1", memory: { id: "m1", state: "active", content: "a\nb", title: "t" }, chain: [], onDone: () => {} });
    act.state = { ...act.state, step: "form" };
    const content = walk(act.render()).find((n) => n.type === "input" && n.props.name === "content")!;
    expect(content.props.value).toBe("a b");
    expect(textOf(act.render())).toContain("line breaks become spaces");
    let cancelled = 0;
    const esc = onEscape(() => cancelled++);
    esc({ key: "Enter", preventDefault() {} } as any);
    esc({ key: "Escape", preventDefault() {} } as any);
    expect(cancelled).toBe(1);
  });

  test("action requests: each action's route and body, as the page sends them", () => {
    expect(actionRequest("add", null, { kind: "fact", title: "t", content: "c", project: "alpha", valid_from: "" })).toEqual({ path: "memories", body: { kind: "fact", title: "t", content: "c", project: "alpha" } });
    expect(actionRequest("add", null, { kind: "fact", title: "t", content: "c", global: true, project: "x" })).toEqual({ path: "memories", body: { kind: "fact", title: "t", content: "c", global: true } });
    expect(actionRequest("correct", "m/1", { content: "c", title: "", valid_from: "2099-01-01" })).toEqual({ path: "memories/m%2F1/correct", body: { content: "c", valid_from: "2099-01-01" } });
    expect(actionRequest("move", "m1", { project: "beta" })).toEqual({ path: "memories/m1/move", body: { project: "beta" } });
    expect(actionRequest("move", "m1", { global: true })).toEqual({ path: "memories/m1/move", body: { global: true } });
    expect(actionRequest("delete", "m1", {})).toEqual({ path: "memories/m1/delete", body: {} });
    expect(actionRequest("restore", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("undelete", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("flag", "m1", { label: "memory_wrong", note: "" })).toEqual({ path: "annotations", body: { target_kind: "memory", target_id: "m1", label: "memory_wrong" } });
  });
});
