import { defineConfig } from "vitest/config";

// Every suite drives the same GPU (Chromium stage workers + NVENC): run files one at a time so the export-fps gate
// measures the renderer, not contention between suites, and browser teardown never races a neighbour.
export default defineConfig({
  test: {
    fileParallelism: false,
    hookTimeout: 60_000,
  },
});
