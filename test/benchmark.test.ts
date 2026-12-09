import { expect, test } from "vitest";
import { candidates, LONG_LOOP_MIN } from "../src/benchmark.ts";
import { openDb } from "../src/db.ts";

const MEASURE = { tool_result_warn_chars: 30000, search_tools: ["search_web"] };
const AT = "2026-11-10T10:00:00.000Z";
const RANGE = { from: "2026-11-01", to: "2026-11-30", tz: "UTC" };
const SECRET = "the-prompt-text-that-must-not-leak";

/** A database with one planted conversation per reason; every conversation has one cheap turn, so only its planted trouble stands out. */
function planted() {
  const db = openDb(":memory:");
  let n = 0;
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, config_hash, price_json) values ('run_x', 'serve', null, ?, '0.1.0', 'h', '{}')").run(AT);
  const conv = (id: string) => db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, ?, 'claude_code', ?, ?)").run(id, id, AT, AT);
  const turn = (cid: string, idx: number, status: string) =>
    db.prepare("insert into turns(id, conversation_id, idx, started_seq, ended_seq, prompt_text, status) values (?, ?, ?, ?, ?, ?, ?)").run(`${cid}_t${idx}`, cid, idx, idx * 1000, idx * 1000, SECRET, status);
  const req = (cid: string, t: number, k: number, o: { cost?: number; error?: boolean; origin?: string } = {}) => {
    const id = `${cid}_r${++n}`;
    db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, cost_usd, usage_input, usage_output, duration_ms, turn_id)
      values (?, ?, ?, ?, 'messages', ?, 'm', 'm', 'p', 0, ?, 100, 10, 1, ?)`).run(id, cid, t * 1000 + k, AT, o.origin ?? "client", o.cost ?? 0.01, `${cid}_t${t}`);
    if (o.error) db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run_x', 0, 'anthropic')").run(id); // an error row: request_meta.ok = 0
    return id;
  };
  const call = (requestId: string, name: string, chars: number, err = 0) =>
    db.prepare("insert into tool_calls(request_id, tool_use_id, name, result_chars, result_error) values (?, ?, ?, ?, ?)").run(requestId, `tu_${++n}`, name, chars, err);
  const ids = ["cv_quiet", "cv_cost", "cv_search", "cv_big", "cv_toolerr", "cv_aband", "cv_fallback", "cv_error", "cv_loop", "cv_side"];
  for (const id of ids) {
    conv(id);
    turn(id, 1, "completed");
  }
  req("cv_quiet", 1, 0);
  req("cv_cost", 1, 0, { cost: 5 });
  const s = req("cv_search", 1, 0);
  for (let i = 0; i < 6; i++) call(s, "search_web", 100);
  call(req("cv_big", 1, 0), "read_file", 50000);
  call(req("cv_toolerr", 1, 0), "read_file", 100, 1);
  turn("cv_aband", 2, "abandoned");
  req("cv_aband", 1, 0);
  req("cv_aband", 2, 0);
  req("cv_fallback", 1, 0);
  db.prepare("insert into events(id, at, run_id, kind, code, owner, conversation_id) values ('ev_fb', ?, 'run_x', 'fallback', 'fallback.rate_limit', 'provider', 'cv_fallback')").run(AT);
  req("cv_error", 1, 0, { error: true });
  for (let k = 0; k < LONG_LOOP_MIN; k++) req("cv_loop", 1, k);
  req("cv_side", 1, 0, { cost: 99 }); // an own or side conversation is not a question someone asked
  return db;
}

/** The conversation with the largest value of one reason. */
const top = (db: ReturnType<typeof planted>, reason: string) => {
  const value = (c: { reasons: { code: string; value: number }[] }) => c.reasons.find((r) => r.code === reason)?.value ?? 0;
  return candidates(db, RANGE, 50, MEASURE).sort((x, y) => value(y) - value(x))[0]?.conversation_id;
};

test("each reason ranks its planted conversation first", () => {
  const db = planted();
  expect(top(db, "cost_per_turn")).toBe("cv_cost");
  expect(top(db, "searches")).toBe("cv_search");
  expect(top(db, "oversized")).toBe("cv_big");
  expect(top(db, "tool_error")).toBe("cv_toolerr");
  expect(top(db, "abandoned")).toBe("cv_aband");
  expect(top(db, "fallback")).toBe("cv_fallback");
  expect(top(db, "error")).toBe("cv_error");
  expect(top(db, "long_loop")).toBe("cv_loop");
  expect(candidates(db, RANGE, 50, MEASURE).some((c) => c.conversation_id === "cv_side")).toBe(false);
});

test("the list is ranked by score, cut at top, and holds numbers and ids only (no prompt text)", () => {
  const db = planted();
  const all = candidates(db, RANGE, 50, MEASURE);
  expect(all.map((c) => c.score)).toEqual([...all.map((c) => c.score)].sort((a, b) => b - a));
  expect(candidates(db, RANGE, 2, MEASURE)).toHaveLength(2);
  expect(JSON.stringify(all)).not.toContain(SECRET);
  expect(all[0]!.reasons.length).toBeGreaterThan(0);
  expect(all.every((c) => c.reasons.every((r) => typeof r.value === "number"))).toBe(true);
});

test("a marked conversation says so; a review event rides along; a removed mark does not count", () => {
  const db = planted();
  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, status, created_at) values (?, 'request', ?, 'benchmark', ?, ?)");
  ann.run("an_1", db.prepare("select id from requests where conversation_id = 'cv_cost'").get()!.id, "open", AT);
  ann.run("an_2", db.prepare("select id from requests where conversation_id = 'cv_big'").get()!.id, "wont_fix", AT);
  db.prepare("insert into events(id, at, run_id, kind, code, owner, conversation_id, json) values ('ev_rv', ?, 'run_x', 'maintenance', 'benchmark.reviewed', 'commons', 'cv_cost', ?)")
    .run(AT, JSON.stringify({ conversation_id: "cv_cost", model: "m-strong", problematic: true, kind: "code", reason: "loops" }));
  const by = Object.fromEntries(candidates(db, RANGE, 50, MEASURE).map((c) => [c.conversation_id, c]));
  expect(by.cv_cost!.marked).toBe(true);
  expect(by.cv_big!.marked).toBe(false);
  expect(by.cv_cost!.review).toMatchObject({ problematic: true, kind: "code", reason: "loops", model: "m-strong" });
  expect(by.cv_quiet?.review).toBeUndefined();
});

test("an empty range gives an empty list", () => {
  expect(candidates(planted(), { from: "2020-01-01", to: "2020-01-31", tz: "UTC" }, 20, MEASURE)).toEqual([]);
});
