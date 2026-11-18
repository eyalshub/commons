import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cachePath, Discovery, FETCH_TIMEOUT_MS, parseOpenRouter, readCache } from "../src/discovery.ts";
import type { Config } from "../src/config.ts";
import type { EventInput } from "../src/events.ts";

// one switch so a test can make the cache rename fail, as if the process died between write and rename
const fsHooks = vi.hoisted(() => ({ failRename: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (fsHooks.failRename) throw new Error("killed before rename");
      return fs.renameSync(from, to);
    },
  };
});

afterEach(() => {
  fsHooks.failRename = false;
  vi.useRealTimers();
});

const FIXTURE = readFileSync(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8");

const config = (dir: string, over: Partial<Config> = {}): Config => ({
  port: 0,
  data_dir: dir,
  providers: {
    openrouter: { kind: "openai", key: "sk-or-secret", url: "https://openrouter.test/api/v1", discover: true },
    other: { kind: "openai", key: "sk-other", url: "https://other.test/v1", discover: false },
  },
  models: [],
  aliases: {},
  defaults: {},
  memory: { enabled: false, quiet_minutes: 15, judge_model: "", reflection_model: "", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 },
  discovery: { refresh_hours: 6 },
  routing: { fallback: true },
  tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
  ...over,
});

type Call = { url: string; init: RequestInit | undefined };
/** A fetch that answers each call with the next responder; records every call. */
function fakeFetch(...responders: (() => Promise<Response>)[]) {
  const calls: Call[] = [];
  const fn = ((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responders[Math.min(calls.length, responders.length) - 1]!;
    return next();
  }) as typeof fetch;
  return { fn, calls };
}
const ok = (body = FIXTURE) => () => Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
const never = () => new Promise<Response>(() => {});

function setup(...responders: (() => Promise<Response>)[]) {
  const dir = mkdtempSync(join(tmpdir(), "commons-discovery-"));
  const events: EventInput[] = [];
  const f = fakeFetch(...responders);
  const d = new Discovery(config(dir), { fetch: f.fn, event: (e) => events.push(e), now: () => Date.parse("2026-10-25T12:00:00Z") });
  return { dir, d, events, calls: f.calls };
}

test("parseOpenRouter: the fixture gives 5 models (non-text output dropped); per-token strings ×1e6 → in/out/cache_read; :free → { in: 0, out: 0 }; missing completion → no `out` key; tools from supported_parameters", () => {
  const models = parseOpenRouter(JSON.parse(FIXTURE));
  expect(models.map((m) => m.id)).toEqual([
    "google/gemini-4-argon",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "scaledown/summarize",
    "minimax/minimax-m3.1-flash",
    "anthropic/claude-haiku-5.5:batch",
  ]);
  const [argon, free, summarize, minimax, batch] = models;
  expect(argon).toEqual({ id: "google/gemini-4-argon", price: { in: 2, out: 10, cache_read: 0.1, cache_write: 0.1875 }, context: 1048576, tools: true, vision: true });
  expect(free!.price).toEqual({ in: 0, out: 0 });
  expect(summarize).toMatchObject({ price: { in: 0.04, out: 0 }, tools: false });
  expect(minimax!.price).toEqual({ in: 0.15, cache_read: 0.015 });
  expect("out" in minimax!.price).toBe(false);
  expect(batch!.price).toEqual({ in: 0.05, out: 0.25, cache_read: 0.005, cache_write: 0.0625 });
});

test("parseOpenRouter: a body without a data array throws; an entry without a string id or with a bad price string is skipped or has that field absent", () => {
  expect(() => parseOpenRouter({ error: "x" })).toThrow(/data/);
  expect(() => parseOpenRouter(null)).toThrow(/data/);
  const models = parseOpenRouter({ data: [{ name: "no id" }, { id: "a/b", pricing: { prompt: "-1", completion: "abc" } }] });
  expect(models).toEqual([{ id: "a/b", price: {}, context: null, tools: false }]);
});

test("refresh sends GET <url>/models with no authorization header, writes the cache, emits discovery.ok { provider, count: 5 }", async () => {
  const { dir, d, events, calls } = setup(ok());
  await d.refresh("openrouter");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://openrouter.test/api/v1/models");
  expect(calls[0]!.init?.method ?? "GET").toBe("GET");
  const headers = new Headers(calls[0]!.init?.headers);
  expect(headers.has("authorization")).toBe(false);
  expect(JSON.stringify(calls[0]!.init ?? {})).not.toContain("sk-or-secret");
  expect(d.models("openrouter")).toHaveLength(5);
  expect(d.find("openrouter", "scaledown/summarize")?.tools).toBe(false);
  expect(d.find("openrouter", "nope")).toBeUndefined();
  expect(d.models("other")).toEqual([]);
  const cached = JSON.parse(readFileSync(cachePath(dir, "openrouter"), "utf8"));
  expect(cached.fetched_at).toBe("2026-10-25T12:00:00.000Z");
  expect(cached.models).toEqual(d.models("openrouter"));
  expect(readFileSync(cachePath(dir, "openrouter"), "utf8")).not.toContain("sk-or-secret");
  expect(events).toEqual([{ kind: "discovery", code: "discovery.ok", json: { provider: "openrouter", count: 5 } }]);
});

test("refresh on HTTP 500, on invalid JSON, on a hanging fetch past FETCH_TIMEOUT_MS: memory keeps the previous list, cache untouched, one discovery.failed each, no throw", async () => {
  const { dir, d, events } = setup(ok(), () => Promise.resolve(new Response("down", { status: 500 })), ok("{not json"), never);
  await d.refresh("openrouter");
  const before = readFileSync(cachePath(dir, "openrouter"), "utf8");
  const list = d.models("openrouter");
  await d.refresh("openrouter");
  await d.refresh("openrouter");
  vi.useFakeTimers();
  const hanging = d.refresh("openrouter");
  await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
  await expect(hanging).resolves.toBeUndefined();
  expect(d.models("openrouter")).toEqual(list);
  expect(readFileSync(cachePath(dir, "openrouter"), "utf8")).toBe(before);
  const failed = events.filter((e) => e.code === "discovery.failed");
  expect(failed).toHaveLength(3);
  expect(failed.map((e) => (e.json as { reason: string }).reason)).toEqual([
    expect.stringContaining("500"),
    expect.stringMatching(/json/i),
    expect.stringContaining(`${FETCH_TIMEOUT_MS} ms`),
  ]);
  for (const e of failed) expect(e).toMatchObject({ kind: "discovery", json: { provider: "openrouter" } });
});

test("load() reads a good cache; a truncated cache file → models() is [], one discovery.cache_ignored, no throw", async () => {
  const first = setup(ok());
  await first.d.refresh("openrouter");
  const good = new Discovery(config(first.dir), { fetch: never as typeof fetch });
  good.load();
  expect(good.models("openrouter")).toEqual(first.d.models("openrouter"));
  expect(readCache(first.dir, "openrouter")?.fetchedAt).toBe("2026-10-25T12:00:00.000Z");

  const path = cachePath(first.dir, "openrouter");
  writeFileSync(path, readFileSync(path, "utf8").slice(0, 200));
  expect(readCache(first.dir, "openrouter")).toBeNull();
  const events: EventInput[] = [];
  const bad = new Discovery(config(first.dir), { fetch: never as typeof fetch, event: (e) => events.push(e) });
  expect(() => bad.load()).not.toThrow();
  expect(bad.models("openrouter")).toEqual([]);
  expect(events).toEqual([{ kind: "discovery", code: "discovery.cache_ignored", json: { provider: "openrouter", reason: expect.any(String) } }]);

  writeFileSync(path, JSON.stringify({ fetched_at: "x", models: [{ id: 1 }] })); // valid json, wrong shape
  expect(readCache(first.dir, "openrouter")).toBeNull();

  const empty = setup();
  const quiet: EventInput[] = [];
  new Discovery(config(empty.dir), { event: (e) => quiet.push(e) }).load(); // no file at all: nothing to say
  expect(quiet).toEqual([]);
  expect(readCache(empty.dir, "openrouter")).toBeNull();
});

test("cache write is tmp + rename: a crash simulated between write and rename leaves the old file intact", async () => {
  const { dir, d, events } = setup(ok(), ok(JSON.stringify({ data: [{ id: "only/one", pricing: { prompt: "0", completion: "0" } }] })));
  await d.refresh("openrouter");
  const before = readFileSync(cachePath(dir, "openrouter"), "utf8");
  fsHooks.failRename = true;
  await expect(d.refresh("openrouter")).resolves.toBeUndefined();
  expect(readFileSync(cachePath(dir, "openrouter"), "utf8")).toBe(before);
  expect(readCache(dir, "openrouter")?.models).toHaveLength(5);
  expect(d.models("openrouter").map((m) => m.id)).toEqual(["only/one"]); // the fetch itself succeeded
  expect(events.at(-1)).toMatchObject({ code: "discovery.failed", json: { provider: "openrouter", reason: expect.stringContaining("cache write") } });
});

test("start(): fetches once immediately and again after refresh_hours (fake timers); stop() ends it; a provider without discover: true is never fetched", async () => {
  vi.useFakeTimers();
  const { d, calls } = setup(ok());
  d.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.map((c) => c.url)).toEqual(["https://openrouter.test/api/v1/models"]);
  await vi.advanceTimersByTimeAsync(6 * 3600_000 - 1);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(2);
  d.stop();
  await vi.advanceTimersByTimeAsync(24 * 3600_000);
  expect(calls).toHaveLength(2);
  expect(calls.every((c) => !c.url.includes("other.test"))).toBe(true);
});

test("stop() aborts a fetch in flight: a hanging one resolves at once, a late answer is dropped; no event, no cache file", async () => {
  let answer!: (r: Response) => void;
  const late = () => new Promise<Response>((r) => (answer = r));
  const { dir, d, events, calls } = setup(never, late);
  const hanging = d.refresh("openrouter");
  d.stop();
  await expect(hanging).resolves.toBeUndefined(); // well before FETCH_TIMEOUT_MS: the test would time out otherwise
  expect((calls[0]!.init!.signal as AbortSignal).aborted).toBe(true);
  const answered = d.refresh("openrouter");
  d.stop();
  answer(await ok()());
  await answered;
  expect(events).toEqual([]);
  expect(d.models("openrouter")).toEqual([]);
  expect(readCache(dir, "openrouter")).toBeNull();
});

test("cachePath rejects '../x', 'a/b', '' ", () => {
  for (const bad of ["../x", "a/b", "", "a\\b", ".."]) expect(() => cachePath("/data", bad)).toThrow(/provider name/);
  const p = cachePath("/data", "openrouter");
  expect(dirname(p)).toBe(join("/data", "models"));
  expect(p).toBe(join("/data", "models", "openrouter.json"));
  expect(() => readCache("/data", "../x")).toThrow(/provider name/);
});

test("refresh of a provider not in the config or without discover: true fetches nothing and throws nothing", async () => {
  const { d, calls, events } = setup(ok());
  await d.refresh("other");
  await d.refresh("nope");
  expect(calls).toEqual([]);
  expect(events).toEqual([]);
});

test("parseOpenRouter: input_modalities with image → vision: true; without it the key is absent", () => {
  const models = parseOpenRouter({ data: [{ id: "a/sees", architecture: { input_modalities: ["text", "image"] } }, { id: "a/text", architecture: { input_modalities: ["text"] } }] });
  expect(models.map((m) => m.vision)).toEqual([true, undefined]);
});
