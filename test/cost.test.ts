import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { Catalog } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";
import type { RequestRow } from "../src/record.ts";
import { priceRequests, renderCostTable, type PricedRow } from "../src/cost.ts";
import { openDb } from "../src/db.ts";
import { RecordStore } from "../src/record.ts";
import { priceSnapshot, startRun } from "../src/runs.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

const config: Config = {
  port: 0,
  data_dir: ".",
  providers: { anthropic: { kind: "anthropic", key: "k" }, openai: { kind: "openai", key: "k" } },
  models: [
    { name: "claude-sonnet-5", provider: "anthropic", tier: "balanced", price: { in: 2, out: 10, cache_read: 0.2, cache_write: 2.5 } },
    { name: "claude-haiku-4-5", provider: "anthropic", tier: "fast", price: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } },
    { name: "gpt-5-mini", provider: "openai", tier: "fast", price: { in: 0.25, out: 2, cache_read: 0.025 } },
    { name: "text-embedding-3-small", provider: "openai", tier: "fast", price: { in: 0.02 } },
  ],
  aliases: {},
  defaults: { anthropic: "anthropic" },
  memory: { enabled: true, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 }, routing: { fallback: true }, tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
};
const catalog = new Catalog(config);

function row(seq: number, over: Partial<RequestRow> = {}): RequestRow {
  return {
    id: `rq_${seq}`, conversation_id: "c1", seq, at: "2026-10-20T00:00:00Z", endpoint: "messages", origin: "client", purpose: null,
    requested_model: "claude-sonnet-5", served_model: "claude-sonnet-5", served_provider: "anthropic", stream: 1,
    request_json: null, response_json: null, delta_json: null,
    usage_input: 1000, usage_output: 200, cache_read: 9000, cache_write: 500, cost_usd: null,
    first_byte_ms: null, duration_ms: 1, stop_reason: "end_turn", turn_id: null, switched_from: null, compare_group: null, error_json: null, ...over,
  };
}

test("computed = (input*in + output*out + cache_read*cr + cache_write*cw) / 1e6", () => {
  const r = priceRequests([row(1)], catalog);
  // 1000*2 + 200*10 + 9000*0.2 + 500*2.5 = 2000 + 2000 + 1800 + 1250 = 7050 µ$ → 0.00705
  expect(r.lines[0]!.computed).toBeCloseTo(0.00705, 9);
  expect(r.lines[0]!.reported).toBeNull();
  expect(r.lines[0]!.unknown).toBe(false);
  expect(r.agent).toBeCloseTo(0.00705, 9);
  expect(r.overhead).toBe(0);
  expect(r.unknownModels).toEqual([]);
});

test("reported cost wins over computed when present", () => {
  const r = priceRequests([row(1, { cost_usd: 0.5 })], catalog);
  expect(r.lines[0]!.reported).toBe(0.5);
  expect(r.lines[0]!.computed).toBeCloseTo(0.00705, 9);
  expect(r.agent).toBe(0.5);
});

test("an uncatalogued model is unknown, excluded from totals, listed in unknownModels", () => {
  const r = priceRequests([row(1), row(2, { served_model: "mystery-9" }), row(3, { served_model: "mystery-9" })], catalog);
  expect(r.lines[1]!.unknown).toBe(true);
  expect(r.lines[1]!.computed).toBeNull();
  expect(r.agent).toBeCloseTo(0.00705, 9);
  expect(r.unknownModels).toEqual(["mystery-9"]);
});

test("null usage prices as unknown, not zero", () => {
  const r = priceRequests([row(1, { cache_write: null })], catalog);
  expect(r.lines[0]!.unknown).toBe(true);
  expect(r.lines[0]!.computed).toBeNull();
  expect(r.agent).toBe(0);
  expect(r.unknownModels).toEqual([]); // the model is priced; the row is not
});

test("override applies to every request regardless of model", () => {
  const rows = [row(1), row(2, { served_model: "claude-haiku-4-5" }), row(3, { served_model: "mystery-9" })];
  const r = priceRequests(rows, catalog, { in: 1, out: 1, cache_read: 1, cache_write: 1 });
  // every row: (1000 + 200 + 9000 + 500) / 1e6 = 0.0107
  expect(r.lines.map((l) => l.computed)).toEqual([0.0107, 0.0107, 0.0107]);
  expect(r.unknownModels).toEqual([]);
  expect(r.agent).toBeCloseTo(0.0321, 9);
});

test("a partial override keeps the catalog price for the other fields", () => {
  const r = priceRequests([row(1)], catalog, { out: 100 });
  // 2000 + 200*100 + 1800 + 1250 = 25050 µ$
  expect(r.lines[0]!.computed).toBeCloseTo(0.02505, 9);
});

test("origin commons rows sum into overhead, client rows into agent", () => {
  const r = priceRequests([row(1), row(2, { origin: "commons", purpose: "reflection", served_model: "claude-haiku-4-5" })], catalog);
  // haiku: 1000*1 + 200*5 + 9000*0.1 + 500*1.25 = 1000 + 1000 + 900 + 625 = 3525 µ$
  expect(r.agent).toBeCloseTo(0.00705, 9);
  expect(r.overhead).toBeCloseTo(0.003525, 9);
});

test("renderCostTable prints one line per request, unknown rows as unknown, and both totals", () => {
  const r = priceRequests([row(1), row(2, { served_model: "mystery-9" }), row(3, { origin: "commons", cost_usd: 0.25 })], catalog);
  const text = renderCostTable(r);
  const lines = text.trim().split("\n");
  expect(lines.filter((l) => /^\s*[123]\s/.test(l))).toHaveLength(3);
  expect(text).toMatch(/\b2\s+mystery-9\b.*unknown/);
  expect(text).toMatch(/agent\s+\$?0\.00705/);
  expect(text).toMatch(/overhead\s+\$?0\.25/);
  expect(text).toMatch(/unknown.*mystery-9/);
});

test("fixture total matches the hand-computed value", async () => {
  const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // the helper's catalog prices sonnet-4-5 and haiku-4-5; price the rows here as spec §8 prices sonnet-5 and haiku-4-5
  const c = await startCommons(fixture);
  try {
    const bodies = rebuildRequests(fixture);
    for (const [i, line] of fixture.entries()) {
      const res = await fetch(c.base + line.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) });
      await res.text();
    }
    const rows = c.store.requests(c.db.prepare("select conversation_id from requests limit 1").get()!.conversation_id as string);
    expect(rows).toHaveLength(9);
    const renamed = rows.map((r) => ({ ...r, served_model: r.served_model === "claude-sonnet-4-5" ? "claude-sonnet-5" : r.served_model }));
    const r = priceRequests(renamed, catalog);
    // Usage is deterministic: the mock recomputes it from the rebuilt bodies (characters / 4 per block), so pin it first.
    expect(rows.map((x) => [x.usage_input, x.usage_output, x.cache_read, x.cache_write])).toEqual([
      [19, 9, 0, 42], [37, 96, 0, 5659], [45, 188, 5696, 54], [null, null, null, null], [null, null, null, null],
      [33, 44, 5893, 0], [26, 71, 5926, 36], [null, null, null, null], [35, 21, 6033, 0],
    ]);
    // Hand sum at the spec §8 prices (sonnet-5: 2 / 10 / 0.2 / 2.5, haiku-4-5: 1 / 5 / 0.1 / 1.25), in millionths of a dollar;
    // the three 529 rows (seq 4, 5, 8) have NULL usage and price as unknown:
    //   seq 1 haiku : 19*1 +  9*5  +    0*0.1 + 42*1.25  =   116.5
    //   seq 2 sonnet: 37*2 + 96*10 +    0*0.2 + 5659*2.5 = 15181.5
    //   seq 3 sonnet: 45*2 + 188*10 + 5696*0.2 + 54*2.5  =  3244.2
    //   seq 6 sonnet: 33*2 + 44*10 + 5893*0.2 +  0*2.5   =  1684.6
    //   seq 7 sonnet: 26*2 + 71*10 + 5926*0.2 + 36*2.5   =  2037.2
    //   seq 9 sonnet: 35*2 + 21*10 + 6033*0.2 +  0*2.5   =  1486.6
    //   total                                             = 23750.6, i.e. 0.0237506 USD
    expect(r.unknownModels).toEqual([]);
    expect(r.lines.filter((l) => l.unknown).map((l) => l.seq)).toEqual([4, 5, 8]);
    expect(r.overhead).toBe(0);
    expect(r.agent).toBeCloseTo(0.0237506, 6);
  } finally {
    await c.close();
  }
});

test("a partial override on an uncatalogued model leaves the row unknown and lists the model", () => {
  const u = priceRequests([row(1, { served_model: "mystery-9" })], catalog, { in: 3 });
  expect(u.lines[0]!.computed).toBeNull(); // output, cache_read and cache_write have no price: never priced as zero
  expect(u.lines[0]!.unknown).toBe(true);
  expect(u.agent).toBe(0);
  expect(u.unknownModels).toEqual(["mystery-9"]);
  // a missing price field only matters when that usage is non-zero
  const z = priceRequests([row(1, { served_model: "mystery-9", usage_output: 0, cache_read: 0, cache_write: 0 })], catalog, { in: 3 });
  expect(z.lines[0]!.computed).toBeCloseTo(0.003, 9);
  expect(z.unknownModels).toEqual([]);
});

test("count_tokens rows are left out of the table, the totals and unknownModels", () => {
  const r = priceRequests([row(1), row(2, { endpoint: "count_tokens", served_model: "mystery-9", usage_input: null, usage_output: null, cache_read: null, cache_write: null })], catalog);
  expect(r.lines.map((l) => l.seq)).toEqual([1]);
  expect(r.unknownModels).toEqual([]);
  expect(renderCostTable(r)).not.toMatch(/mystery-9/);
});

const gpt = { endpoint: "chat_completions", served_model: "gpt-5-mini", cache_read: null, cache_write: null } as const;

test("chat_completions row with input/output and NULL cache fields is priced from in/out (gpt price without cache_write)", () => {
  const r = priceRequests([row(1, gpt)], catalog);
  // 1000*0.25 + 200*2 = 650 µ$
  expect(r.lines[0]!.computed).toBeCloseTo(0.00065, 9);
  expect(r.lines[0]!.unknown).toBe(false);
  expect(r.agent).toBeCloseTo(0.00065, 9);
  expect(r.unknownModels).toEqual([]);
});

test("chat_completions row with every usage field NULL (stream died) stays unknown", () => {
  const r = priceRequests([row(1, { ...gpt, usage_input: null, usage_output: null })], catalog);
  expect(r.lines[0]!.unknown).toBe(true);
  expect(r.unknownModels).toEqual([]); // the model has every price its format needs (review round 1)
});

test("messages row with NULL cache_write stays unknown (Anthropic reports the field)", () => {
  const r = priceRequests([row(1, { cache_write: null })], catalog);
  expect(r.lines[0]!.unknown).toBe(true);
  expect(r.agent).toBe(0);
});

test("embeddings row with input only is priced from in; its model is not in unknownModels", () => {
  const r = priceRequests([row(1, { endpoint: "embeddings", origin: "commons", served_model: "text-embedding-3-small", usage_input: 4000, usage_output: null, cache_read: null, cache_write: null })], catalog);
  expect(r.lines[0]!.computed).toBeCloseTo(0.00008, 9);
  expect(r.overhead).toBeCloseTo(0.00008, 9);
  expect(r.unknownModels).toEqual([]);
});

test("the table still prints - for the NULL fields of a priced row", () => {
  const r = priceRequests([row(1, gpt)], catalog);
  expect(r.lines[0]!.usage).toEqual({ input: 1000, output: 200, cache_read: null, cache_write: null });
  expect(renderCostTable(r).split("\n")[1]).toMatch(/^\s*1\s+gpt-5-mini\s+1000\s+200\s+-\s+-\s+\$0\.000650$/);
});

test("a reported cost still wins over the computed one", () => {
  const r = priceRequests([row(1, { ...gpt, cost_usd: 0.01 })], catalog);
  expect(r.lines[0]!.computed).toBeCloseTo(0.00065, 9);
  expect(r.lines[0]!.reported).toBe(0.01);
  expect(r.agent).toBe(0.01);
});

test("an error embeddings row of a priced model is unknown but leaves unknownModels empty", () => {
  const r = priceRequests([row(1, { endpoint: "embeddings", origin: "commons", served_model: "text-embedding-3-small", usage_input: null, usage_output: null, cache_read: null, cache_write: null })], catalog);
  expect(r.lines[0]!.unknown).toBe(true);
  expect(r.unknownModels).toEqual([]);
});

// --- M5 Task 8: pricing reads the usage's format (F1) -----------------------------------------------

test("chat_completions row with input 1000 and cache_read 800: priced 200 × in + 800 × cache_read (F1)", () => {
  const r = priceRequests([row(1, { ...gpt, cache_read: 800 })], catalog);
  // 200*0.25 + 200*2 + 800*0.025 = 470 µ$
  expect(r.lines[0]!.computed).toBeCloseTo(0.00047, 9);
  expect(r.lines[0]!.usage).toEqual({ input: 1000, output: 200, cache_read: 800, cache_write: null }); // stored values stay as reported
});

test("translated messages row (served model openai-kind) with NULL cache_write: priced like chat_completions", () => {
  const r = priceRequests([row(1, { served_model: "gpt-5-mini", served_provider: "openai", cache_read: 800, cache_write: null })], catalog);
  expect(r.lines[0]!.computed).toBeCloseTo(0.00047, 9);
  expect(r.lines[0]!.unknown).toBe(false);
  expect(r.unknownModels).toEqual([]);
});

test("messages row on an anthropic-kind model with NULL cache_write stays unknown; input is not reduced", () => {
  expect(priceRequests([row(1, { cache_write: null })], catalog).lines[0]!.unknown).toBe(true);
  // 1000*2 + 200*10 + 9000*0.2 + 500*2.5 = 7050 µ$
  expect(priceRequests([row(1)], catalog).lines[0]!.computed).toBeCloseTo(0.00705, 9);
});

test("a reported cost still wins on OpenAI usage with cached tokens (the M1 fixture total is pinned above, unchanged)", () => {
  const r = priceRequests([row(1, { served_model: "gpt-5-mini", cache_read: 800, cache_write: null, cost_usd: 0.01 })], catalog);
  expect(r.lines[0]).toMatchObject({ reported: 0.01, unknown: false });
  expect(r.agent).toBe(0.01);
});

// --- M5 stage 3 review round 1 -------------------------------------------------------------------------

test("OpenAI usage with cache_read above input prices the input as 0, never negative", () => {
  const r = priceRequests([row(1, { ...gpt, usage_input: 500, cache_read: 800 })], catalog);
  // 0*0.25 + 200*2 + 800*0.025 = 420 µ$
  expect(r.lines[0]!.computed).toBeCloseTo(0.00042, 9);
});

test("a translated passthrough row (uncatalogued model on an openai-kind defaults.anthropic) is priced as OpenAI usage with an override", () => {
  const viaOpenai = new Catalog({ ...config, defaults: { anthropic: "openai" } });
  const r = priceRequests([row(1, { served_model: "llama-x", cache_read: 800, cache_write: null })], viaOpenai, { in: 0.25, out: 2, cache_read: 0.025, cache_write: 0 });
  expect(r.lines[0]!.computed).toBeCloseTo(0.00047, 9);
  expect(priceRequests([row(1, { served_model: "llama-x", cache_write: null })], new Catalog({ ...config, defaults: {} }), { in: 1, out: 1, cache_read: 1, cache_write: 1 }).lines[0]!.unknown).toBe(true); // unresolvable: Anthropic usage
});

test("cache hit counts agent prompt tokens only, with OpenAI's prompt_tokens not double-counting the cached part", () => {
  const r = priceRequests([
    row(1), // 9000 read of 1000 + 9000 + 500
    row(2, { endpoint: "chat_completions", served_model: "gpt-5-mini", usage_input: 1000, cache_read: 400, cache_write: null }), // 400 of 1000
    row(3, { origin: "commons" }),
    row(4, { usage_input: null, usage_output: null, cache_read: null, cache_write: null }),
  ], catalog);
  expect([r.cacheRead, r.prompt]).toEqual([9400, 11500]);
  expect(renderCostTable(r)).toMatch(/^cache hit 81\.7% of agent prompt tokens \(9400 of 11500\)$/m);
  expect(renderCostTable(priceRequests([row(1, { origin: "commons" })], catalog))).not.toMatch(/cache hit/);
});

const SONNET_PRICE = { in: 2, out: 10, cache_read: 0.2, cache_write: 2.5 };

test("a row priced with its run's snapshot: changing the catalog price after the run does not change its cost", () => {
  const db = openDb(":memory:");
  const run = startRun(db, config, "serve", null, "2026-10-22T00:00:00.000Z");
  const store = new RecordStore(db, { runId: run.id, trajectoriesDir: join(mkdtempSync(join(tmpdir(), "commons-cost-")), "t"), storeBodies: "none", maskSecrets: false, ownSecrets: [] });
  const { conversationId } = store.write({
    identity: { conversationId: "cv_snap", conversationKey: "k", client: "claude_code" }, at: "2026-10-22T00:00:01.000Z", endpoint: "messages", origin: "client",
    requestedModel: "claude-sonnet-5", servedModel: "claude-sonnet-5", servedProvider: "anthropic", stream: false, requestBody: {}, responseBody: {}, delta: { kind: "user_text", text: "hi" },
    usage: { input: 1000, output: 200, cache_read: 9000, cache_write: 500 }, costUsd: null, firstByteMs: null, durationMs: 1, stopReason: "end_turn", error: null,
    meta: { providerKind: "anthropic" },
  });
  const rows = store.pricedRows(conversationId);
  expect(rows).toEqual([expect.objectContaining({ seq: 1, provider_kind: "anthropic", price_json: JSON.stringify(priceSnapshot(config)) })]);
  const repriced = new Catalog({ ...config, models: config.models.map((m) => (m.name === "claude-sonnet-5" ? { ...m, price: { in: 20, out: 100, cache_read: 2, cache_write: 25 } } : m)) });
  const before = priceRequests(rows, catalog).agent;
  // 1000*2 + 200*10 + 9000*0.2 + 500*2.5 = 7050 µ$
  expect(before).toBeCloseTo(0.00705, 9);
  expect(priceRequests(rows, repriced).agent).toBe(before);
  expect(priceRequests(rows.map((r) => ({ ...r, price_json: null })), repriced).agent).toBeCloseTo(0.0705, 9); // no snapshot: the catalog of now
});

test("provider_kind openai on a messages row prices as OpenAI usage (F1) without a catalog lookup; unknown falls back to the catalog", () => {
  const noLookup = { price: () => { throw new Error("catalog.price called"); }, resolve: () => { throw new Error("catalog.resolve called"); } } as unknown as Catalog;
  const snapshot = JSON.stringify({ "gpt-oss": { in: 0.25, out: 2, cache_read: 0.025 } });
  const translated = row(1, { served_model: "gpt-oss", usage_input: 1000, usage_output: 200, cache_read: 400, cache_write: null, provider_kind: "openai", price_json: snapshot } as Partial<PricedRow>);
  const r = priceRequests([translated], noLookup);
  // F1: (1000 - 400)*0.25 + 200*2 + 400*0.025 = 560 µ$
  expect(r.lines[0]!.computed).toBeCloseTo(0.00056, 9);
  expect(priceRequests([{ ...translated, provider_kind: "anthropic" }], noLookup).lines[0]!.unknown).toBe(true); // anthropic usage needs a cache_write price
  const fallback = priceRequests([row(1, { served_model: "gpt-5-mini", cache_read: 400, cache_write: null, provider_kind: "unknown" } as Partial<PricedRow>)], catalog);
  expect(fallback.lines[0]!.computed).toBeCloseTo(0.00056, 9);
});

test("the M1 fixture total 0.0237506 is unchanged through pricedRows; a reported cost still wins", async () => {
  const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const c = await startCommons(fixture);
  try {
    const bodies = rebuildRequests(fixture);
    for (const [i, line] of fixture.entries()) {
      const res = await fetch(c.base + line.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) });
      await res.text();
    }
    const conv = c.db.prepare("select conversation_id from requests limit 1").get()!.conversation_id as string;
    // the run's snapshot at the spec §8 prices the hand sum uses (sonnet-5's for the served sonnet-4-5); the catalog has no prices at all
    c.db.prepare("update engine_runs set price_json = ? where id = ?").run(JSON.stringify({ "claude-sonnet-4-5": SONNET_PRICE, "claude-haiku-4-5": { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } }), c.run.id);
    const priceless = new Catalog({ ...config, models: config.models.map(({ price: _, ...m }) => m) });
    const r = priceRequests(c.store.pricedRows(conv), priceless);
    expect(r.lines.filter((l) => l.unknown).map((l) => l.seq)).toEqual([4, 5, 8]);
    expect(r.agent).toBeCloseTo(0.0237506, 6);
    expect(r.side).toBe(0);
    c.db.prepare("update requests set cost_usd = 0.5 where conversation_id = ? and seq = 1").run(conv);
    expect(priceRequests(c.store.pricedRows(conv), priceless).agent).toBeCloseTo(0.0237506 - 0.0001165 + 0.5, 6);
  } finally {
    await c.close();
  }
});

test("side rows (origin client, purpose side) are summed in side, not agent", () => {
  const r = priceRequests([row(1), row(2, { purpose: "side" })], catalog);
  expect(r.agent).toBeCloseTo(0.00705, 9);
  expect(r.side).toBeCloseTo(0.00705, 9);
  expect(renderCostTable(r)).toMatch(/^side\s+\$0\.007050$/m);
  expect(renderCostTable(priceRequests([row(1)], catalog))).not.toMatch(/^side/m);
});
