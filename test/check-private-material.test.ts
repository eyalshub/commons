import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";

const script = join(process.cwd(), "scripts/check-no-private-material.mjs");

test("clean tree passes", () => {
  expect(() => execFileSync("node", [script, process.cwd()])).not.toThrow();
});

test("a planted marker fails with the file name", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-"));
  mkdirSync(join(dir, "src"));
  const marker = Buffer.from("RVJBLQ==", "base64").toString() + "1234";   // built at runtime so this file never contains it
  writeFileSync(join(dir, "src/x.ts"), `// see ${marker} for history`);
  expect(() => execFileSync("node", [script, dir])).toThrow(/src[\\/]x\.ts/);
});
