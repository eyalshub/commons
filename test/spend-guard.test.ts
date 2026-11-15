import { afterEach, beforeEach, expect, test } from "vitest";
import { allowSpend } from "../src/dashboard/spend.ts";
import type { EventInput } from "../src/events.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { FixtureLine } from "./helpers/replay.ts";

const answer: FixtureLine = {
  seq: 1, at: "2026-10-18T10:00:00Z", endpoint: "/v1/messages", client: { name: "claude_code" },
  model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" }, stream: false,
  request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "hi" } },
  response: { status: 200, stopReason: "end_turn", content: [{ type: "text", text: "hello" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2 },
};
const HDR = { "content-type": "application/json" };
const anthropic = JSON.stringify({ model: "sonnet", max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
const openai = JSON.stringify({ model: "gpt-5-codex", messages: [{ role: "user", content: "hi" }] });

let c: Awaited<ReturnType<typeof startCommons>>;
beforeEach(async () => {
  c = await startCommons([answer, answer, answer, answer]);
  c.config.spend = { warn_usd: 1, hard_usd: 3 };
  c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_paid', 'k', 'other', '2026-01-01', '2026-01-01')").run();
});
afterEach(() => c.close());

let seq = 0;
/** A recorded row of today that cost `usd` (reported by the provider). */
const spent = (usd: number) =>
  c.db
    .prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, cost_usd, duration_ms)
      values (?, 'cv_paid', ?, ?, 'messages', 'client', 'm', 'm', 'p', 0, ?, 1)`)
    .run(`req_paid_${++seq}`, seq, new Date().toISOString(), usd);
const post = (path: string, body: string) => fetch(c.base + path, { method: "POST", headers: HDR, body });
const clientRows = () => (c.db.prepare("select count(*) as n from requests where conversation_id != 'cv_paid'").get() as { n: number }).n;
const insertEvent = (e: EventInput) =>
  c.db.prepare("insert into events(id, at, run_id, kind, code, owner, json) values (?, ?, ?, ?, ?, ?, ?)").run(`ev_${++seq}`, new Date().toISOString(), c.run.id, e.kind, e.code!, e.owner!, JSON.stringify(e.json));
const events = (code: string) => c.events().filter((e) => e.code === code);

test("under both levels: served as today, no spend event", async () => {
  spent(0.5);
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
  expect(events("spend.warn")).toEqual([]);
});

test("over the limit: 403 spend_cap in both formats with the limit named, no row, one refusal event each", async () => {
  spent(3.25);
  const a = await post("/v1/messages", anthropic);
  expect(a.status).toBe(403);
  const ab = (await a.json()) as { error: { type: string; message: string } };
  expect(ab.error.type).toBe("spend_cap");
  expect(ab.error.message).toMatch(/\$3\.2500 spent today \(UTC\) of the \$3\.00 limit.*allow more on the dashboard Overview/);
  const o = await post("/v1/chat/completions", openai);
  expect(o.status).toBe(403);
  expect(((await o.json()) as { error: { code: string } }).error.code).toBe("spend_cap");
  expect(clientRows()).toBe(0);
  expect(c.mock.calls).toHaveLength(0);
  expect(events("spend_cap").map((e) => e.kind)).toEqual(["refusal", "refusal"]);
});

test("count_tokens is free: served over the limit", async () => {
  spent(5);
  expect((await post("/v1/messages/count_tokens", anthropic)).status).toBe(200);
});

test("over warn: served, and one spend.warn for the day however many requests", async () => {
  spent(1.5);
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
  const warns = events("spend.warn");
  expect(warns).toHaveLength(1);
  expect(warns[0]).toMatchObject({ kind: "refusal", owner: "commons" });
  expect(JSON.parse(warns[0]!.json as string)).toEqual({ spent: 1.5, warn_usd: 1, hard_usd: 3 });
});

test("allowing more today lifts the limit; yesterday's allowance does not count", async () => {
  spent(3.25);
  allowSpend(c.config, 5, insertEvent, new Date(Date.now() - 86_400_000));
  expect((await post("/v1/messages", anthropic)).status).toBe(403);
  allowSpend(c.config, 1, insertEvent);
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
});

test("hard_usd off and no spend config never refuse", async () => {
  spent(50);
  c.config.spend = { warn_usd: null, hard_usd: null };
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
  delete c.config.spend;
  expect((await post("/v1/messages", anthropic)).status).toBe(200);
  expect(events("spend.warn")).toEqual([]);
});

test("a failing spend check is logged and the request is served", async () => {
  c.db.exec("alter table events rename to events_gone"); // spendLimit reads events: the check throws
  try {
    expect((await post("/v1/messages", anthropic)).status).toBe(200);
    expect(c.logs.map((l) => l.code)).toContain("spend.check_failed");
  } finally {
    c.db.exec("alter table events_gone rename to events");
  }
});

