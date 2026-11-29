import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Family } from "../../src/config.ts";

/** A fake Jev on 127.0.0.1, port 0: records each parsed body and answers with `answer(body)` (default status 200), after `delayMs` if given. */
export async function startJev(answer: (body: any) => { status?: number; json?: unknown; delayMs?: number }): Promise<{ url: string; calls: any[]; close(): Promise<void> }> {
  const calls: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      calls.push(body);
      const a = answer(body);
      const send = () => {
        if (res.destroyed) return; // the caller gave up (timeout)
        res.writeHead(a.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(a.json ?? {}));
      };
      if (a.delayMs) setTimeout(send, a.delayMs);
      else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/systemone`,
    calls,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** The documented response shape (`new_task` always answered; parseJev ignores it on a first message). Defaults: chat, [0.9, 0.1, 0, 0, 0], 0.9, opener 0.02, newTask 0.1. */
export function jevReply(o: { family?: Family; p?: number[]; confidence?: number; opener?: number; newTask?: number } = {}): unknown {
  const family = o.family ?? "chat";
  const p = o.p ?? [0.9, 0.1, 0, 0, 0];
  const answers: Record<string, unknown> = {
    family: { type: "choice", choice: family, confidence: 0.9, probabilities: { chat: 0.05, code: 0.05, deep: 0.05, [family]: 0.9 } },
    complexity: { type: "score", score: p.reduce((s, x, i) => s + x * i, 0), confidence: o.confidence ?? 0.9, probabilities: Object.fromEntries(p.map((x, i) => [String(i), x])) },
    opener: { type: "noul", noul: o.opener ?? 0.02 },
    cheap_fails: { type: "noul", noul: 0.1 },
    new_task: { type: "noul", noul: o.newTask ?? 0.1 },
  };
  return { model: "jev-1.14.0", answers, usage: { input_tokens: 1000, output_tokens: 0 } };
}
