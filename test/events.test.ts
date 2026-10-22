import { test, expect } from "vitest";
import { openDb } from "../src/db.ts";
import { EVENT_CAP_PER_HOUR, eventSink } from "../src/events.ts";
import { redactSecrets } from "../src/redact.ts";
import { LEGACY_RUN } from "../src/runs.ts";

type Obj = Record<string, any>;

function setup(now = () => new Date("2026-10-22T10:15:00.000Z")) {
  const db = openDb(":memory:");
  const lines: string[] = [];
  const sink = eventSink(db, LEGACY_RUN, (t) => redactSecrets(t), { stderr: (l) => lines.push(l), now });
  const events = () => db.prepare("select * from events order by rowid").all() as Obj[];
  return { db, sink, lines, events };
}

test("log writes the stderr line exactly as before and an events row kind error with code, owner, retry, masked message", () => {
  const { sink, lines, events } = setup();
  const e = { code: "upstream.unreachable", owner: "provider" as const, retry: "backoff" as const, status: 502, message: "fetch failed: API_TOKEN=abcdef1234567890uvwxyz" };
  sink.log(e, { conversationId: "cv_a", requestId: "rq_a" });
  expect(lines).toEqual([JSON.stringify(e)]);
  const [row] = events();
  expect(row).toMatchObject({ run_id: LEGACY_RUN, kind: "error", code: "upstream.unreachable", owner: "provider", retry: "backoff", conversation_id: "cv_a", request_id: "rq_a", ref_id: null });
  expect(row!.id).toMatch(/^ev_[0-9a-f]{16}$/);
  expect(row!.at).toBe("2026-10-22T10:15:00.000Z");
  expect(row!.message).toBe(redactSecrets(e.message));
  expect(row!.message).not.toContain("abcdef1234567890uvwxyz");
  expect(JSON.parse(row!.json)).toEqual({ status: 502 });
});

test("cap: 101 events of one code in one hour → 100 rows + one events.capped row with dropped 1; the 102nd updates it to 2; next hour counts again", () => {
  let clock = new Date("2026-10-22T10:15:00.000Z");
  const { sink, events } = setup(() => clock);
  expect(EVENT_CAP_PER_HOUR).toBe(100);
  for (let i = 0; i < 101; i++) sink.event({ kind: "refusal", code: "invalid_json", owner: "client" });
  sink.event({ kind: "refusal", code: "invalid_request", owner: "client" }); // another code has its own count
  const count = (code: string) => events().filter((r) => r.code === code).length;
  expect(count("invalid_json")).toBe(100);
  expect(count("invalid_request")).toBe(1);
  const capped = () => events().filter((r) => r.code === "events.capped");
  expect(capped()).toHaveLength(1);
  expect(capped()[0]).toMatchObject({ kind: "refusal" });
  expect(JSON.parse(capped()[0]!.json)).toEqual({ code: "invalid_json", dropped: 1 });
  sink.event({ kind: "refusal", code: "invalid_json", owner: "client" });
  expect(count("invalid_json")).toBe(100);
  expect(capped()).toHaveLength(1);
  expect(JSON.parse(capped()[0]!.json)).toEqual({ code: "invalid_json", dropped: 2 });
  clock = new Date("2026-10-22T11:00:00.000Z");
  sink.event({ kind: "refusal", code: "invalid_json", owner: "client" });
  expect(count("invalid_json")).toBe(101);
  expect(capped()).toHaveLength(1);
});

test("a failing insert (closed db) does not throw; stderr gets the line", () => {
  const { db, sink, lines } = setup();
  db.close();
  expect(() => sink.event({ kind: "maintenance", code: "maintenance.done" })).not.toThrow();
  const e = { code: "context.failed", owner: "commons" as const, retry: "never" as const };
  expect(() => sink.log(e)).not.toThrow();
  expect(lines[0]).toMatch(/"code":"events.write_failed"/);
  expect(lines[1]).toBe(JSON.stringify(e));
  expect(lines[2]).toMatch(/"code":"events.write_failed"/);
});
