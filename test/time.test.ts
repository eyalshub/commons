import { test, expect } from "vitest";
import { openDb } from "../src/db.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { dateHeader, todayIn } from "../src/time.ts";

test("todayIn Asia/Jerusalem at 22:30 UTC is the next day; store insert defaults valid_from to that day", () => {
  const at = new Date("2026-10-21T22:30:00Z");
  expect(todayIn("UTC", at)).toBe("2026-10-21");
  expect(todayIn("Asia/Jerusalem", at)).toBe("2026-10-22");
  expect(todayIn("America/Los_Angeles", new Date("2026-10-22T03:00:00Z"))).toBe("2026-10-21");
  expect(todayIn("Asia/Jerusalem")).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const clock = () => at.toISOString();
  const store = new MemoryStore(openDb(":memory:"), (t) => t, clock, () => todayIn("Asia/Jerusalem", at));
  const row = store.insert({ kind: "fact", title: "t", content: "c", project: null }, null);
  expect(row.valid_from).toBe("2026-10-22");
  expect(row.created_at).toBe("2026-10-21T22:30:00.000Z"); // timestamps stay UTC
  expect(store.supersede(row.id, { kind: "fact", title: "t", content: "c2", project: null }, null, "conflict").live.valid_from).toBe("2026-10-22");
  // without the 4th parameter: the UTC date, as before
  expect(new MemoryStore(openDb(":memory:"), (t) => t, clock).insert({ kind: "fact", title: "t", content: "c", project: null }, null).valid_from).toBe("2026-10-21");
});

// --- M7 Task 6: the chat-mode date header ---------------------------------------------------------

test("dateHeader: 2026-10-24T23:30:00Z in Asia/Jerusalem → { today '2026-10-25', weekday 'Sunday', timezone 'Asia/Jerusalem' }; in UTC → Saturday the 24th", () => {
  const at = new Date("2026-10-24T23:30:00Z");
  expect(dateHeader("Asia/Jerusalem", at)).toEqual({ today: "2026-10-25", weekday: "Sunday", timezone: "Asia/Jerusalem" });
  expect(dateHeader("UTC", at)).toEqual({ today: "2026-10-24", weekday: "Saturday", timezone: "UTC" });
  expect(dateHeader("America/Los_Angeles", new Date("2026-10-26T03:00:00Z"))).toEqual({ today: "2026-10-25", weekday: "Sunday", timezone: "America/Los_Angeles" });
  expect(dateHeader("UTC")).toMatchObject({ today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), weekday: expect.stringMatching(/day$/), timezone: "UTC" });
});
