import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type SeedScale = { requests: number; bigBodies: number; conversations: number; memories: number; audits: number; contextItems: number; events: number };

/** A small deterministic PRNG (mulberry32), so a seed is the same database every time. */
export function mulberry32(seedValue: number): () => number {
  let a = seedValue >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 86_400_000;
const MODELS = [
  { name: "claude-sonnet-4-5", provider: "anthropic", kind: "anthropic", endpoint: "messages" },
  { name: "claude-haiku-4-5", provider: "anthropic", kind: "anthropic", endpoint: "messages" },
  { name: "gpt-5-codex", provider: "openai", kind: "openai", endpoint: "chat_completions" },
] as const;
const PRICES = { "claude-sonnet-4-5": { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 }, "claude-haiku-4-5": { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 }, "gpt-5-codex": { in: 1.25, out: 10, cache_read: 0.125 } };
const PROFILES = [null, "librechat", "openwebui"] as const;
const PROJECTS = ["alpha", "beta", "personal", null] as const;
const STATUSES = ["ok", "ok", "ok", "cached", "empty", "timeout", "error", "skipped"];
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Fills an opened (migrated) database with a coherent recorded history spread over the last 30 days: two engine runs, conversations with
 * profiles and meta, requests (client, side, own calls, errors, NULL usage; `bigBodies` of them with ~200 KB bodies) with request_meta,
 * turns, tool calls, memories, audit rows with sources, context items, events, reflection runs with decisions, annotations and one eval run.
 * Used by tests at small scale and by the bench at §11.1 scale.
 */
export function seed(db: DatabaseSync, scale: SeedScale, rng: () => number = mulberry32(42)): void {
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rng() * a.length)]!;
  const runs = ["run_seed_a", "run_seed_b"];
  const ins = (sql: string) => db.prepare(sql);
  db.exec("begin");
  try {
    const run = ins("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values (?, 'serve', null, ?, ?, null, ?, ?)");
    run.run(runs[0]!, iso(now - 31 * DAY), "0.1.0", hash("a"), JSON.stringify(PRICES));
    run.run(runs[1]!, iso(now - 10 * DAY), "0.2.0", hash("b"), JSON.stringify(PRICES));

    const conv = ins("insert into conversations(id, session_id, conversation_key, client, client_version, project, bound_model, bound_at, first_at, last_at, last_failure) values (?, null, ?, ?, null, ?, ?, ?, ?, ?, ?)");
    const cmeta = ins("insert into conversation_meta(conversation_id, profile, first_text_hash, project_source) values (?, ?, ?, ?)");
    const convs: { id: string; start: number; profile: string | null; seq: number; clientRows: number }[] = [];
    for (let i = 0; i < scale.conversations; i++) {
      const id = `cv_seed_${i}`;
      const profile = PROFILES[i % 3]!;
      const start = now - (1 + rng() * 29) * DAY;
      const bound = i % 7 === 0 ? "claude-sonnet-4-5" : null;
      conv.run(id, hash(id), profile ? "other" : "claude_code", PROJECTS[i % 4]!, bound, bound ? iso(start) : null, iso(start), iso(start), i % 25 === 3 ? "save" : null);
      // every fourth chat opens with the same words as another (a first-message collision)
      cmeta.run(id, profile, profile ? hash(`first ${i % 4 === 1 ? 0 : i}`) : null, profile ? "profile" : pick(["header", "cwd", "none"]));
      convs.push({ id, start, profile, seq: 0, clientRows: 0 });
    }

    const req = ins(
      `insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, request_json, response_json, delta_json,
        usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, stop_reason, turn_id, switched_from, compare_group, error_json)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const meta = ins(
      `insert into request_meta(request_id, run_id, ok, profile, identity_source, route_source, provider_kind, translated, parse_fault, dropped_fields, lost_race,
        commons_ms, identity_ms, route_ms, context_ms, embed_ms, redactions, ui_memory, reflection_run_id, context_status) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, 0, ?, ?, ?, ?, ?, 0, ?, null, ?)`,
    );
    const turn = ins("insert into turns(id, conversation_id, idx, started_seq, ended_seq, prompt_text, status) values (?, ?, ?, ?, ?, ?, ?)");
    const tool = ins("insert into tool_calls(request_id, tool_use_id, name, arguments_json, result_request_id, result_text) values (?, ?, ?, ?, ?, ?)");
    const turnStarts: string[] = [];
    const requestIds: string[] = [];
    const currentTurn = new Map<string, { id: string; idx: number }>();
    for (let i = 0; i < scale.requests; i++) {
      const c = convs[i % convs.length]!;
      const seq = ++c.seq;
      const at = Math.min(now - 1000, c.start + seq * 60_000);
      const model = MODELS[(i >> 2) % MODELS.length]!;
      const commons = rng() < 0.1;
      const side = !commons && !!c.profile && rng() < 0.1;
      const failed = rng() < 0.03;
      const nullUsage = !failed && rng() < 0.05;
      const id = `rq_seed_${i}`;
      const big = i < scale.bigBodies;
      const text = big ? "x".repeat(150_000 + Math.floor(rng() * 100_000)) : `message ${i}`;
      const starts = !commons && !side && (c.clientRows++ % 3 === 0);
      let turnId: string | null = null;
      if (starts) {
        const idx = (currentTurn.get(c.id)?.idx ?? 0) + 1;
        turnId = `tn_seed_${i}`;
        turn.run(turnId, c.id, idx, seq, seq + 2, `prompt ${i} for ${c.id}`, rng() < 0.1 ? "abandoned" : rng() < 0.05 ? "open" : "completed");
        currentTurn.set(c.id, { id: turnId, idx });
        turnStarts.push(id);
      } else if (!commons && !side) turnId = currentTurn.get(c.id)?.id ?? null;
      const usage = failed || nullUsage ? [null, null, null, null] : [100 + Math.floor(rng() * 5000), 50 + Math.floor(rng() * 800), Math.floor(rng() * 50_000), Math.floor(rng() * 2000)];
      const delta = starts ? { kind: "user_text", text: "(seeded)", context: { status: pick(STATUSES), items: [] } } : { kind: "continue" };
      req.run(
        id, c.id, seq, iso(at), model.endpoint, commons ? "commons" : "client", commons ? pick(["reflection", "judge", "embedding"]) : side ? "side" : null,
        i % 11 === 0 ? "commons-auto" : model.name, model.name, model.provider, commons ? 0 : 1,
        JSON.stringify({ model: model.name, messages: [{ role: "user", content: text }] }), JSON.stringify({ content: [{ type: "text", text: `answer ${i}` }] }), JSON.stringify(delta),
        usage[0]!, usage[1]!, usage[2]!, usage[3]!, null, failed ? null : 200 + Math.floor(rng() * 800), 500 + Math.floor(rng() * 5000), failed ? null : "end_turn", turnId,
        i % 37 === 0 ? "claude-haiku-4-5" : null, i % 97 === 0 ? `cg_seed_${Math.floor(i / 97) % 5}` : null,
        failed ? JSON.stringify({ code: "upstream.http_529", owner: "provider", retry: "backoff", status: 529 }) : null,
      );
      meta.run(
        id, runs[at < now - 10 * DAY ? 0 : 1]!, failed ? 0 : 1, commons ? null : c.profile, commons ? null : c.profile ? "chat" : "session_header",
        commons ? null : i % 11 === 0 ? "alias" : "catalog", model.kind, 0, null,
        commons ? null : 5 + Math.floor(rng() * 40), commons ? null : 1, commons ? null : 1, starts ? 10 + Math.floor(rng() * 200) : null, starts && rng() < 0.8 ? 20 + Math.floor(rng() * 150) : null,
        !commons && c.profile === "openwebui" && rng() < 0.05 ? 1 : 0, starts ? (delta as { context: { status: string } }).context.status : null,
      );
      if (!commons && !side && i % 5 === 0) tool.run(id, `toolu_${i}`, pick(["Bash", "Read", "Edit"]), '{"cmd":"ls"}', rng() < 0.9 ? null : id, null);
      requestIds.push(id);
    }
    db.exec(`update conversations set request_count = (select count(*) from requests r where r.conversation_id = conversations.id),
      turn_count = (select count(*) from turns t where t.conversation_id = conversations.id),
      first_at = coalesce((select min(at) from requests r where r.conversation_id = conversations.id), first_at),
      last_at = coalesce((select max(at) from requests r where r.conversation_id = conversations.id), last_at)`);

    const mem = ins(
      `insert into memories(id, kind, project, title, content, state, valid_from, superseded_by, confidence, source_conversation_id, recorded_by, embedding, created_at, updated_at, last_reviewed_at)
       values (?, ?, ?, ?, ?, ?, ?, null, ?, ?, null, null, ?, ?, null)`,
    );
    const memIds: string[] = [];
    for (let i = 0; i < scale.memories; i++) {
      const id = `mem_seed_${i}`;
      const at = iso(now - rng() * 30 * DAY);
      mem.run(id, pick(["fact", "preference", "procedure", "contact"]), i % 10 === 0 ? "_unassigned" : PROJECTS[i % 4]!, `title ${i}`, `content of memory ${i}`, "active", at.slice(0, 10), 50,
        i % 2 ? convs[i % convs.length]?.id ?? null : null, at, at);
      memIds.push(id);
    }
    const audit = ins("insert into memory_audit(id, memory_id, action, reason, before_json, after_json, at) values (?, ?, ?, ?, ?, ?, ?)");
    const ameta = ins("insert into memory_audit_meta(audit_id, source) values (?, ?)");
    for (let i = 0; i < scale.audits && memIds.length; i++) {
      const id = `aud_seed_${i}`;
      const m = memIds[i % memIds.length]!;
      const action = i < memIds.length ? "insert" : pick(["merge", "move", "supersede", "restore"]);
      const row = JSON.stringify({ id: m, project: "alpha", state: "active", source_conversation_id: i % 2 ? "cv_seed_1" : null });
      audit.run(id, m, action, null, action === "insert" ? null : row, row, iso(now - rng() * 30 * DAY));
      ameta.run(id, i < memIds.length ? pick(["cli", "reflection", "dashboard"]) : pick(["cli", "dashboard", "correction", "reflection", "maintenance"]));
    }
    const item = ins("insert or ignore into context_items(request_id, memory_id, rank, score, cosine, keyword, injected) values (?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < scale.contextItems && turnStarts.length && memIds.length; i++) {
      const rank = (i % 10) + 1;
      item.run(turnStarts[Math.floor(i / 10) % turnStarts.length]!, memIds[(i * 7) % memIds.length]!, rank, 1 / rank, rank > 5 ? 0.2 : 0.6, rank % 2, rank <= 5 ? 1 : 0);
    }
    const ev = ins("insert into events(id, at, run_id, kind, code, owner, retry, message, conversation_id, request_id, ref_id, json) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)");
    for (let i = 0; i < scale.events; i++) {
      const kind = pick(["error", "refusal", "maintenance", "dashboard.timing"]);
      const code = kind === "error" ? pick(["upstream.http_529", "context.failed", "record.context_items_failed"]) : kind === "refusal" ? pick(["invalid_json", "model_unresolved"]) : kind === "maintenance" ? "maintenance.done" : "GET /conversations";
      const owner = kind === "refusal" ? "client" : kind === "error" ? (code.startsWith("upstream") ? "provider" : "commons") : null;
      const r = requestIds.length ? requestIds[i % requestIds.length]! : null;
      ev.run(`ev_seed_${i}`, iso(now - rng() * 30 * DAY), pick(runs), kind, code, owner, kind === "error" ? "unknown" : null, `seeded ${kind}`, kind === "error" && r ? convs[i % convs.length]!.id : null,
        kind === "error" ? r : null, kind === "dashboard.timing" ? JSON.stringify({ ms: Math.floor(rng() * 200) }) : null);
    }
    const rrun = ins(
      `insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, failure, model, usage_input, usage_output, ms)
       values (?, ?, ?, 1, 3, 3, ?, ?, ?, ?, ?, 1, ?, 'claude-haiku-4-5', 1000, 100, 2000)`,
    );
    const rmeta = ins("insert into reflection_run_meta(reflection_run_id, prompt_hash, raw_reply_path) values (?, ?, ?)");
    const decision = ins(
      `insert into save_decisions(id, at, run_id, source, reflection_run_id, memory_id, outcome, relationship, judge, judge_ms, candidates, best_json, error_code)
       values (?, ?, ?, 'reflection', ?, ?, ?, ?, ?, ?, ?, null, ?)`,
    );
    for (let i = 0; i < Math.ceil(scale.conversations / 10); i++) {
      const id = `ref_seed_${i}`;
      const failure = i % 6 === 1 ? "parse" : i % 6 === 2 ? "call" : null;
      const saved = failure ? 0 : 2;
      rrun.run(id, convs[i * 10 % convs.length]!.id, iso(now - rng() * 30 * DAY), saved + 1, saved, failure ? 0 : 1, i % 6 === 3 ? 1 : 0, failure === "parse" ? 0 : 1, failure);
      rmeta.run(id, hash("prompt"), failure === "parse" ? `${id}.txt` : null);
      for (let k = 0; k < saved + 1 && memIds.length; k++)
        decision.run(`sd_seed_${i}_${k}`, iso(now - rng() * 30 * DAY), pick(runs), id, memIds[(i + k) % memIds.length]!, k === saved ? "unchanged" : pick(["created", "updated", "superseded"]),
          "distinct", pick(["distinct", "same", "silent", "not_asked"]), Math.floor(rng() * 3000), 3, null);
    }
    const ann = ins("insert into annotations(id, target_kind, target_id, label, ref_id, note, compare_group, status, resolution, created_at, resolved_at) values (?, ?, ?, ?, null, ?, null, ?, null, ?, null)");
    const annIds: string[] = [];
    for (let i = 0; i < Math.ceil(scale.requests / 100) && requestIds.length; i++) {
      const id = `an_seed_${i}`;
      ann.run(id, i % 5 === 4 ? "conversation" : "request", i % 5 === 4 ? convs[i % convs.length]!.id : requestIds[(i * 13) % requestIds.length]!, pick(["bad_answer", "slow", "missed_memory", "good_example"]),
        `note ${i}`, i % 3 === 0 ? "resolved" : "open", iso(now - rng() * 30 * DAY));
      annIds.push(id);
    }
    if (annIds.length) {
      db.prepare("insert into eval_runs(id, at, run_id, source, cases, passed) values ('ev_run_seed', ?, ?, 'cli', ?, ?)").run(iso(now - DAY), runs[1]!, Math.min(5, annIds.length), 1);
      const result = ins("insert into eval_results(eval_run_id, annotation_id, passed, detail_json) values ('ev_run_seed', ?, ?, ?)");
      annIds.slice(0, 5).forEach((a, k) => result.run(a, k === 0 ? 1 : k === 1 ? 0 : null, JSON.stringify({ memories: 3 })));
    }
    db.exec("commit");
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
}
