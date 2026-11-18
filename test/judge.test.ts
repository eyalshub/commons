import { expect, test } from "vitest";
import { Catalog } from "../src/catalog.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { JUDGE_SYSTEM, runJudge, trimTranscript } from "../src/judge.ts";
import type { OwnCallDeps, Sent } from "../src/llm.ts";
import { OUTCOME_BLOCK } from "../src/memory/prompts.ts";
import { recordDecision } from "../src/router.ts";

const MODELS: ModelEntry[] = [
  { name: "a1", provider: "p", tier: "fast", family: "chat", rung: 1 },
  { name: "strong", provider: "p", tier: "deep" },
];
const CONFIG = {
  port: 0, data_dir: "/tmp/commons", providers: { p: { kind: "openai", key: "k" } }, models: MODELS, aliases: {}, defaults: {},
  memory: { enabled: false, quiet_minutes: 15, judge_model: "x", reflection_model: "x", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: ["search_web"] },
  routing: { fallback: true, ladder: true, lambda: 10, judge_max_chars: 6000 },
} as unknown as Config;
const SINCE = "2026-11-10T00:00:00.000Z";

/** `n` ladder conversations, one turn each (a question, an answer served by a1), each with one reflection outcome of the given task. */
function seed(tasks: string[]) {
  const db = openDb(":memory:");
  tasks.forEach((task, i) => {
    const cv = `cv${i + 1}`;
    db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, ?, 'openwebui', ?, ?)").run(cv, cv, SINCE, SINCE);
    db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values (?, ?, 1, 1, ?, 'completed')").run(`t${i}`, cv, `question ${i}`);
    db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, duration_ms, turn_id, response_json) values (?, ?, 1, ?, 'chat_completions', 'client', 'commons-auto', 'a1', 'p', 0, 1, ?, ?)")
      .run(`rq${i}`, cv, "2026-11-17T10:00:00.000Z", `t${i}`, JSON.stringify({ choices: [{ message: { content: `answer ${i}` } }] }));
    const d = recordDecision(db, { conversationId: cv, at: "2026-11-17T10:00:00.000Z", tier: "fast", model: "a1", decidedBy: "model", reason: "r", family: "chat", score: 2, rung: 1, pool: ["a1"], pick: "only" });
    db.prepare("insert into route_outcomes(id, conversation_id, decision_id, at, source, model_graded, task, label_ok, note, grader_model, reflection_run_id) values (?, ?, ?, '2026-11-17T11:00:00.000Z', 'reflection', 'a1', ?, 1, 'n', 'refl', 'ref_1')")
      .run(`ro${i}`, cv, d, task);
  });
  return db;
}

/** A fake complete: answers `reply`, costs `cost` each; records every call. */
function fake(reply = '{"outcome":{"task":"done","label_ok":true,"note":"fine"}}', cost = 0.001) {
  const calls: { model: string; system: string; user: string; maxTokens: number; purpose: string; timeoutMs: number }[] = [];
  const send = async (_own: OwnCallDeps, req: (typeof calls)[number]): Promise<Sent> => {
    calls.push(req);
    return { text: reply, usage: { input: 100, output: 20, cache_read: null, cache_write: null }, model: req.model, ms: 1, costUsd: cost, servedProvider: "p" };
  };
  return { calls, send };
}

const deps = (db: ReturnType<typeof openDb>, send: ReturnType<typeof fake>["send"]) => ({ db, catalog: new Catalog(CONFIG), config: CONFIG, own: {} as OwnCallDeps, random: () => 0.5, send });
const OPTS = { samplePct: 100, since: SINCE, model: "strong", maxUsd: 0.5 };
const judgeRows = (db: ReturnType<typeof openDb>) => db.prepare("select conversation_id, source, model_graded, task, label_ok, note, grader_model, cost_usd from route_outcomes where source = 'judge' order by conversation_id").all();

test("judges a sample and reports agreement", async () => {
  const db = seed(["done", "done", "failed", "partial"]);
  const f = fake();
  const r = await runJudge(deps(db, f.send), OPTS);
  expect(r).toEqual({ graded: 4, costUsd: expect.closeTo(0.004, 9), agreeTask: 0.5, agreeLabel: 1, stoppedAtBudget: false });
  expect(judgeRows(db)).toHaveLength(4);
  expect(judgeRows(db)[0]).toEqual({ conversation_id: "cv1", source: "judge", model_graded: "a1", task: "done", label_ok: 1, note: "fine", grader_model: "strong", cost_usd: 0.001 });
  expect(f.calls[0]).toMatchObject({ model: "strong", system: JUDGE_SYSTEM, maxTokens: 150, purpose: "route_judge", timeoutMs: 60_000 });
  // the routing line is OUTCOME_BLOCK's first sentence, then a blank line, then the transcript
  expect(f.calls[0]!.user).toBe(`${OUTCOME_BLOCK("chat", 1, 2).split("\n")[0]}\n\nUSER: question 0\nASSISTANT: answer 0`);
});

test("stops at the budget", async () => {
  const db = seed(["done", "done", "done", "done"]);
  const f = fake(undefined, 0.02);
  const r = await runJudge(deps(db, f.send), { ...OPTS, maxUsd: 0.05 });
  expect(r).toMatchObject({ graded: 2, stoppedAtBudget: true });
  expect(r.costUsd).toBeCloseTo(0.04, 9);
  expect(f.calls).toHaveLength(2);
});

test("refuses a ladder model as judge", async () => {
  const db = seed(["done"]);
  const f = fake();
  await expect(runJudge(deps(db, f.send), { ...OPTS, model: "a1" })).rejects.toThrow(/a1/);
  await expect(runJudge(deps(db, f.send), { ...OPTS, model: "nope" })).rejects.toThrow(/nope/);
  expect(f.calls).toHaveLength(0);
});

test("skips already-judged conversations", async () => {
  const db = seed(["done", "failed"]);
  await runJudge(deps(db, fake().send), OPTS);
  const f = fake();
  expect(await runJudge(deps(db, f.send), OPTS)).toEqual({ graded: 0, costUsd: 0, agreeTask: null, agreeLabel: null, stoppedAtBudget: false });
  expect(f.calls).toHaveLength(0);
  expect(judgeRows(db)).toHaveLength(2);
});

test("trimTranscript keeps the first person message and the last answer whole; the result is within maxChars + their length", () => {
  const first = `USER: ${"q".repeat(300)}`;
  const last = `ASSISTANT: ${"z".repeat(400)}`;
  const turns = [`${first}\nASSISTANT: ${"a".repeat(3000)}`, ...Array.from({ length: 5 }, (_, i) => `USER: u${i}\nASSISTANT: ${"m".repeat(2000)}`), `USER: last q\n${last}`];
  const out = trimTranscript(turns, 1000);
  expect(out.startsWith(`${first}\n`)).toBe(true);
  expect(out.endsWith(`\n${last}`)).toBe(true);
  expect(out.length).toBeLessThanOrEqual(1000 + first.length + last.length);
  expect(out).toContain("…");
  expect(trimTranscript(["USER: hi\nASSISTANT: hello"], 1000)).toBe("USER: hi\nASSISTANT: hello");
});
