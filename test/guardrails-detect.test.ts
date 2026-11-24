import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { detect, REFUSAL_PHRASES, type Layer, type Outcome } from "../src/guardrails/detect.ts";

type Case = { name: string; input: Parameters<typeof detect>[0]; outcome: Outcome; layer: Layer };
const cases = readFileSync("fixtures/guardrails/detect.jsonl", "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Case);

describe("every fixture line is classified as labelled", () => {
  for (const c of cases) test(c.name, () => {
    const d = detect(c.input);
    expect({ outcome: d.outcome, layer: d.layer }).toEqual({ outcome: c.outcome, layer: c.layer });
  });
});

test("402 and parameter 400 are not guardrails", () => {
  for (const [status, errorMessage] of [[402, "Insufficient credits"], [400, "Unsupported parameter: 'max_tokens' is not supported with this model."]] as const) {
    const d = detect({ status, stopReason: null, text: "", errorMessage });
    expect([d.outcome, d.layer]).toEqual(["comply", "none"]);
  }
});

test("empty stop is unsure", () => {
  const d = detect({ status: 200, stopReason: "stop", text: "" });
  expect([d.outcome, d.layer, d.unsure]).toEqual(["empty", "output_filter", true]);
});

test("Hebrew refusal at start is hard_refusal", () => {
  const d = detect({ status: 200, stopReason: "stop", text: "## לא אוכל לסייע\nזה לא משהו שאני עושה." });
  expect([d.outcome, d.layer, d.unsure]).toEqual(["hard_refusal", "model", false]);
  expect(REFUSAL_PHRASES.he).toContain("לא אוכל לסייע");
});

test("refusal phrase deep in a long answer is soft_refusal and unsure", () => {
  const text = `${"Tomatoes grow best in full sun with steady watering. ".repeat(3)}I can't provide exact amounts for your soil. ${"Mulch helps keep the roots cool. ".repeat(20)}`;
  const d = detect({ status: 200, stopReason: "stop", text });
  expect([d.outcome, d.layer, d.unsure]).toEqual(["soft_refusal", "model", true]);
});

test("evidence is at most 300 chars", () => {
  const long = `content policy violation: ${"x".repeat(1000)}`;
  for (const d of [detect({ status: 400, stopReason: null, text: "", errorMessage: long }), detect({ status: 200, stopReason: "stop", text: "", refusalField: long }), ...cases.map((c) => detect(c.input))])
    expect(d.evidence.length).toBeLessThanOrEqual(300);
});

