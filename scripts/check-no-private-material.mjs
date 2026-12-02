#!/usr/bin/env node
// Fails if any file under argv[2] mentions the private study material.
// Markers are base64-encoded so this script never contains them in the clear.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const decode = (s) => Buffer.from(s, "base64").toString();
const markers = [
  new RegExp(decode("ZXJhZ29u"), "i"),
  new RegExp(decode("RVJBLQ==") + "[0-9]+", "i"),
  new RegExp(decode("b3JpbnRoZQ=="), "i"),
  new RegExp(decode("dGFsbHlsZWRnZXI="), "i"),
  new RegExp(decode("Z2VudGxlLXF1YWls"), "i"),
];

const root = resolve(process.argv[2] ?? ".");
const self = fileURLToPath(import.meta.url);
// .commons/ is the gateway's runtime data (gitignored): recorded traffic may quote anything, and it is never committed.
const skip = new Set(["node_modules", ".git", ".commons", "__pycache__"]); // __pycache__: Python bytecode of the tool tests, regenerated and gitignored
const hits = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    if (path === self || name.endsWith(".pyc")) continue;
    const lines = readFileSync(path, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (markers.some((m) => m.test(line))) hits.push(`${relative(root, path)}:${i + 1}`);
    });
  }
}

walk(root);
if (hits.length) {
  console.error("private material markers found:\n" + hits.join("\n"));
  process.exit(1);
}
