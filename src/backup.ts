import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";

const DAILY = /^commons-\d{4}-\d{2}-\d{2}\.db$/;

/**
 * M10.5 §4.2: today's copy of the live database as `commons-<day>.db` in `dir` (SQLite's online backup, safe while serve writes),
 * then only the newest `keep` daily copies stay; other files in `dir` are never touched. Null when today's copy already exists.
 */
export async function backupDb(db: DatabaseSync, dir: string, keep: number, day: string): Promise<string | null> {
  const path = join(dir, `commons-${day}.db`);
  if (existsSync(path)) return null;
  mkdirSync(dir, { recursive: true });
  rmSync(`${path}.part`, { force: true }); // a copy a crash cut short: backup() refuses to write over a non-database file
  await backup(db, `${path}.part`); // a crash mid-copy leaves a .part, never a file that looks finished
  renameSync(`${path}.part`, path);
  for (const old of readdirSync(dir).filter((f) => DAILY.test(f)).sort().slice(0, -keep)) rmSync(join(dir, old));
  return path;
}
