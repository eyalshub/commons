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

import { metricTiles, profileTable, spendToday } from "../ui/pages/overview.js";
import { inboxSections } from "../ui/pages/inbox.js";
import { conversationTable, toQuery } from "../ui/pages/conversations.js";
import { mergePages, requestView, routeDecisionsModel } from "../ui/pages/conversation.js";
import { spendText } from "../ui/lib/format.js";

const zero = { requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: { ok: 0, cached: 0, empty: 0, timeout: 0, error: 0, skipped: 0 }, open_flags: 0 };

describe("page models", () => {
  test("Overview spend today: muted under warn, bad over it, and over the limit the allow-more form (M10.5 §2.4)", () => {
    const t = { day: "2026-11-15", spent: 0.5, warn_usd: 1, hard_usd: 3, allowed_usd: 0, limit_usd: 3 };
    expect(textOf(spendToday(t))).toBe("Spent today (2026-11-15, every request): $0.50 · warn $1.00 · limit $3.00");
    expect(walk(spendToday(t)).some((n) => n.type === "form")).toBe(false);
    expect(textOf(spendToday({ ...t, spent: 1.5 }))).toContain("over the warning level");
    const over = spendToday({ ...t, spent: 5.5, allowed_usd: 2, limit_usd: 5 });
    expect(textOf(over)).toContain("limit $5.00 ($2.00 allowed today) · new requests are refused");
    expect(walk(over).some((n) => n.type === "form")).toBe(true);
    expect(textOf(spendToday({ ...t, warn_usd: null, hard_usd: null, limit_usd: null }))).toBe("Spent today (2026-11-15, every request): $0.50 · no limit");
  });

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
    expect(t.rows.map((r: any) => r.cells[0])).toEqual(["Requests", "Turns", "Cost", "Context ok", "Context cached", "Context empty", "Context timeout", "Context error", "Context skipped", "Context budget", "Open flags"]);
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

  test("a request offers Add to benchmark, or Remove from benchmark when it is marked", () => {
    const r = { id: "rq_1", seq: 1, at: "2026-11-01T10:00:00.000Z", origin: "client", ok: true, served_model: "m", benchmark: null };
    expect(textOf(requestView(r, "UTC"))).toContain("Add to benchmark");
    expect(textOf(requestView(r, "UTC"))).not.toContain("Remove from benchmark");
    const marked = textOf(requestView({ ...r, benchmark: "an_1" }, "UTC"));
    expect(marked).toContain("Remove from benchmark");
    expect(marked).not.toContain("Add to benchmark");
    expect(textOf(requestView({ ...r, hidden: "arm" }, "UTC"))).not.toContain("benchmark"); // a hidden arm has no actions
  });

  test("timeline pages merge keeps the route decisions of the last page", () => {
    const page = (route_decisions: unknown[]) => ({ conversation: { id: "cv" }, turns: [], unturned: [], tool_calls: [], next: null, reflection_runs: [], events: [], route_decisions });
    expect(mergePages([page([{ model: "a" }]), page([{ model: "a" }])]).route_decisions).toEqual([{ model: "a" }]);
  });

  test("route decisions table: one row per decision with the ladder rung, confidence and reason; empty says what fills it", () => {
    const t = routeDecisionsModel(
      [
        { at: "2026-11-01T10:00:00.000Z", tier: "fast", model: "m-fast", decided_by: "model", reason: "classifier", confidence: 0.9, family: "chat", rung: 2 },
        { at: "2026-11-02T10:00:00.000Z", tier: "deep", model: "m-deep", decided_by: "rules", reason: "long message", confidence: null, family: null, rung: null },
      ],
      "UTC",
    );
    expect(t.columns).toEqual(["At", "Tier", "Family · rung", "Model", "Decided by", "Confidence", "Reason"]);
    expect(t.rows).toHaveLength(2);
    expect(t.rows[0]!.cells).toContain("chat · 2");
    expect(t.rows[1]!.cells).toContain("long message");
    expect(routeDecisionsModel([], "UTC").empty.length).toBeGreaterThan(20);
  });});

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
import { Act, actionRequest, actionsFor, auditDiff, chainTable, confirmText, decisionTable, ESTIMATE_URL_MAX, estimateQueryLength, estimateText, onEscape, oneLine, retrievalTable } from "../ui/pages/memory.js";

const cells = (r: any) => r.cells.map((c: any) => (c && typeof c === "object" ? c.text : c));

describe("memory pages", () => {
  test("the estimate's body is measured as get() sends it: URLSearchParams encodes ( and ) that encodeURIComponent leaves", () => {
    const body = { q: "(".repeat(6_000) };
    expect(encodeURIComponent(JSON.stringify(body)).length).toBeLessThan(ESTIMATE_URL_MAX); // the old measure let it through
    expect(estimateQueryLength(body)).toBe(new URLSearchParams({ body: JSON.stringify(body) }).toString().length);
    expect(estimateQueryLength(body)).toBeGreaterThan(ESTIMATE_URL_MAX); // 6,000 × %28
  });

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
    expect(actionRequest("benchmark_add", "rq_1", { note: "web research" })).toEqual({ path: "annotations", body: { target_kind: "request", target_id: "rq_1", label: "benchmark", note: "web research" } });
    expect(actionRequest("benchmark_review", null, { model: "strong" })).toEqual({ path: "benchmark/review", body: { model: "strong" } });
    expect(actionRequest("benchmark_review", null, {})).toEqual({ path: "benchmark/review", body: {} });
    expect(SPENDING.has("benchmark_review")).toBe(true);
    expect(confirmText("benchmark_review", { id: null, input: {}, kind: "" })).toContain("measure.review_model");
    expect(actionRequest("benchmark_add", "rq_1", {})).toEqual({ path: "annotations", body: { target_kind: "request", target_id: "rq_1", label: "benchmark" } });
    expect(actionRequest("benchmark_remove", "an_1", {})).toEqual({ path: "annotations/an_1/resolve", body: { status: "wont_fix" } });
    expect(confirmText("benchmark_add", { id: "rq_1", input: { note: "web research" }, kind: "request" })).toContain("benchmark");
    expect(confirmText("benchmark_remove", { id: "an_1", input: {}, kind: "request" })).toContain("wont_fix");
    expect(actionRequest("move", "m1", { project: "beta" })).toEqual({ path: "memories/m1/move", body: { project: "beta" } });
    expect(actionRequest("move", "m1", { global: true })).toEqual({ path: "memories/m1/move", body: { global: true } });
    expect(actionRequest("delete", "m1", {})).toEqual({ path: "memories/m1/delete", body: {} });
    expect(actionRequest("restore", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("undelete", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("flag", "m1", { label: "memory_wrong", note: "" })).toEqual({ path: "annotations", body: { target_kind: "memory", target_id: "m1", label: "memory_wrong" } });
  });
});

import { vi } from "vitest";
import { FLAG_LABELS, SPENDING } from "../ui/pages/memory.js";
import { maintenanceTable, outcomeOf as runOutcome, parkedTable, runDecisionTable, runQuery, runTable } from "../ui/pages/reflection.js";
import { costSeries, costTable, priceTable, unknownTable } from "../ui/pages/cost.js";
import { aliasTable, bindingTable, catalogTable, compareTable, fallbackTable, groupTable, statsTable } from "../ui/pages/models.js";
import { errorTable, sampleTable, trendSeries } from "../ui/pages/errors.js";
import { annotationQuery, annotationTable, armTable, baselineModel, candidatesModel, evalMatrix, evalRunTable, exportHref, outcomeOf, targetHref } from "../ui/pages/annotations.js";
import { clientTable, engineRunTable, providerTable, storageFacts, tableSizes } from "../ui/pages/settings.js";

describe("stage 6 pages", () => {
  const T = "2026-10-25T10:00:00.000Z";

  test("benchmark candidates table: one row per conversation linking to it, the reasons with their numbers, marked and the model review beside them; empty says what fills it", () => {
    const m = candidatesModel([
      { conversation_id: "cv_a", score: 1.4567, reasons: [{ code: "cost_per_turn", value: 5 }, { code: "searches", value: 0.123456 }], marked: true, review: { problematic: true, kind: "code", reason: "loops on a failing test", model: "m", at: T } },
      { conversation_id: "cv_b", score: 0.5, reasons: [{ code: "abandoned", value: 1 }], marked: false },
    ]);
    expect(m.columns).toEqual(["Conversation", "Score", "Why", "In the set", "Model review"]);
    expect(m.rows.map((r: any) => r.href)).toEqual(["#/conversations/cv_a", "#/conversations/cv_b"]);
    expect(m.rows[0]!.cells).toEqual(["cv_a", { text: "1.46", cls: "num" }, "cost_per_turn 5, searches 0.12", "yes", "problematic (code): loops on a failing test"]);
    expect(m.rows[1]!.cells.slice(3)).toEqual(["—", "—"]);
    expect(candidatesModel([]).empty.length).toBeGreaterThan(40);
  });

  test("stage 6 actions: each POST as the pages build it, the spending ones priced by GET estimate, flags by target kind", () => {
    expect(actionRequest("run", "cv1", {})).toEqual({ path: "reflection/run", body: { conversation_id: "cv1" } });
    expect(actionRequest("run", null, { conversation_id: "cv2" })).toEqual({ path: "reflection/run", body: { conversation_id: "cv2" } });
    expect(actionRequest("dry_run", "cv1", { from_turn: "2", to_turn: "" })).toEqual({ path: "reflection/dry-run", body: { conversation_id: "cv1", from_turn: 2 } });
    expect(actionRequest("compare", "rq1", { models: "claude-haiku-4-5, gpt-5-codex  x", body: "forwarded", annotation_id: "" })).toEqual({ path: "compare", body: { request_id: "rq1", models: ["claude-haiku-4-5", "gpt-5-codex", "x"], body: "forwarded" } });
    expect(actionRequest("compare", null, { request_id: "rq2", models: "m", annotation_id: "an_1" }).body).toEqual({ request_id: "rq2", models: ["m"], body: "client", annotation_id: "an_1" });
    expect(actionRequest("eval", "an_1", {})).toEqual({ path: "eval", body: { annotation_ids: ["an_1"] } });
    expect(actionRequest("eval", null, { status: "resolved" })).toEqual({ path: "eval", body: { status: "resolved" } });
    expect(actionRequest("resolve", "an_1", { status: "wont_fix", resolution: "" })).toEqual({ path: "annotations/an_1/resolve", body: { status: "wont_fix" } });
    expect(actionRequest("flag", "rq1", { label: "missed_memory", ref_id: "mem_1", note: "should have come" }, "request")).toEqual({
      path: "annotations", body: { target_kind: "request", target_id: "rq1", label: "missed_memory", ref_id: "mem_1", note: "should have come" },
    });
    expect(actionRequest("flag", "m1", { label: "memory_wrong" }).body.target_kind).toBe("memory");
    for (const a of ["run", "dry_run", "compare", "eval"]) expect(SPENDING.has(a)).toBe(true);
    expect(FLAG_LABELS.request).toContain("memory_baseline");
    expect(Object.keys(FLAG_LABELS).sort()).toEqual(["conversation", "memory", "reflection_run", "request", "turn"]);
    // each says what happens and which models it may call; dry-run saves nothing
    expect(confirmText("run", { id: "cv1", input: {} })).toMatch(/cv1.*reflection model.*judge.*maintenance/);
    expect(confirmText("dry_run", { id: "cv1", input: { from_turn: "2", to_turn: "4" } })).toMatch(/turns 2 to 4 of conversation cv1.*saves nothing/);
    expect(confirmText("compare", { id: "rq1", input: { models: "a, b", body: "forwarded", annotation_id: "an_1" } })).toMatch(/rebuilt forwarded body.*rq1 to a, b.*flag an_1/);
    expect(confirmText("eval", { id: null, input: { status: "open" } })).toMatch(/every open flag.*memory_baseline by two calls/);
    expect(confirmText("flag", { id: "rq1", kind: "reflection_run", input: { label: "other" } })).toMatch(/on this reflection run/);
    expect(confirmText("resolve", { id: "an_1", input: { status: "resolved", resolution: "fixed" } })).toMatch(/Undo/);
  });

  test("a late estimate reply never lands on a cancelled and reopened dialog: only the latest ask's reply is shown", async () => {
    const replies: ((v: unknown) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise((ok) => replies.push(ok)));
    try {
      const act = new Act({ action: "compare", id: "rq1", onDone: () => {} });
      act.setState = ((p: any) => Object.assign(act.state, typeof p === "function" ? p(act.state) : p)) as never;
      const answer = (est: unknown) => ({ ok: true, json: async () => est });
      const settle = () => new Promise((r) => setTimeout(r, 0));
      act.check({ models: "a" });
      act.close();
      act.check({ models: "b" });
      expect(replies).toHaveLength(2);
      replies[0]!(answer({ parts: [], total_usd: 1, spent_today: 0, cap: 1, refusal: null, which: "a" }));
      await settle();
      expect(act.state.est).toBeNull();
      replies[1]!(answer({ parts: [], total_usd: 2, spent_today: 0, cap: 1, refusal: null, which: "b" }));
      await settle();
      expect(act.state.est.which).toBe("b");
      // cancelled with nothing reopened: the reply is dropped too
      act.close();
      act.check({ models: "c" });
      act.close();
      replies[2]!(answer({ which: "c" }));
      await settle();
      expect(act.state.est).toBeNull();
      // a body whose encoding would pass Node's 16 KiB header limit (a bare 431) is refused in the page, before any request
      act.check({ models: "א".repeat(2500) }); // 2,500 Hebrew letters: 15,000 encoded characters
      await settle();
      expect(replies).toHaveLength(3);
      expect(act.state.estError.message).toMatch(/too long to send/);
      act.check({ models: "a".repeat(2500) });
      expect(replies).toHaveLength(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("reflection models: runs with outcome (failure, partial, ok), usage and links; parked; maintenance; a run's decisions", () => {
    const run = { id: "ref1", conversation_id: "cv1", at: T, from_turn: 1, to_turn: 3, memories_returned: 3, saved: 1, unchanged: 1, failed: 1, failure: null, partial: true, model: "claude-haiku-4-5", usage_input: 1000, usage_output: null, ms: 2000, prompt_hash: "abc" };
    const runs = [run, { ...run, id: "ref2", failure: "parse", partial: false }, { ...run, id: "ref3", failed: 0, partial: false }];
    const t = runTable(runs, "UTC");
    expect(t.rows[0]!.href).toBe("#/reflection/ref1");
    expect(cells(t.rows[0])).toEqual(["2026-10-25 10:00", "cv1", "1–3", "3", "1", "1", "1", "partial", "claude-haiku-4-5", "1,000 / —", "2,000 ms", "abc"]);
    expect(runs.map(runOutcome)).toEqual(["partial", "parse", "ok"]);
    expect(t.rows.map((r) => r.cls)).toEqual(["warn", "warn", undefined]);
    expect(t.rows[0]!.cells[1]).toEqual({ text: "cv1", href: "#/conversations/cv1" });
    expect(runQuery({ failure: "parse", cursor: "c" })).toEqual({ failure: "parse", cursor: "c", limit: 50 });
    expect(cells(parkedTable([{ id: "cv9", project: null, last_failure: "save", reflected_through: 4, last_at: T }], "UTC").rows[0])).toEqual(["cv9", "—", "save", "4", "2026-10-25 10:00"]);
    const m = maintenanceTable([{ id: "e1", at: T, code: "maintenance.failed", ref_id: "mem1", message: "locked", json: null }], "UTC");
    expect(m.rows[0]!.cls).toBe("warn");
    expect(m.rows[0]!.cells[2]).toEqual({ text: "mem1", href: "#/memories/mem1" });
    expect(parkedTable([], "UTC").empty).toMatch(/Run now/);
    const d = runDecisionTable([{ id: "sd1", at: T, memory_id: "mem1", outcome: "created", relationship: "distinct", judge: "distinct", judge_ms: 30, candidates: 2, best_json: null, error_code: null }], "UTC");
    expect(cells(d.rows[0])).toEqual(["2026-10-25 10:00", "mem1", "created", "distinct", "distinct", "30 ms", "2", "—", "—"]);
  });

  test("cost models: groups with the total beside unknown rows (never $0), unknown rows with the reason, prices per engine run, the chart's series", () => {
    const groups = [{ key: "claude-haiku-4-5", agent: 0.5, side: 0, overhead: 0.0012345, unknown_rows: 0, total: 0.5012345, reported: 0.5, priced: 0.0012345 }, { key: "mystery", agent: 0, side: 0, overhead: 0, unknown_rows: 3, total: 0, reported: 0, priced: 0 }];
    const t = costTable(groups, "model");
    expect(t.columns).toEqual(["Model", "Agent (known)", "Side (known)", "Overhead (known)", "Total", "Reported", "Priced", "Unknown rows"]);
    expect(cells(t.rows[0])).toEqual(["claude-haiku-4-5", "$0.50", "$0.00", "$0.001235", "$0.50", "$0.50", "$0.001235", "0"]);
    expect(cells(t.rows[1])[4]).toBe("unknown (3 rows)");
    const u = unknownTable([{ request_id: "rq1", conversation_id: "cv1", at: T, model: "mystery", reason: "no_price" }, { request_id: "rq2", conversation_id: "cv1", at: T, model: "m", reason: "null_usage" }], "UTC");
    expect(u.rows.map((r) => cells(r)[3])).toEqual(["no price for the model", "usage not reported"]);
    expect(u.rows[0]!.href).toBe("#/conversations/cv1");
    const p = priceTable([{ id: "run_a", version: "0.1.0", started_at: T, prices: { "claude-haiku-4-5": { in: 1, out: 5, cache_read: 0.1 } } }], "UTC");
    expect(cells(p.rows[0])).toEqual(["run_a", "0.1.0", "2026-10-25 10:00", "claude-haiku-4-5", "$1", "$5", "$0.1", "—"]);
    const day = costSeries({ group: "day", range: { from: "2026-10-23", to: "2026-10-25" }, groups: [{ key: "2026-10-24", agent: 1, side: 2, overhead: 3 }] });
    expect(day).toEqual({ labels: ["2026-10-23", "2026-10-24", "2026-10-25"], series: [{ name: "agent", values: [0, 1, 0] }, { name: "side", values: [0, 2, 0] }, { name: "overhead", values: [0, 3, 0] }] });
    expect(costSeries({ group: "model", range: { from: "x", to: "x" }, groups }).labels).toEqual(["claude-haiku-4-5", "mystery"]);
  });

  test("models models: catalog with prices and aliases, aliases, bindings, latency per model and provider, compare groups side by side", () => {
    const aliases = { sonnet: { model: "claude-sonnet-4-5" }, fast: { pick: "fast" } };
    const c = catalogTable([{ name: "claude-sonnet-4-5", provider: "anthropic", kind: "anthropic", tier: "code", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 } }, { name: "local", provider: "ollama", kind: null, tier: "code", price: null }], aliases);
    expect(cells(c.rows[0])).toEqual(["claude-sonnet-4-5", "anthropic", "anthropic", "code", "$3", "$15", "$0.3", "$3.75", "sonnet"]);
    expect(cells(c.rows[1]).slice(2)).toEqual(["—", "code", "—", "—", "—", "—", "—"]);
    expect(aliasTable(aliases).rows.map(cells)).toEqual([["sonnet", "claude-sonnet-4-5"], ["fast", "the fast tier's pick"]]);
    const bound = bindingTable([{ conversation_id: "cv1", bound_model: "m", bound_at: T, expires_at: "2026-10-26T10:00:00.000Z" }, { conversation_id: "cv2", bound_model: "m", bound_at: "2026-10-01T10:00:00.000Z", expires_at: "2026-10-02T10:00:00.000Z" }], "UTC", Date.parse(T));
    expect(bound.columns).toEqual(["Conversation", "Bound model", "Bound at", "Expires"]);
    expect(bound.rows[0]!.href).toBe("#/conversations/cv1");
    expect(bound.rows.map((r) => [cells(r)[3], r.cls])).toEqual([["2026-10-26 10:00", undefined], ["expired 2026-10-02 10:00", "muted"]]);
    const s = statsTable([{ model: "m", provider: "p", requests: 10, errors: 1, error_rate: 0.1, switches: 2, translated: 3, native: 7, ttfb_ms_p50: 100, ttfb_ms_p95: null, duration_ms_p95: 900 }]);
    expect(cells(s.rows[0])).toEqual(["m", "p", "10", "1", "10.0%", "2", "7", "3", "100 ms", "—", "900 ms"]);
    expect(s.rows[0]!.cls).toBe("warn");
    expect(groupTable([{ id: "cmp_1", requests: 2, first_at: T }], "UTC").rows[0]!.href).toBe("#/models/cmp_1");
    const side = compareTable([
      { id: "rq1", requested_model: "a", served_model: "a", served_provider: "p", ok: true, usage_input: 10, usage_output: 5, cache_read: null, cache_write: null, cost: null, cost_unknown_reason: "no_price", first_byte_ms: 50, duration_ms: 90, stop_reason: "end_turn" },
      { id: "rq2", requested_model: "b", served_model: "b", served_provider: "q", ok: false, error: { code: "upstream.http_529" }, cost: 0.02, duration_ms: 10 },
    ]);
    expect(side.columns).toEqual(["", "a", "b"]);
    expect(side.rows.find((r) => r.key === "Cost")!.cells).toEqual(["Cost", "unknown (no price)", "$0.02"]);
    expect(side.rows.find((r) => r.key === "Outcome")!.cells).toEqual(["Outcome", "ok", "upstream.http_529"]);
  });

  test("models page: the fallbacks render as text cells (an event json with <script> renders escaped)", () => {
    const t = fallbackTable([{ model: "<script>alert(1)</script>", count: 3, lastReason: "cooldown", lastAt: "2026-10-25T10:00:00.000Z" }], "UTC");
    expect(t.columns).toEqual(["Model", "Fallbacks", "Last reason", "Last at"]);
    expect(cells(t.rows[0])).toEqual(["<script>alert(1)</script>", "3", "cooldown", "2026-10-25 10:00"]);
    expect(t.rows[0]!.cells.every((c: any) => typeof c === "string" || typeof c.text === "string")).toBe(true); // text cells only: the table escapes them
    expect(fallbackTable([], "UTC").empty).toMatch(/fallback/i);
  });

  test("errors models: groups by code, owner and retry with first and last seen and the per-day counts; the trend's six largest; samples", () => {
    const range = { from: "2026-10-23", to: "2026-10-25" };
    const g = { code: "upstream.http_529", kind: "error", owner: "provider", retry: "unknown", count: 3, first_seen: "2026-09-01T00:00:00.000Z", last_at: T, by_day: { "2026-10-23": 1, "2026-10-25": 2 }, samples: [{ at: T, conversation_id: "cv1", request_id: "rq1", message: "overloaded" }] };
    const t = errorTable([g], range, "UTC");
    expect(cells(t.rows[0])).toEqual(["upstream.http_529", "error", "provider", "unknown", "3", "2026-09-01 00:00", "2026-10-25 10:00", "1 · 0 · 2"]);
    const groups = Array.from({ length: 8 }, (_, i) => ({ ...g, code: `c${i}` }));
    const trend = trendSeries(groups, range);
    expect(trend.series).toHaveLength(6);
    expect(trend.series[0]).toEqual({ name: "c0 (provider)", values: [1, 0, 2] });
    expect(sampleTable(g.samples, "UTC").rows[0]!.href).toBe("#/conversations/cv1");
  });

  test("annotation models: filters, target links, export link, rows; outcomes never pass an unknown; the matrix per case per engine version", () => {
    expect(annotationQuery({ status: "open", label: "slow", cursor: "c" })).toEqual({ status: "open", label: "slow", target_kind: undefined, cursor: "c", limit: 50 });
    expect([targetHref("memory", "m1"), targetHref("conversation", "cv1"), targetHref("reflection_run", "ref1"), targetHref("request", "rq1")]).toEqual(["#/memories/m1", "#/conversations/cv1", "#/reflection/ref1", undefined]);
    expect(exportHref({ status: "open", label: "missed_memory", target_kind: "request" })).toBe("/_commons/api/v1/annotations/export.jsonl?status=open&label=missed_memory");
    expect(exportHref({})).toBe("/_commons/api/v1/annotations/export.jsonl");
    const a = { id: "an_1", target_kind: "memory", target_id: "m1", label: "memory_wrong", ref_id: null, note: "wrong date", status: "open", compare_group: "cmp_1", resolution: null, created_at: T };
    const t = annotationTable([a], "UTC");
    expect(t.rows[0]!.href).toBe("#/annotations/an_1");
    expect(cells(t.rows[0])).toEqual(["2026-10-25 10:00", "an_1", "memory m1", "memory_wrong", "—", "wrong date", "open", "cmp_1", "—"]);
    expect(t.rows[0]!.cells[7]).toEqual({ text: "cmp_1", href: "#/models/cmp_1" });
    // §7.2: a target or expected memory that is gone reads as deleted, still linked to its page (which offers undelete)
    const gone = annotationTable([{ ...a, ref_id: "m2", target_deleted: 1, ref_deleted: 1 }], "UTC").rows[0]!;
    expect([gone.cells[2], gone.cells[4]]).toEqual([{ text: "memory m1 (deleted)", href: "#/memories/m1" }, { text: "m2 (deleted)", href: "#/memories/m2" }]);

    expect(outcomeOf({ label: "missed_memory", passed: 1, detail: {} }).short).toBe("passed");
    expect(outcomeOf({ label: "missed_memory", passed: 0, detail: {} }).short).toBe("failed");
    expect(outcomeOf({ label: "good_example", passed: null, detail: { na: true, reason: "good_example is not evaluated" } })).toEqual({ short: "n/a", why: "good_example is not evaluated" });
    expect(outcomeOf({ label: "slow", passed: null, detail: { models: ["m"] } }).short).toBe("pending");
    expect(outcomeOf({ label: "memory_baseline", passed: null, detail: { a: {}, b: {} } }).short).toBe("pending");
    expect(outcomeOf({ label: "memory_baseline", passed: null, detail: { verdict: "same", order: ["with", "without"] } }).short).toBe("same");
    expect(outcomeOf({ label: "memory_wrong", passed: null, detail: { reason: "the judge was silent" } })).toEqual({ short: "inconclusive", why: "the judge was silent" });

    const runs = [
      { run: { id: "ev_2", at: "2026-10-25T12:00:00.000Z", version: "0.2.0" }, results: [{ annotation_id: "an_1", label: "missed_memory", passed: 1, detail: {} }] },
      { run: { id: "ev_1", at: T, version: "0.1.0" }, results: [{ annotation_id: "an_1", label: "missed_memory", passed: 0, detail: {} }, { annotation_id: "an_2", label: "slow", passed: null, detail: {} }] },
    ];
    const m = evalMatrix(runs, "UTC");
    expect(m.columns).toEqual(["Flag", "Label", "0.2.0 · 2026-10-25 12:00", "0.1.0 · 2026-10-25 10:00"]);
    expect(m.rows.map(cells)).toEqual([["an_1", "missed_memory", "passed", "failed"], ["an_2", "slow", "—", "pending"]]);
    expect(evalRunTable([{ id: "ev_1", at: T, version: null, source: "cli", cases: 2, passed: 1 }], "UTC").rows[0]!.href).toBe("#/annotations/ev_1");
  });

  test("memory_baseline: blind before the verdict (A and B only), then each slot's arm with tokens, cost and duration", () => {
    const blind = baselineModel({ label: "memory_baseline", model: "m", a: { answer: "first", error: null }, b: { answer: "second", error: null } });
    expect(blind).toEqual({ blind: true, model: "m", answers: [{ slot: "A", answer: "first", error: null }, { slot: "B", answer: "second", error: null }] });
    const arm = (n: number) => ({ request_id: `rq${n}`, usage_input: n * 100, usage_output: n, cache_read: 0, cache_write: null, cost: n === 1 ? null : 0.002, ms: n * 10, error: null });
    const shown = baselineModel({ label: "memory_baseline", model: "m", order: ["without", "with"], a: { answer: "first" }, b: { answer: "second" }, with_memory: arm(2), without_memory: arm(1), memory_ids: ["mem1"], verdict: "b", note: "B knew the shell style" });
    expect(shown.blind).toBe(false);
    expect(shown.answers.map((x: any) => [x.slot, x.arm, x.answer, x.usage_input])).toEqual([["A", "without memory", "first", 100], ["B", "with memory", "second", 200]]);
    expect(shown).toMatchObject({ verdict: "B better", note: "B knew the shell style", memory_ids: ["mem1"] });
    expect(armTable(shown.answers).rows.map(cells)).toEqual([["A", "without memory", "100", "1", "0 / —", "unknown", "10 ms", "—"], ["B", "with memory", "200", "2", "0 / —", "$0.002", "20 ms", "—"]]);
  });

  test("settings models: key and token presence only, engine runs, table sizes measured or not, the growth projection against storage_warn_gb", () => {
    expect(providerTable({ anthropic: { kind: "anthropic", url: null, key: true }, openai: { kind: "openai", url: "http://x", key: false } }).rows.map((r) => [cells(r), r.cls])).toEqual([
      [["anthropic", "anthropic", "default", "present"], undefined], [["openai", "openai", "http://x", "absent"], "warn"],
    ]);
    expect(cells(clientTable({ librechat: { mode: "chat", project: "personal", side_models: ["a", "b"], session_header: null, token: true } }).rows[0])).toEqual(["librechat", "chat", "personal", "a, b", "—", "present"]);
    expect(cells(engineRunTable([{ id: "run_a", kind: "serve", command: "serve", started_at: T, version: "0.1.0", git_sha: null, config_hash: "h1" }], "UTC").rows[0])).toEqual(["2026-10-25 10:00", "run_a", "serve", "serve", "0.1.0", "—", "h1"]);
    expect(tableSizes([{ name: "requests", rows: 10, bytes: null }, { name: "events", rows: 2, bytes: 4096 }]).rows.map(cells)).toEqual([["requests", "10", "not measured"], ["events", "2", "4.1 KB"]]);
    const s = { db_bytes: 1e9, trajectories_bytes: 0, requests_per_day_30d: 12.34, bytes_per_day: 5e8, projected_bytes_30d: 16e9, warn: false };
    expect(storageFacts(s, 10).at(-1)).toEqual(["Warning at (storage_warn_gb)", "10 GB · the projection passes it"]);
    expect(storageFacts({ ...s, warn: true }, 10).at(-1)![1]).toBe("10 GB · over it now");
    expect(storageFacts({ ...s, projected_bytes_30d: 1e9 }, 10).at(-1)![1]).toBe("10 GB");
  });
});

// ---- M10.6 Stage 4: Tools and Compare pages ----------------------------------------------------------------

import { perToolTable, toolsView } from "../ui/pages/tools.js";
import { compareView } from "../ui/pages/compare.js";
import { questionTile } from "../ui/pages/overview.js";
import { DIRECTION as UI_DIRECTION } from "../ui/lib/direction.js";
import { DIRECTION } from "../src/baseline.ts";

describe("M10.6 pages", () => {
  test("toolsView: the per-tool table, offered and never called, oversized results linked to their conversation, ≈ on the definitions' share", () => {
    const d = {
      offered_mean: 12.5, def_share: 0.234,
      per_tool: [{ name: "search_web", calls: 4, result_chars_p95: 41000, error_rate: 0.25, oversized: 1 }, { name: "read_file", calls: 1, result_chars_p95: null, error_rate: null, oversized: 0 }],
      unused: ["run_shell"],
      oversized: [{ conversation_id: "cv1", request_id: "rq2", name: "search_web", chars: 41000 }],
    };
    const tree = toolsView(d, "UTC");
    const text = textOf(tree);
    expect(text).toContain("≈ 23.4%");
    expect(text).toContain("12.5");
    expect(text).toContain("run_shell");
    expect(perToolTable(d.per_tool).rows.map((r) => [cells(r), r.cls])).toEqual([[["search_web", "4", "41,000", "25.0%", "1"], "warn"], [["read_file", "1", "—", "—", "0"], undefined]]);
    expect(walk(tree).filter((n) => n.type === "a").map((n) => n.props.href)).toEqual(["#/conversations/cv1"]);
    const none = textOf(toolsView({ offered_mean: null, def_share: null, per_tool: [], unused: [], oversized: [] }, "UTC"));
    expect(none).toMatch(/No tool call in this range/);
    expect(none).toMatch(/Every offered tool was called/);
    expect(none).not.toContain("≈");
  });

  test("compareView: better / worse / same / changed / n/a per metric, as diffBaselines", () => {
    const file = (label: string, m: Record<string, number | null>) => ({ label, metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === null ? { value: null, reason: "none" } : { value: v }])) });
    const a = file("before", { cost_per_turn_usd_p50: 0.02, cache_read_share: 0.7, agent_input_tokens_p50: 5000, tool_def_share: null, model_spend_share: 0.5, error_rate: 0.01 });
    const b = file("after", { cost_per_turn_usd_p50: 0.01, cache_read_share: 0.5, agent_input_tokens_p50: 5040, tool_def_share: 0.4, model_spend_share: 0.9, error_rate: 0.02 });
    const t = compareView(a, b);
    expect(t.columns).toEqual(["Metric", "before", "after", "Change", "Verdict"]);
    const verdicts = Object.fromEntries(t.rows.map((r) => [r.key, r.cells[4]]));
    expect(verdicts).toEqual({ cost_per_turn_usd_p50: "better", agent_input_tokens_p50: "same", model_spend_share: "changed", error_rate: "worse", cache_read_share: "worse", tool_def_share: "n/a" });
    const cost = t.rows.find((r) => r.key === "cost_per_turn_usd_p50")!;
    expect(cells(cost)).toEqual(["cost per turn usd p50", "$0.02", "$0.01", "-$0.01", "better"]);
    expect(t.rows.find((r) => r.key === "error_rate")!.cls).toBe("warn");
  });

  test("the UI direction table equals DIRECTION in src/baseline.ts", () => {
    expect(UI_DIRECTION).toEqual(DIRECTION);
  });

  test("Overview cost per question tile: p50 with p95 beside it; n/a with its reason", () => {
    expect(questionTile({ cost_per_turn_usd_p50: { value: 0.012 }, cost_per_turn_usd_p95: { value: 0.3 } })).toMatchObject({ label: "cost per question (median)", text: "$0.01 · p95 $0.30", na: false });
    expect(questionTile({ cost_per_turn_usd_p50: { value: null, reason: "no turns started in range" }, cost_per_turn_usd_p95: { value: null } }).text).toBe("n/a: no turns started in range");
  });

  test("Inbox lists oversized_tool_results and searches_per_turn_p95 breaches like the others", () => {
    const empty = { unassigned: [], open_annotations: [], new_error_codes: [], ui_memory: [], parked: [], conversation_splits: [], baseline_sample: [], week: "2026-W47" };
    const sec = inboxSections({ ...empty, threshold_breaches: [{ name: "oversized_tool_results", value: 2, warn: true }, { name: "searches_per_turn_p95", value: 6, warn: true }] }, "UTC").find((x) => x.key === "threshold_breaches")!;
    expect(sec.table.rows.map(cells)).toEqual([["oversized tool results", "2"], ["searches per turn p95", "6"]]);
  });
});
