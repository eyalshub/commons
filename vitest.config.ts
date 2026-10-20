import { defineConfig } from "vitest/config";

export default defineConfig({
  // files run one at a time: the cli tests spawn node processes, which starve the sse timing test when files run in parallel
  test: { include: ["test/**/*.test.ts"], fileParallelism: false },
});
