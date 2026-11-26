import { test, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { Catalog } from "../src/catalog.ts";
import type { ModelEntry } from "../src/config.ts";
import { rebuildClientBody, rebuildForwarded } from "../src/dashboard/rebuild.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyContext } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { RecordStore } from "../src/record.ts";
import { deltaOf } from "../src/turns.ts";
import type { EmbedOf } from "../src/memory/search.ts";
import type { MemoryInput } from "../src/memory/store.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;

const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const SEED: MemoryInput[] = [
  { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
  { kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null },
];
const GPT_FAST: ModelEntry = { name: "gpt-5-mini", provider: "openai", tier: "fast", price: { in: 0.25, out: 2, cache_read: 0.025 } };
const onOpenAI = (f: FixtureLine[]): FixtureLine[] =>
  f.map((l) => ({ ...l, model: { ...l.model, requested: l.model.requested === "claude-haiku-4-5" ? GPT_FAST.name : "gpt-5-codex" } }));

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** Posts the fixture in order; `retry` re-posts that line's body once right after it (a client retry of a timed-out turn). */
async function replay(lines: FixtureLine[], opts: Parameters<typeof startCommons>[1], retry?: number) {
  const c = await startCommons(lines, opts);
  open.push(c);
  const bodies = rebuildRequests(lines);
  const post = async (i: number) => {
    const res = await fetch(c.base + lines[i]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) });
    await res.text();
  };
  for (const i of lines.keys()) {
    await post(i);
    if (i === retry) await post(i);
  }
  const rows = c.db.prepare("select id, seq, delta_json from requests where origin = 'client' order by seq").all() as Obj[];
  return { c, rows, catalog: new Catalog(c.config) };
}

test("rebuild equals the mock upstream's received body byte for byte for every request of the claude-code fixture, memory on, incl. a timed-out turn whose block a later request stored (Review Focus 6)", async () => {
  const turnA = fixture.findIndex((l) => l.turn === "start");
  const textA = (fixture[turnA]!.request.new as { text: string }).text;
  let slowed = false;
  // turn A's first query misses the 300 ms budget: it times out; its retry stores the block later requests carry
  const embedOf: EmbedOf = async (text) => {
    if (text === textA && !slowed) {
      slowed = true;
      await new Promise((r) => setTimeout(r, 450));
    }
    return new Float32Array([1, 0.5, 0.25]);
  };
  const { c, rows, catalog } = await replay(fixture, { memory: { enabled: true, seed: SEED, embedOf } }, turnA);
  const status = rows.map((r) => JSON.parse(r.delta_json).context?.status);
  expect(status[turnA]).toBe("timeout");
  expect(status[turnA + 1]).toBe("ok"); // the retry stored turn A's block
  expect(rows).toHaveLength(c.mock.calls.length);
  rows.forEach((r, i) => {
    const out = rebuildForwarded(c.db, catalog, r.id);
    expect(out.ok, `seq ${r.seq}`).toBe(true);
    expect(JSON.stringify((out as { body: Obj }).body), `seq ${r.seq}`).toBe(c.mock.calls[i]!.raw);
  });
  expect(String(c.mock.calls[turnA]!.raw)).not.toContain("<commons_memory");
  expect(String(c.mock.calls.at(-1)!.raw)).toContain("<commons_memory");
});

test("rebuild on the translated replay equals what the mock received", async () => {
  const lines = onOpenAI(fixture);
  const { c, rows, catalog } = await replay(lines, { models: [GPT_FAST], memory: { enabled: true, seed: SEED } });
  expect(c.mock.calls.every((x: Obj) => x.url === "/v1/chat/completions")).toBe(true);
  expect(c.mock.calls.some((x: Obj) => String(x.raw).includes("<commons_memory"))).toBe(true);
  rows.forEach((r, i) => {
    const out = rebuildForwarded(c.db, catalog, r.id);
    expect(out.ok, `seq ${r.seq}`).toBe(true);
    expect(JSON.stringify((out as { body: Obj }).body), `seq ${r.seq}`).toBe(c.mock.calls[i]!.raw);
  });
});

test("store_bodies delta → ok false with the reason", async () => {
  const { c, rows, catalog } = await replay(fixture.slice(0, 2), {});
  c.db.prepare("update requests set request_json = null where id = ?").run(rows[1]!.id); // what store_bodies delta writes
  expect(rebuildForwarded(c.db, catalog, rows[1]!.id)).toEqual({ ok: false, reason: expect.stringMatching(/store_bodies/) });
  expect(rebuildForwarded(c.db, catalog, "rq_none")).toEqual({ ok: false, reason: "request rq_none not found" });
});

test("rebuilds the forwarded body of a Skills-shape request", async () => {
  const db = openDb(":memory:");
  const record = new RecordStore(db, { trajectoriesDir: join(mkdtempSync(join(tmpdir(), "commons-rebuild-")), "t"), storeBodies: "full", maskSecrets: false, ownSecrets: [] });
  const store = new MemoryStore(db, (t) => t);
  store.insert({ kind: "fact", title: "Deploy window", content: "deploy on monday", project: null }, null);
  const body = {
    model: "m", tools: [{ name: "Bash", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "when do we deploy?" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_s", name: "list_available_skills", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_s", content: "[]" }] },
    ],
  };
  const delta = deltaOf(body, "anthropic");
  const identity = { conversationId: "cv_rebuild", conversationKey: "k".repeat(64), client: "claude_code" as const };
  // the row first, as the server creates the conversation before applyContext; its `at` is before the block is stored
  const { requestId } = record.write({
    identity, at: "2026-01-01T00:00:00.000Z", endpoint: "messages", origin: "client", requestedModel: "m", servedModel: "m", servedProvider: "p", stream: false,
    requestBody: body, responseBody: null, delta: { kind: delta.kind, context: { status: "ok", items: [] } } as never,
    usage: { input: null, output: null, cache_read: null, cache_write: null }, costUsd: null, firstByteMs: null, durationMs: 1, stopReason: null, error: null,
  });
  const sent = await applyContext(
    { db, store, embedOf: null, limit: 5, budgetBytes: 32768, timeoutMs: 300, today: () => "2026-10-21", log: () => {} },
    { body, format: "anthropic", conversationId: identity.conversationId, project: null, delta, endpoint: "messages" },
  );
  expect(sent.status).toBe("ok");
  const out = rebuildClientBody(db, requestId);
  expect(out.ok).toBe(true);
  expect(JSON.stringify((out as { body: Obj }).body)).toBe(JSON.stringify(sent.body));
});
