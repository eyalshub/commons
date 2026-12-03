import { expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { eventSink } from "../src/events.ts";
import { startRun } from "../src/runs.ts";
import { allowSpend, spendLimit, spentTodayAll } from "../src/dashboard/spend.ts";
import type { Config } from "../src/config.ts";
import { Catalog } from "../src/catalog.ts";

const TZ = "Asia/Jerusalem";
const WINTER = new Date("2026-12-10T12:00:00Z"); // Jerusalem is UTC+2 in winter: the local day 2026-12-10 is 2026-12-09T22:00Z .. 2026-12-10T22:00Z

function setup() {
  const db = openDb(":memory:");
  const config = { timezone: TZ, spend: { warn_usd: 1, hard_usd: 3 } } as unknown as Config;
  const run = startRun(db, { ...config, providers: {}, models: [], aliases: {}, defaults: {} } as unknown as Config, "serve", null);
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_a', 'k', 'other', '2026-12-01', '2026-12-01'), ('cv_dashboard', 'd', 'other', '2026-12-01', '2026-12-01')").run();
  let seq = 0;
  const row = (at: string, cost: number | null, extra: { origin?: string; purpose?: string; conversation?: string; usage?: boolean } = {}) =>
    db
      .prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, usage_input, usage_output, cost_usd, duration_ms)
        values (?, ?, ?, ?, 'messages', ?, ?, 'm', 'unpriced-model', 'p', 0, ?, ?, ?, 1)`)
      .run(`req_${++seq}`, extra.conversation ?? "cv_a", seq, at, extra.origin ?? "client", extra.purpose ?? null, extra.usage ? 1000 : null, extra.usage ? 1000 : null, cost);
  const sink = eventSink(db, run.id, (t) => t, { stderr: () => {} });
  return { db, config, row, sink };
}

test("spentTodayAll: counts client and commons rows of today in Asia/Jerusalem, skips dashboard rows, unknown price = 0", () => {
  const { db, row } = setup();
  row("2026-12-10T08:00:00Z", 0.5); // agent
  row("2026-12-10T08:01:00Z", 0.25, { purpose: "side" }); // side
  row("2026-12-10T08:02:00Z", 0.125, { origin: "commons", purpose: "reflection" }); // own call outside the dashboard
  row("2026-12-10T08:03:00Z", 4, { origin: "commons", purpose: "dashboard.compare" }); // dashboard own call
  row("2026-12-10T08:04:00Z", 8, { origin: "commons", conversation: "cv_dashboard" });
  row("2026-12-10T08:05:00Z", null, { usage: true }); // an unpriced model: unknown, counts 0
  expect(spentTodayAll(db, TZ, WINTER)).toBeCloseTo(0.875, 9);
});

test("spentTodayAll with a catalog: a row its snapshot cannot price is priced at today's catalog; one no price covers still counts 0", () => {
  const { db, row } = setup();
  row("2026-12-10T08:00:00Z", 0.5); // reported cost
  row("2026-12-10T08:05:00Z", null, { usage: true }); // 1000 in + 1000 out of unpriced-model
  row("2026-12-10T08:06:00Z", null); // a failed call: no usage
  const priced = new Catalog({
    providers: { p: { kind: "openai", url: "http://x" } },
    models: [{ name: "unpriced-model", provider: "p", price: { in: 1, out: 2 } }],
    aliases: {}, defaults: {},
  } as unknown as Config);
  expect(spentTodayAll(db, TZ, WINTER)).toBeCloseTo(0.5, 9); // a report keeps unknown as unknown
  expect(spentTodayAll(db, TZ, WINTER, priced)).toBeCloseTo(0.5 + 0.001 + 0.002, 9);
  const empty = new Catalog({ providers: {}, models: [], aliases: {}, defaults: {} } as unknown as Config);
  expect(spentTodayAll(db, TZ, WINTER, empty)).toBeCloseTo(0.5, 9);
});

test("spentTodayAll: a row at 21:59:59Z counts for that local day, 22:00:00Z for the next", () => {
  const { db, row } = setup();
  row("2026-12-09T21:59:59Z", 1); // 2026-12-09 23:59:59 local
  row("2026-12-09T22:00:00Z", 2); // 2026-12-10 00:00:00 local
  row("2026-12-10T21:59:59Z", 4); // 2026-12-10 23:59:59 local
  row("2026-12-10T22:00:00Z", 8); // 2026-12-11 local
  expect(spentTodayAll(db, TZ, WINTER)).toBe(6);
  expect(spentTodayAll(db, TZ, new Date("2026-12-09T12:00:00Z"))).toBe(1);
});

test("spendLimit: today's spend, limits, and only today's allowances raise the limit", () => {
  const { db, config, row, sink } = setup();
  row("2026-12-10T08:00:00Z", 3.5);
  expect(spendLimit(db, config, WINTER)).toEqual({ day: "2026-12-10", spent: 3.5, warn_usd: 1, hard_usd: 3, allowed_usd: 0, limit_usd: 3 });
  allowSpend(config, 2, sink.event, new Date("2026-12-09T21:00:00Z")); // yesterday, local
  allowSpend(config, 2, sink.event, new Date("2026-12-10T09:00:00Z"));
  allowSpend(config, 0.5, sink.event, new Date("2026-12-10T10:00:00Z"));
  expect(spendLimit(db, config, WINTER)).toMatchObject({ allowed_usd: 2.5, limit_usd: 5.5 });
  const ev = db.prepare("select kind, code, owner, json from events where code = 'spend.allowed' order by rowid desc limit 1").get();
  expect(ev).toEqual({ kind: "maintenance", code: "spend.allowed", owner: "user", json: JSON.stringify({ usd: 0.5, day: "2026-12-10" }) });
});

test("spendLimit: no spend config and hard_usd null mean no limit", () => {
  const { db, row } = setup();
  row("2026-12-10T08:00:00Z", 100);
  expect(spendLimit(db, { timezone: TZ } as Config, WINTER)).toMatchObject({ spent: 100, warn_usd: null, hard_usd: null, limit_usd: null });
  expect(spendLimit(db, { timezone: TZ, spend: { warn_usd: 1, hard_usd: null } } as Config, WINTER)).toMatchObject({ warn_usd: 1, limit_usd: null });
});

test("config spend: defaults 1 / 3, false turns a level off, hard below warn is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-spend-"));
  const load = (extra: string) => {
    const file = join(dir, `${Math.random()}.yaml`);
    writeFileSync(file, `providers: { anthropic: { kind: anthropic, key: k } }
models: [{ name: m, provider: anthropic, tier: fast }]
${extra}`);
    return loadConfig(file, {});
  };
  expect(load("").spend).toEqual({ warn_usd: 1, hard_usd: 3 });
  expect(load("spend: { hard_usd: false }").spend).toEqual({ warn_usd: 1, hard_usd: null });
  expect(() => load("spend: { warn_usd: 5, hard_usd: 2 }")).toThrow(/spend\.hard_usd/);
});
