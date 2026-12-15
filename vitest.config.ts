import { defineConfig } from "vitest/config";

// Every suite drives the same GPU (Chromium stage workers + NVENC): run files one at a time so the export-fps gate
// measures the renderer, not contention between suites, and browser teardown never races a neighbour.
export default defineConfig({
  test: {
    fileParallelism: false,
    // Never send test footage to external transcription services, even on a configured workstation.
    env: { GROQ_API_KEY: "", CUE_ASR: "compact-en" },
    hookTimeout: 60_000,
  },
});
