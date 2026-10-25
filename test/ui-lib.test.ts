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
