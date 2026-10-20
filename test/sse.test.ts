import { test, expect } from "vitest";
import { sseEvents } from "../src/sse.ts";

const stream = (chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(Buffer.from(s));
      c.close();
    },
  });

const collect = async (s: ReadableStream<Uint8Array>) => {
  const out: string[] = [];
  for await (const ev of sseEvents(s)) out.push(ev.data);
  return out;
};

test("a single 2 MB CRLF chunk of 36-byte events parses in under 500 ms", async () => {
  const event = 'data: {"k":"aaaaaaaaaaaaaaaaaa"}\r\n\r\n'; // 36 bytes
  expect(Buffer.byteLength(event)).toBe(36);
  const n = Math.floor((2 * 1024 * 1024) / 36);
  const t0 = performance.now();
  const events = await collect(stream([event.repeat(n)]));
  expect(performance.now() - t0).toBeLessThan(500);
  expect(events).toHaveLength(n);
});

test("delimiters split across chunks: LF and CRLF, in every position", async () => {
  const text = "event: a\ndata: 1\n\ndata: 2\r\ndata: 3\r\n\r\ndata: 4\n\n";
  for (let cut = 1; cut < text.length; cut++) {
    expect(await collect(stream([text.slice(0, cut), text.slice(cut)]))).toEqual(["1", "2\n3", "4"]);
  }
});
