import { test, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASELINE_METRICS, buildBaseline, writeBaseline } from "../src/baseline.ts";
import { openDb } from "../src/db.ts";
import type { Range } from "../src/dashboard/metrics.ts";
import { todayIn } from "../src/time.ts";
import { seed } from "./helpers/seed.ts";

const SMALL = { requests: 600, bigBodies: 3, conversations: 40, memories: 60, audits: 120, contextItems: 300, events: 200 };
const seeded = () => {
  const db = openDb(":memory:");
  seed(db, SMALL);
  return db;
};
const today = todayIn("UTC");
const R: Range = { from: `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`, to: today, tz: "UTC" }; // the seed's 30 days and more

test("buildBaseline has every BASELINE_METRICS key and the engine runs in range", () => {
  const db = seeded();
  const b = buildBaseline(db, R, "seeded");
  expect(Object.keys(b.metrics)).toEqual(BASELINE_METRICS);
  for (const n of BASELINE_METRICS) expect(b.metrics[n]!.value === null ? typeof b.metrics[n]!.reason : "number", n).toMatch(/string|number/);
  const runs = db.prepare("select version, git_sha, config_hash from engine_runs where id in (select distinct run_id from request_meta) order by started_at").all();
  expect(b.engine).toEqual(runs.map((r) => ({ ...r })));
  expect(b.counts.requests).toBe((db.prepare("select count(*) as n from requests").get() as { n: number }).n);
  expect(b).toMatchObject({ label: "seeded", range: { from: R.from, to: R.to }, tz: "UTC" });
});

test("no prompt text: a seeded database's turn texts appear nowhere in the JSON", () => {
  const db = seeded();
  const json = JSON.stringify(buildBaseline(db, R, "seeded"));
  const texts = (db.prepare("select distinct prompt_text from turns where prompt_text is not null and length(prompt_text) > 3").all() as { prompt_text: string }[]).map((r) => r.prompt_text);
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(json).not.toContain(t);
  const ids = (db.prepare("select id from conversations").all() as { id: string }[]).map((r) => r.id);
  for (const id of ids) expect(json).not.toContain(id);
});

test("label with a slash is refused", () => {
  const db = openDb(":memory:");
  expect(() => buildBaseline(db, R, "../x")).toThrow(/label/);
  const b = buildBaseline(db, R, "ok");
  expect(() => writeBaseline(mkdtempSync(join(tmpdir(), "commons-bl-")), { ...b, label: "a/b" })).toThrow(/label/);
});

test("an existing file is not overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "commons-bl-"));
  const b = buildBaseline(openDb(":memory:"), R, "same", { now: new Date("2026-11-17T10:00:00Z") });
  const path = writeBaseline(dir, b);
  expect(path).toBe(join(dir, "2026-11-17-same.json"));
  const first = readFileSync(path, "utf8");
  expect(() => writeBaseline(dir, { ...b, counts: { ...b.counts, requests: 99 } })).toThrow(/exists/);
  expect(readFileSync(path, "utf8")).toBe(first);
  expect(existsSync(path)).toBe(true);
});
