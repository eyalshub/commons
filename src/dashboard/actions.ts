import { randomBytes } from "node:crypto";
import { z } from "zod";
import { candidates, REVIEW_SYSTEM, reviewCandidates } from "../benchmark.ts";
import type { Format } from "../catalog.ts";
import { CompareError, runCompare } from "../compare.ts";
import { COMPARE_LABELS, dryRun, recordVerdict, requestOf, runEval, type EvalDeps } from "../eval.ts";
import { correctMemory, saveMemory, writeDecision, type SaveDeps } from "../memory/save.ts";
import { MemoryConflictError, UNASSIGNED, type MemoryRow } from "../memory/store.ts";
import { maintain, reflectNow } from "../memory/worker.ts";
import { ApiError, parse, PREVIEW, previewParts, type Route } from "./api.ts";
import type { DashboardDeps } from "./http.ts";
import { contextDeps, embedder, embedParts, judgeOf, logOf, ownCalls, spendRefusal, todayOf, tokens, type Part } from "./own.ts";
import * as q from "./queries.ts";
import { rebuildClientBody } from "./rebuild.ts";
import { allowSpend, DASHBOARD_PURPOSE, estimateUsd, spendLimit, spentToday } from "./spend.ts";

type Obj = Record<string, any>;

const JUDGED = 3; // save.ts asks the judge about at most 3 candidates per save
const JUDGE_CHARS = 4000;
const JUDGE_OUT = 1024;
const REFLECTION_OUT = 2048;
const REFLECTION_PROMPT_CHARS = 3000;
const TRANSCRIPT_CHARS = 12_000; // reflect.ts: one chunk (a turn over it is cut to head 4,000 + tail 8,000)
const MAX_CHUNKS = 4; // reflect.ts asks at most four chunks per pass
const DEFAULT_OUT = 4096;
export const ESTIMATE_BODY_MAX = 4096;


/**
 * A store (or reflection) refusal as the API's answer, with the store's own message: "… not found" is 404, a correction of a non-live row
 * and every other refusal 409. The store refuses with a plain Error; a TypeError (a bug) or a typed model error (it has a code) is not a refusal.
 */
function refusal(e: unknown): unknown {
  const refused = e instanceof MemoryConflictError || e instanceof RangeError || (e instanceof Error && e.constructor === Error && !("code" in e));
  return refused ? new ApiError(/ not found$/.test((e as Error).message) ? 404 : 409, (e as Error).message) : e;
}
async function refused<T>(f: () => T | Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw refusal(e);
  }
}

/** A model call that failed inside an action: 502 with its code. */
function upstream(e: unknown): unknown {
  const t = e as { code?: unknown; message?: string };
  return typeof t?.code === "string" && !(e instanceof ApiError) ? new ApiError(502, `${t.code}: ${t.message ?? ""}`.trim()) : e;
}

const memoryOut = ({ embedding, ...r }: MemoryRow) => ({ ...r, has_embedding: embedding !== null });
const target = z.union([z.object({ project: z.string().min(1).max(200), global: z.undefined() }), z.object({ global: z.literal(true), project: z.undefined() })], {
  errorMap: () => ({ message: "give project or global: true, exactly one" }),
});
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a YYYY-MM-DD date").refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, "not a real date");
const id = z.string().min(1).max(200);

/** Every POST of §9.3. Memory actions go through the CLI's store functions with source dashboard (correction: correctMemory); spending actions pass the cap first. */
export function writeRoutes(deps: DashboardDeps): Route[] {
  const post = (path: string, handle: Route["handle"]): Route => ({ method: "POST", path, handle });
  const { db, catalog, config } = deps;
  const charge = (parts: Part[]) => {
    const why = spendRefusal(deps, parts);
    if (why) throw new ApiError(409, why);
  };
  const saveDeps = (): SaveDeps => ({
    store: deps.memory, embedOf: embedder(deps, 5000), judge: judgeOf(deps), today: todayOf(deps), log: () => {}, source: "dashboard", onDecision: (d) => writeDecision(db, deps.runId, d),
  });
  const embedPart = (chars: number): Part[] => embedParts(deps, chars);
  const judgePart = (times: number): Part[] => {
    const model = config.memory.judge_model;
    const provider = config.models.find((m) => m.name === model)?.provider;
    return provider && config.providers[provider]?.key
      ? Array.from({ length: times }, () => ({ call: "judge" as const, model, input_tokens: tokens(JUDGE_CHARS), output_tokens: JUDGE_OUT, usd: estimateUsd(catalog, model, "anthropic", JUDGE_CHARS, JUDGE_OUT) }))
      : [];
  };
  const items = config.memory.max_memories_per_pass;
  /** One reflection call, both attempts, on `chars` of transcript. */
  const reflectionCall = (chars: number): Part => {
    const model = config.memory.reflection_model;
    const call = estimateUsd(catalog, model, "anthropic", chars + REFLECTION_PROMPT_CHARS, REFLECTION_OUT);
    return { call: "reflection", model, input_tokens: 2 * tokens(chars + REFLECTION_PROMPT_CHARS), output_tokens: 2 * REFLECTION_OUT, usd: call === null ? null : 2 * call };
  };
  /** The turns a pass (or a dry run over `fromTurn..toTurn`) would read, counted in `turns` only (no body column, §11.2). */
  const unreflectedTurns = (conversationId: string, fromTurn?: number, toTurn?: number): number =>
    (db.prepare("select count(*) as n from turns t join conversations c on c.id = t.conversation_id where t.conversation_id = ? and t.idx > coalesce(?, c.reflected_through) and t.idx <= coalesce(?, t.idx)")
      .get(conversationId, fromTurn === undefined ? null : fromTurn - 1, toTurn ?? null) as { n: number }).n;
  /** One reflection call per chunk the pass may ask: a chunk holds at least one turn, so `turns` bounds them, MAX_CHUNKS caps them; at least one. */
  const reflectionCalls = (turns: number): Part[] => Array.from({ length: Math.min(MAX_CHUNKS, Math.max(1, turns)) }, () => reflectionCall(TRANSCRIPT_CHARS));
  /** Saving every item a reflection may return. */
  const saves = (): Part[] => [...judgePart(items * JUDGED), ...Array.from({ length: items }, () => embedPart(1000)).flat()];
  /**
   * A recorded request's sizes, read in SQL so no body column reaches the main thread (§11.2): `bytes` the stored body's length from the
   * record header (octet_length; null without a stored body), `max_tokens` read from the body by SQLite, `blocks` every stored context block
   * of the conversation (an upper bound of what a rebuild re-inserts). Bytes ≥ characters, so the estimate stays an upper bound.
   */
  const requestRow = (requestId: string) => {
    const r = db.prepare(`select r.id, r.conversation_id, r.endpoint, r.served_model, octet_length(r.request_json) as bytes, json_extract(r.request_json, '$.max_tokens') as max_tokens,
        (select coalesce(sum(octet_length(b.block)), 0) from context_blocks b where b.conversation_id = r.conversation_id) as blocks from requests r where r.id = ?`).get(requestId) as Obj | undefined;
    if (!r) throw new ApiError(404, `request ${requestId} not found`);
    return r as { id: string; conversation_id: string; endpoint: string; served_model: string; bytes: number | null; max_tokens: unknown; blocks: number };
  };
  /** A completion on a recorded body, per model: `bytes` of input and the body's max_tokens (else 4,096). */
  const bodyParts = (models: string[], format: Format, bytes: number, maxTokens: unknown): Part[] =>
    models.map((model) => {
      const out = typeof maxTokens === "number" ? maxTokens : DEFAULT_OUT;
      return { call: "completion" as const, model, input_tokens: tokens(bytes), output_tokens: out, usd: estimateUsd(catalog, model, format, bytes, out) };
    });
  const formatOf = (r: { endpoint: string }): Format => (r.endpoint === "chat_completions" ? "openai" : "anthropic");
  const worker = () => {
    if (!deps.worker) throw new ApiError(409, "memory is disabled in commons.yaml: reflection and eval need it");
    return deps.worker;
  };
  const evalDeps = (): EvalDeps => ({
    db, runId: deps.runId, context: contextDeps(deps), reflect: worker().reflect,
    compare: { catalog, store: deps.store, log: logOf(deps), purposePrefix: DASHBOARD_PURPOSE },
  });
  /** What an eval of these flags may spend, case by case as runEval runs them. */
  const evalParts = (annotations: Obj[]): Part[] =>
    annotations.flatMap((a): Part[] => {
      if (a.label === "missed_memory" || a.label === "wrong_memory_injected") return embedPart(2000);
      if (a.label === "memory_wrong" || a.label === "memory_should_not_exist") {
        // a dry run over the memory's reflection run (eval.ts reflection()), one judge call per item
        const memoryId = (a.target_kind === "memory" ? a.target_id : a.ref_id) as string | null;
        const run = memoryId ? (db.prepare("select r.to_turn - r.from_turn + 1 as turns from save_decisions d join reflection_runs r on r.id = d.reflection_run_id where d.memory_id = ? order by d.at limit 1").get(memoryId) as { turns: number } | undefined) : undefined;
        return [...reflectionCalls(run?.turns ?? 1), ...judgePart(items)];
      }
      const requestId = a.label === "memory_baseline" || COMPARE_LABELS.includes(a.label) ? requestOf(db, a as { target_kind: string; target_id: string }) : null;
      if (!requestId || !db.prepare("select 1 from requests where id = ?").get(requestId)) return [];
      const r = requestRow(requestId);
      const client = r.bytes ?? 0;
      const forwarded = client + r.blocks; // with its memory blocks
      if (a.label === "memory_baseline") return [...bodyParts([r.served_model], formatOf(r), forwarded, r.max_tokens), ...bodyParts([r.served_model], formatOf(r), client, r.max_tokens)];
      const group = a.compare_group ? (db.prepare("select requested_model from requests where compare_group = ?").all(a.compare_group) as Obj[]).map((x) => x.requested_model as string) : [];
      return bodyParts(group.length ? group : [r.served_model], formatOf(r), forwarded, r.max_tokens);
    });

  /** Each spending action's input, validated as its POST validates it, and the calls it may make: the POST charges exactly these, `GET estimate` shows them. */
  const estimate = {
    add: (body: unknown) => {
      const p = parse(z.intersection(z.object({ kind: z.enum(["fact", "preference", "procedure", "contact"]), title: z.string().min(1).max(200), content: z.string().min(1).max(1000), valid_from: date.optional() }), target), body);
      if (p.project === UNASSIGNED) throw new ApiError(400, `project: ${UNASSIGNED} is reserved for memories with no project yet`);
      return { p, parts: [...judgePart(JUDGED), ...embedPart(p.title.length + p.content.length)] };
    },
    correct: (body: unknown) => {
      const p = parse(z.object({ content: z.string().min(1).max(1000), title: z.string().min(1).max(200).optional(), valid_from: date.optional() }), body);
      return { p, parts: embedPart((p.title?.length ?? 200) + p.content.length) };
    },
    preview: (body: unknown) => {
      const p = parse(PREVIEW, body);
      return { p, parts: previewParts(deps, p.q) };
    },
    // run and dry_run are priced at a full chunk per call, not by building the transcript: that reads response_json (§11.2)
    run: (body: unknown) => {
      const { conversation_id } = parse(z.object({ conversation_id: id }), body);
      const w = worker();
      if (!db.prepare("select 1 from conversations where id = ?").get(conversation_id)) throw new ApiError(404, `conversation ${conversation_id} not found`);
      return { p: { conversation_id }, w, parts: [...reflectionCalls(unreflectedTurns(conversation_id)), ...saves()] };
    },
    dry_run: (body: unknown) => {
      const p = parse(z.object({ conversation_id: id, from_turn: z.number().int().positive().optional(), to_turn: z.number().int().positive().optional() }), body);
      const w = worker();
      if (!db.prepare("select 1 from conversations where id = ?").get(p.conversation_id)) throw new ApiError(404, `conversation ${p.conversation_id} not found`);
      return { p, w, parts: reflectionCalls(unreflectedTurns(p.conversation_id, p.from_turn, p.to_turn)) }; // a dry run saves nothing: no judge, no embedding
    },
    compare: (body: unknown) => {
      const p = parse(z.object({ request_id: id, models: z.array(z.string().min(1).max(200)).min(1).max(8), body: z.enum(["client", "forwarded"]).default("client"), annotation_id: id.optional() }), body);
      const r = requestRow(p.request_id);
      if (p.annotation_id && !db.prepare("select 1 from annotations where id = ?").get(p.annotation_id)) throw new ApiError(404, `annotation ${p.annotation_id} not found`);
      // what rebuildClientBody refuses first, told without reading the body (the POST rebuilds it)
      if (p.body === "forwarded" && r.bytes === null) throw new ApiError(409, `request ${p.request_id} has no stored body (trajectory.store_bodies is not full)`);
      if (p.body === "forwarded" && r.endpoint === "embeddings") throw new ApiError(409, `request ${p.request_id} is an embedding: Commons built it, nothing was forwarded`);
      const format = formatOf(r);
      const models = [...new Set(p.models)];
      // M5's format rule first, so a mismatch is reported as such even when the cap would refuse too (runCompare checks it again)
      const mismatched = models.filter((m) => {
        try {
          return format === "openai" && catalog.resolve(m, format).provider.kind === "anthropic";
        } catch {
          return false; // an unresolvable name is runCompare's refusal
        }
      });
      if (mismatched.length) throw new ApiError(409, `commons.format_mismatch: ${mismatched.join(", ")}: served by an anthropic provider; OpenAI bodies are not translated`);
      // the size of the body that will be sent (none stored: runCompare refuses before any call)
      return { p, models, parts: bodyParts(models, format, (r.bytes ?? 0) + (p.body === "forwarded" ? r.blocks : 0), r.max_tokens) };
    },
    // M10.6 §6.2: the top candidates of the range, each priced at the longest input the review can send (no body is read to estimate)
    benchmark_review: (body: unknown) => {
      const p = parse(z.object({ model: z.string().min(1).optional(), range: z.enum(["1d", "7d", "30d"]).default("30d"), tz: z.string().default("UTC"), top: z.number().int().min(1).max(20).default(10) }), body);
      const model = p.model ?? config.measure.review_model;
      if (!model) throw new ApiError(400, "model: give one, or set measure.review_model in commons.yaml (no default that spends)");
      if (!config.models.some((m) => m.name === model)) throw new ApiError(400, `model: ${model} is not a catalog model`);
      const w = q.rangeWindow(p.range, p.tz);
      const ids = candidates(db, { from: w.from, to: w.to, tz: p.tz }, p.top, config.measure).map((c) => c.conversation_id);
      const chars = REVIEW_SYSTEM.length + config.measure.review_max_chars;
      return { p: { ...p, model }, ids, parts: ids.map(() => ({ call: "completion" as const, model, input_tokens: tokens(chars), output_tokens: 200, usd: estimateUsd(catalog, model, "anthropic", chars, 200) })) };
    },
    eval: (body: unknown) => {
      const p = parse(z.union([z.object({ annotation_ids: z.array(id).min(1).max(200), status: z.undefined() }), z.object({ status: z.enum(["open", "resolved", "wont_fix"]), annotation_ids: z.undefined() })], {
        errorMap: () => ({ message: "give annotation_ids or status, exactly one" }),
      }), body);
      const annotations = p.annotation_ids
        ? p.annotation_ids.map((a) => (db.prepare("select * from annotations where id = ?").get(a) as Obj | undefined) ?? (() => { throw new ApiError(404, `annotation ${a} not found`); })())
        : (db.prepare("select * from annotations where status = ? and label != 'benchmark'").all(p.status!) as Obj[]);
      return { p, parts: evalParts(annotations) };
    },
  };

  return [
    // D5, §10.7: what an action would call and cost, priced as its POST prices it, with today's spend, the cap and the POST's refusal (or null)
    { method: "GET", path: "/estimate", handle: (_, query) => {
      const action = query.get("action") ?? "";
      if (!Object.hasOwn(estimate, action)) throw new ApiError(400, `action: one of ${Object.keys(estimate).join(", ")}`);
      const text = query.get("body") ?? "{}";
      // its own cap, under Node's 16 KiB header limit for what the forms send (past that limit Node answers a bare 431)
      if (text.length > ESTIMATE_BODY_MAX) throw new ApiError(400, `body: at most ${ESTIMATE_BODY_MAX} characters (keep the form small)`);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new ApiError(400, "body: not JSON (the action's POST body, or memories/preview's {q, project})");
      }
      const { parts } = estimate[action as keyof typeof estimate](body);
      const total = parts.some((x) => x.usd === null) ? null : parts.reduce((t, x) => t + x.usd!, 0);
      return { action, parts, total_usd: total, spent_today: spentToday(db, config.timezone), cap: config.dashboard.daily_spend_cap_usd, refusal: spendRefusal(deps, parts) };
    } },
    post("/memories", async (_, __, body) => {
      const { p, parts } = estimate.add(body);
      charge(parts);
      return saveMemory(saveDeps(), { kind: p.kind, title: p.title, content: p.content, project: p.project ?? null, ...(p.valid_from ? { valid_from: p.valid_from } : {}) });
    }),
    post("/memories/:id/correct", async ({ id: memoryId }, __, body) => {
      const { p, parts } = estimate.correct(body);
      charge(parts);
      const out = await refused(() => correctMemory(saveDeps(), memoryId!, p));
      return "live" in out ? { live: memoryOut(out.live), superseded: memoryOut(out.superseded) } : { scheduled: memoryOut(out.scheduled) };
    }),
    post("/memories/:id/move", ({ id: memoryId }, __, body) => {
      const p = parse(target, body);
      if (p.project === UNASSIGNED) throw new ApiError(400, `project: ${UNASSIGNED} is reserved for memories with no project yet`);
      return refused(() => memoryOut(deps.memory.move(memoryId!, p.project ?? null, "dashboard")));
    }),
    post("/memories/:id/delete", ({ id: memoryId }) =>
      refused(() => {
        if (!deps.memory.get(memoryId!)) throw new Error(`memory ${memoryId} not found`);
        return { deleted: deps.memory.remove(memoryId!, "dashboard", "dashboard") };
      })),
    // as the CLI dispatches: a row still here is a superseded value to swap back; a missing one is a delete to undo
    post("/memories/:id/restore", ({ id: memoryId }) =>
      refused(() => (deps.memory.get(memoryId!) ? { restored: memoryOut(deps.memory.restore(memoryId!, "dashboard")) } : { undeleted: deps.memory.undelete(memoryId!, "dashboard").map(memoryOut) }))),

    // M10.5 §2.3: the user's approval to spend more today, past spend.hard_usd; at most $100 per click
    post("/spend/allow", (_, __, body) => {
      const p = parse(z.object({ usd: z.number().positive().max(100) }), body);
      allowSpend(config, p.usd, deps.event);
      return spendLimit(db, config);
    }),

    post("/annotations", (_, __, body) => {
      const p = parse(
        z.object({
          target_kind: z.enum(["request", "turn", "conversation", "memory", "reflection_run"]), target_id: id,
          label: z.enum(["bad_answer", "wrong_memory_injected", "missed_memory", "memory_wrong", "memory_should_not_exist", "slow", "too_expensive", "wrong_model", "good_example", "memory_baseline", "benchmark", "other"]),
          ref_id: id.optional(), note: z.string().max(2000).optional(),
        }),
        body,
      );
      const exists: Record<string, string> = {
        request: "select 1 from requests where id = ?", turn: "select 1 from turns where id = ?", conversation: "select 1 from conversations where id = ?",
        memory: "select 1 from memories where id = ? union all select 1 from memory_audit where memory_id = ?1", reflection_run: "select 1 from reflection_runs where id = ?",
      };
      if (!db.prepare(exists[p.target_kind]!).get(p.target_id)) throw new ApiError(404, `${p.target_kind} ${p.target_id} not found`);
      if (p.label === "benchmark") {
        // M10.6 §6.1: a case is marked once; adding it again returns the open mark, and a removed one (wont_fix) can be marked anew
        const marked = db.prepare("select * from annotations where target_kind = ? and target_id = ? and label = 'benchmark' and status = 'open'").get(p.target_kind, p.target_id);
        if (marked) return marked;
      }
      const annotationId = `an_${randomBytes(8).toString("hex")}`;
      db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, note, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(
        annotationId, p.target_kind, p.target_id, p.label, p.ref_id ?? null, p.note ?? null, new Date().toISOString(),
      );
      return db.prepare("select * from annotations where id = ?").get(annotationId);
    }),
    post("/annotations/:id/resolve", ({ id: annotationId }, __, body) => {
      const p = parse(z.object({ status: z.enum(["open", "resolved", "wont_fix"]), resolution: z.string().max(2000).optional() }), body);
      const done = db.prepare("update annotations set status = ?, resolution = ?, resolved_at = ? where id = ?").run(p.status, p.resolution ?? null, p.status === "open" ? null : new Date().toISOString(), annotationId!);
      if (!done.changes) throw new ApiError(404, `annotation ${annotationId} not found`);
      return db.prepare("select * from annotations where id = ?").get(annotationId!);
    }),

    // exactly `commons reflect --now`: reflectNow (un-parks, refuses a claimed conversation), then maintenance
    post("/reflection/run", async (_, __, body) => {
      const { p: { conversation_id }, w, parts } = estimate.run(body);
      charge(parts);
      const run = await refused(() => reflectNow(w, conversation_id).catch((e) => Promise.reject(upstream(e))));
      const maintenance = await maintain(db, w.save, w.reflect.today(), w.log, w.event);
      w.event?.({ kind: "maintenance", code: "maintenance.done", json: maintenance });
      return { run, maintenance };
    }),
    post("/reflection/dry-run", async (_, __, body) => {
      const { p, w, parts } = estimate.dry_run(body);
      charge(parts);
      const out = await refused(() => dryRun(w.reflect, p.conversation_id, { ...(p.from_turn ? { fromTurn: p.from_turn } : {}), ...(p.to_turn ? { toTurn: p.to_turn } : {}) }).catch((e) => Promise.reject(upstream(e))));
      return { ...out, invalid: out.invalid.map((i) => ({ item: i.item, reason: i.reason })) };
    }),

    post("/compare", async (_, __, body) => {
      const { p, models, parts } = estimate.compare(body);
      charge(parts);
      let forwarded: Obj | undefined;
      if (p.body === "forwarded") {
        const client = rebuildClientBody(db, p.request_id);
        if (!client.ok) throw new ApiError(409, client.reason);
        forwarded = client.body;
      }
      let out;
      try {
        out = await runCompare({ catalog, store: deps.store, log: logOf(deps), purposePrefix: DASHBOARD_PURPOSE }, { models, source: { requestId: p.request_id, ...(forwarded ? { body: forwarded } : {}) } });
      } catch (e) {
        if (!(e instanceof CompareError)) throw e;
        // M5's format rule, shown on the page with its reason; nothing was called and no row written
        throw new ApiError(/not translated/.test(e.message) ? 409 : 400, /not translated/.test(e.message) ? `commons.format_mismatch: ${e.message}` : e.message);
      }
      if (p.annotation_id) db.prepare("update annotations set compare_group = ? where id = ?").run(out.group, p.annotation_id);
      return out;
    }),

    post("/benchmark/review", async (_, __, body) => {
      const { p, ids, parts } = estimate.benchmark_review(body);
      charge(parts);
      const r = await reviewCandidates({ own: ownCalls(deps), db, cfg: config.measure, event: deps.event, mask: (t) => deps.store.mask(t) }, ids, p.model);
      return { model: p.model, candidates: ids.length, ...r };
    }),
    post("/eval", async (_, __, body) => {
      const { p, parts } = estimate.eval(body);
      const ed = evalDeps();
      charge(parts);
      return runEval(ed, p.annotation_ids ? { annotationIds: p.annotation_ids } : { status: p.status! }, "dashboard");
    }),
    post("/eval/results/:eval_run_id/:annotation_id", ({ eval_run_id, annotation_id }, __, body) => {
      const p = parse(z.object({ passed: z.union([z.literal(0), z.literal(1), z.null()]).optional(), verdict: z.enum(["a", "b", "same"]).optional(), note: z.string().max(2000).optional() }), body);
      try {
        return recordVerdict(db, eval_run_id!, annotation_id!, p);
      } catch (e) {
        if (e instanceof RangeError) throw new ApiError(400, e.message);
        throw refusal(e);
      }
    }),
  ];
}
