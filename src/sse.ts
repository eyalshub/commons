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
    for (;;) {
      // LF or CRLF blank line, whichever comes first
      const lf = buf.indexOf("\n\n"), crlf = buf.indexOf("\r\n\r\n");
      const at = lf === -1 ? crlf : crlf === -1 ? lf : Math.min(lf, crlf);
      if (at === -1) break;
      const end = at + (at === crlf ? 4 : 2);
      const ev = parse(buf.subarray(0, end));
      buf = buf.subarray(end);
      if (ev) yield ev;
    }
  }
  const tail = buf.length ? parse(buf) : null; // shortcut: a final event without its blank line is still yielded
  if (tail) yield tail;
}
