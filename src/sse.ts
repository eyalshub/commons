/**
 * Splits a server-sent-event byte stream into events. Each event is the block up to
 * a blank line; `raw` is that block's exact bytes. Blocks with no `data:` line
 * (comments, keep-alives) are skipped. Several `data:` lines are joined with "\n".
 */
export async function* sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string; raw: Uint8Array }> {
  let buf = Buffer.alloc(0);
  const parse = (raw: Buffer) => {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of raw.toString().split("\n")) {
      const l = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (l.startsWith("event:")) event = l.slice(6).trim();
      else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""));
    }
    return data.length ? { event, data: data.join("\n"), raw: new Uint8Array(raw) } : null;
  };
  for await (const chunk of stream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    let at: number;
    while ((at = buf.indexOf("\n\n")) !== -1) {
      const ev = parse(buf.subarray(0, at + 2));
      buf = buf.subarray(at + 2);
      if (ev) yield ev;
    }
  }
  const tail = buf.length ? parse(buf) : null; // shortcut: a final event without its blank line is still yielded
  if (tail) yield tail;
}
