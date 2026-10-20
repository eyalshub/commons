/**
 * Splits a server-sent-event byte stream into events. Each event is the block up to
 * a blank line; `raw` is that block's exact bytes. Blocks with no `data:` line
 * (comments, keep-alives) are skipped. Several `data:` lines are joined with "\n".
 */
export async function* sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string; raw: Uint8Array }> {
  let buf = Buffer.alloc(0);
  let pos = 0; // scan position in buf; bytes before it hold no delimiter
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
    // one pass over the new bytes: every "\n" is tested as the middle of "\n\n" or "\r\n\r\n"
    for (let i = buf.indexOf(0x0a, pos); i !== -1; i = buf.indexOf(0x0a, i)) {
      const end = buf[i + 1] === 0x0a ? i + 2 : buf[i - 1] === 0x0d && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a ? i + 3 : -1;
      if (end === -1) { i++; continue; }
      const ev = parse(buf.subarray(0, end));
      buf = buf.subarray(end);
      i = 0;
      if (ev) yield ev;
    }
    pos = Math.max(0, buf.length - 2); // a "\n" this close to the end may still complete a delimiter with the next chunk
  }
  const tail = buf.length ? parse(buf) : null; // shortcut: a final event without its blank line is still yielded
  if (tail) yield tail;
}
