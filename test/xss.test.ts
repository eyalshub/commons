import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { bodyView, jsonView } from "../ui/lib/json-view.js";
import { table } from "../ui/lib/view.js";
import { textOf, texts, walk } from "./helpers/vnodes.ts";

const PAYLOADS = ["<script>alert(1)</script>", '<img src=x onerror="alert(2)">', "javascript:alert(3)", "</textarea><b>x</b>"];
const all = PAYLOADS.join(" ");

/** The rendered tree holds the payloads only as text: no raw HTML, no markup built from them, no link or handler carrying them. */
function expectTextOnly(tree: unknown, payloads = PAYLOADS) {
  const nodes = walk(tree);
  expect(nodes.length).toBeGreaterThan(0);
  for (const n of nodes) {
    expect(n.props.dangerouslySetInnerHTML, "dangerouslySetInnerHTML").toBeUndefined();
    expect(["script", "img", "textarea", "iframe", "object", "embed", "style"]).not.toContain(n.type);
    for (const [k, v] of Object.entries(n.props)) {
      if (k.startsWith("on")) expect(typeof v, `${String(n.type)}.${k}`).toBe("function");
      if ((k === "href" || k === "src" || k === "action") && typeof v === "string") expect(v, `${String(n.type)}.${k}`).toMatch(/^(#\/|\/_commons\/)/);
    }
  }
  const text = textOf(tree);
  for (const p of payloads) expect(text).toContain(p);
  // each payload reaches the DOM inside a text child, never split into elements
  for (const p of payloads) expect(texts(tree).some((t) => t.text.includes(p)), p).toBe(true);
}

describe("XSS (Review Focus 4)", () => {
  test("XSS: bodies, memory content, tool names, event messages and errors with <script>, <img onerror>, javascript: and </textarea> render only as text through json-view and the table cells (Review Focus 4)", () => {
    // a request body as stored (masked JSON text), and as a non-JSON text
    const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: all }], [PAYLOADS[0]!]: PAYLOADS[1] });
    expectTextOnly(bodyView({ text: body, truncated: false, length: body.length }, { fullHref: "/_commons/api/v1/requests/r1?full=1" }));
    expectTextOnly(bodyView({ text: `not json ${all}`, truncated: true, length: 9_999_999 }, { fullHref: "/_commons/api/v1/requests/r1?full=1" }));
    expectTextOnly(jsonView({ tools: [{ name: PAYLOADS[0], description: PAYLOADS[3] }], keys: { [PAYLOADS[2]!]: [PAYLOADS[1], 1, null, true] } }));

    // table cells, ids that look like links
    expectTextOnly(table({ columns: [PAYLOADS[0]!], rows: [{ key: "1", href: `#/conversations/${encodeURIComponent(PAYLOADS[2]!)}`, cells: [all, { text: PAYLOADS[1]! }] }] }));
  });

  test("no ui source writes HTML or evaluates strings", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? (n === "vendor" ? [] : files(p)) : [p];
      });
    const banned = [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /dangerouslySetInnerHTML/, /document\.write/, /\beval\(/, /new Function/, /style=/, /<script>[^<]/];
    const sources = files("ui").filter((f) => /\.(js|html)$/.test(f));
    expect(sources.length).toBeGreaterThan(5);
    for (const f of sources) {
      const src = readFileSync(f, "utf8");
      for (const b of banned) expect(b.test(src), `${f} matches ${b}`).toBe(false);
    }
  });
});
