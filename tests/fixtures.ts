// Shared deterministic fixtures for offline op tests.
import type { Oracle } from "../src/ops.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const fakeOracle: Oracle = {
  async probe(src) { return src.endsWith(".png") ? { duration_ms: 0, width: 800, height: 600, has_audio: false, kind: "image" } : src.endsWith(".wav") ? { duration_ms: 2000, has_audio: true, kind: "audio" } : { duration_ms: 20000, width: 1920, height: 1080, has_audio: true, kind: "video" }; },
  async peak() { return { peak_ms: 300, peak_db: -6 }; },
  async track(_s, region, times) { return times.map((t, i) => ({ t, x: region.x + region.w / 2 + i * 2, y: region.y + region.h / 2, scale: 1 })); },
  async validateGlsl(glsl) { return /vec4\s+effect\s*\(/.test(glsl) ? null : "missing effect()"; },
  async icon(name) { return { body: `<path d="M0 0h24v24H0z" data-n="${name}"/>`, view_box: [0, 0, 24, 24] }; },
  async searchIcons(q) { return [{ icon: `lucide:${q}`, set: "lucide", name: q }]; },
  async searchSounds(q) { return [{ src: "assets/sfx/whoosh.wav", name: q, category: "whoosh", duration_ms: 900, tags: [] }]; },
  async renderComp(_p, compId) { return `assets/renders/${compId}.mp4`; },
};

