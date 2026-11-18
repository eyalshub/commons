import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { correctionOf, ladderOfTier, nextStronger, rulesTier, stronger, type RouteTier } from "../src/route-rules.ts";

const cases = JSON.parse(readFileSync("fixtures/route-cases.json", "utf8")) as { text: string; hasDocument: boolean; tier: RouteTier }[];
const signals = JSON.parse(readFileSync("fixtures/route-signals.json", "utf8")) as { positive: string[]; negative: string[] };

test("rulesTier matches every fixture case (≥ 30, Hebrew and English)", () => {
  expect(cases.length).toBeGreaterThanOrEqual(30);
  for (const c of cases) expect({ text: c.text.slice(0, 60), tier: rulesTier(c.text, c.hasDocument).tier }).toEqual({ text: c.text.slice(0, 60), tier: c.tier });
});

test("stronger: code and deep are equal, fast < balanced < both; nextStronger climbs fast → balanced → deep", () => {
  expect(stronger("balanced", "fast")).toBe(true);
  expect(stronger("code", "balanced")).toBe(true);
  expect(stronger("deep", "balanced")).toBe(true);
  expect(stronger("deep", "code")).toBe(false);
  expect(stronger("code", "deep")).toBe(false);
  expect(stronger("fast", "balanced")).toBe(false);
  expect([nextStronger("fast"), nextStronger("balanced"), nextStronger("code"), nextStronger("deep")]).toEqual(["balanced", "deep", undefined, undefined]);
});

test("correctionOf: every positive signal matches, no negative does (whole words, under 200 chars)", () => {
  expect(signals.positive.length).toBeGreaterThanOrEqual(20);
  expect(signals.negative.length).toBeGreaterThanOrEqual(20);
  for (const p of signals.positive) expect({ p, hit: !!correctionOf(p) }).toEqual({ p, hit: true });
  for (const n of signals.negative) expect({ n, hit: !!correctionOf(n) }).toEqual({ n, hit: false });
});

test("ladderOfTier: fast → chat/1, balanced → chat/2, code → code/2, deep → deep/3", () => {
  expect(ladderOfTier("fast")).toEqual({ family: "chat", rung: 1 });
  expect(ladderOfTier("balanced")).toEqual({ family: "chat", rung: 2 });
  expect(ladderOfTier("code")).toEqual({ family: "code", rung: 2 });
  expect(ladderOfTier("deep")).toEqual({ family: "deep", rung: 3 });
});
