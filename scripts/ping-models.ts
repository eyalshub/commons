// Live check: one tiny chat call to every model the running gateway lists (or the names given as args).
// Paid (a few tokens per model); not part of `npm test`. Usage: node --env-file=.env scripts/ping-models.ts [model ...]
const base = process.env.COMMONS_URL ?? "http://127.0.0.1:4000";
// the eval client's project (model-trial) is in memory.skip_projects, so pings never become memories
const auth: Record<string, string> = process.env.COMMONS_EVAL_TOKEN ? { authorization: `Bearer ${process.env.COMMONS_EVAL_TOKEN}` } : {};

const listed: string[] = (await (await fetch(`${base}/v1/models`)).json()).data.map((m: { id: string }) => m.id);
const models = process.argv.length > 2 ? process.argv.slice(2) : listed;

const results = await Promise.all(models.map(async (model) => {
  const t = Date.now();
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      // no max_tokens: OpenAI's gpt-6 models reject it (they want max_completion_tokens)
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with: ok" }] }),
      signal: AbortSignal.timeout(90_000),
    });
    let body = await res.text();
    if (res.status === 400 && body.includes("format_unsupported")) {
      // anthropic-provider models are served only in Anthropic format: ask again on /v1/messages
      const r2 = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...auth },
        body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Reply with: ok" }] }),
        signal: AbortSignal.timeout(90_000),
      });
      body = await r2.text();
      return { model, ok: r2.ok, status: r2.status, ms: Date.now() - t, note: r2.ok ? "(anthropic format)" : body.slice(0, 160) };
    }
    return { model, ok: res.ok, status: res.status, ms: Date.now() - t, note: res.ok ? "" : body.slice(0, 160) };
  } catch (e) {
    return { model, ok: false, status: 0, ms: Date.now() - t, note: String((e as Error).message) };
  }
}));

for (const r of results) console.log(`${r.ok ? "OK  " : "FAIL"} ${String(r.status).padEnd(3)} ${String(r.ms).padStart(6)}ms  ${r.model}  ${r.note}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} ok`);
process.exitCode = failed ? 1 : 0;
