// Shared deterministic fixtures for offline op tests.
import type { Oracle } from "../src/ops.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const fakeOracle: Oracle = {
  async hear() {
    const words = Array.from({ length: 24 }, (_, i) => ({ text: `w${i}`, start_ms: 200 + i * 700 + (i >= 6 ? 1500 : 0) + (i >= 14 ? 1500 : 0), end_ms: 200 + i * 700 + 450 + (i >= 6 ? 1500 : 0) + (i >= 14 ? 1500 : 0) }));
    return { words, pauses: [{ start_ms: 4300, end_ms: 6100, duration_ms: 1800 }, { start_ms: 11500, end_ms: 13200, duration_ms: 1700 }], voiced: [{ start_ms: 200, end_ms: 4300 }, { start_ms: 6100, end_ms: 11500 }, { start_ms: 13200, end_ms: 20000 }], beats_ms: [500, 1000, 1500], duration_ms: 20000, asr: "fake" };
  },
  async probe(src) { return src.endsWith(".png") ? { duration_ms: 0, width: 800, height: 600, has_audio: false, kind: "image" } : src.endsWith(".wav") ? { duration_ms: 2000, has_audio: true, kind: "audio" } : { duration_ms: 20000, width: 1920, height: 1080, has_audio: true, kind: "video" }; },
  async peak() { return { peak_ms: 300, peak_db: -6 }; },
  async track(_s, region, times) { return times.map((t, i) => ({ t, x: region.x + region.w / 2 + i * 2, y: region.y + region.h / 2, scale: 1 })); },
  async validateGlsl(glsl) { return /vec4\s+effect\s*\(/.test(glsl) ? null : "missing effect()"; },
  async readBlueprint(slug) {
    return {
      version: 1, slug, name: "Title card", stage: { width: 1080, height: 1920, fps: 30 },
      shot: { id: "bp_shot", duration_ms: 1500, background: "#101010", camera: { rest: {}, moves: [] }, items: [{ id: "bp_title", type: "text", content: "TITLE", start_ms: 0, end_ms: 1500, x: 100, y: 800, size: 96, color: "#ffffff" }] },
      sounds: [], custom_effects: [], components: [], easing_presets: {},
      slots: [{ name: "title", type: "text", default: "TITLE", bind: [{ item_id: "bp_title", field: "content" }] }, { name: "duration", type: "duration_ms", default: 1500, bind: [] }],
    };
  },
  async icon(name) { return { body: `<path d="M0 0h24v24H0z" data-n="${name}"/>`, view_box: [0, 0, 24, 24] }; },
  async searchIcons(q) { return [{ icon: `lucide:${q}`, set: "lucide", name: q }]; },
  async searchSounds(q) { return [{ src: "assets/sfx/whoosh.wav", name: q, category: "whoosh", duration_ms: 900, tags: [] }]; },
  async renderComp(_p, compId) { return `assets/renders/${compId}.mp4`; },
};

