import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { backupDb } from "../src/backup.ts";
import { openDb } from "../src/db.ts";

const live = () => {
  const dir = mkdtempSync(join(tmpdir(), "commons-live-"));
  const db = openDb(join(dir, "commons.db"));
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_a', 'k', 'other', '2026-11-15', '2026-11-15')").run();
  return db;
};

test("backupDb: an online copy that opens with the rows; the same day twice writes once", async () => {
  const db = live();
  const dir = join(mkdtempSync(join(tmpdir(), "commons-bk-")), "db"); // created on demand
  const path = await backupDb(db, dir, 7, "2026-11-15");
  expect(path).toBe(join(dir, "commons-2026-11-15.db"));
  const copy = new DatabaseSync(path!, { readOnly: true });
  expect(copy.prepare("select id from conversations").all()).toEqual([{ id: "cv_a" }]);
  copy.close();
  expect(await backupDb(db, dir, 7, "2026-11-15")).toBeNull();
  expect(readdirSync(dir).filter((f) => f.endsWith(".db"))).toEqual(["commons-2026-11-15.db"]); // opening the copy made its -wal/-shm
});

test("backupDb: keeps the newest `keep` daily files and leaves other files alone", async () => {
  const db = live();
  const dir = mkdtempSync(join(tmpdir(), "commons-bk-"));
  writeFileSync(join(dir, "commons-2026-11-15-before-m10.5.db"), "manual copy");
  writeFileSync(join(dir, "notes.txt"), "x");
  writeFileSync(join(dir, "commons-2026-11-15.db.part"), "a copy cut short by a crash");
  for (const day of ["2026-11-13", "2026-11-14", "2026-11-15"]) await backupDb(db, dir, 2, day);
  expect(readdirSync(dir).sort()).toEqual(["commons-2026-11-14.db", "commons-2026-11-15-before-m10.5.db", "commons-2026-11-15.db", "notes.txt"]);
});
