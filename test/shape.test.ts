import { test, expect } from "vitest";
import { requestShape } from "../src/shape.ts";

const bytes = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");

test("Anthropic body with 3 tools and a system string", () => {
  const tools = [{ name: "read", input_schema: {} }, { name: "bash", input_schema: {} }, { name: "edit", input_schema: {} }];
  expect(requestShape({ model: "m", system: "You are terse.", tools, messages: [{ role: "user", content: "hi" }] })).toEqual({
    toolsOffered: 3, toolsBytes: bytes(tools), systemBytes: bytes("You are terse."), toolNames: ["bash", "edit", "read"],
  });
});

test("Anthropic system as blocks", () => {
  const system = [{ type: "text", text: "one" }, { type: "text", text: "two", cache_control: { type: "ephemeral" } }];
  expect(requestShape({ system, messages: [] })?.systemBytes).toBe(bytes("one\ntwo"));
});

test("OpenAI body with system and developer messages and 2 tools", () => {
  const tools = [{ type: "function", function: { name: "search_web", parameters: {} } }, { type: "function", function: { name: "fetch_url", parameters: {} } }];
  const shape = requestShape({
    tools,
    messages: [{ role: "system", content: "sys" }, { role: "developer", content: [{ type: "text", text: "dev" }] }, { role: "user", content: "hi" }],
  });
  expect(shape).toEqual({ toolsOffered: 2, toolsBytes: bytes(tools), systemBytes: bytes("sys\ndev"), toolNames: ["fetch_url", "search_web"] });
});

test("no tools key → 0/0", () => {
  expect(requestShape({ messages: [{ role: "user", content: "title this chat" }] })).toEqual({ toolsOffered: 0, toolsBytes: 0, systemBytes: 0, toolNames: [] });
});

test("UTF-8 Hebrew counted in bytes", () => {
  const system = "שלום עולם";
  expect(requestShape({ system })?.systemBytes).toBe(17); // 8 letters × 2 bytes + 1 space
  expect(system.length).toBe(9);
});

test("a non-object → null", () => {
  for (const body of [null, "text", 3, [1, 2]]) expect(requestShape(body)).toBeNull();
});
