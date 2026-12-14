# `cue` v0.1 — Implementation Specification (`plan.md`)

> **Goal:** Build a clean-slate, complete, deterministic v0.1 AI-native video editor and agent harness using **TypeScript + Playwright (Headless Chromium) + FFmpeg**, exposing **14 concrete tools** via both CLI and MCP.
>
> **Core Rule:** Zero vague abstractions, zero custom WebGL/WGSL/3D shaders, zero ONNX/ML models, zero legacy Rust/KDL code. Every primitive and tool must be deterministic, strictly validated, and simple enough to explain to a 10-year-old.

---

## 1. Tech Stack & Repository Layout

* **Runtime:** Node.js 20+, TypeScript (`strict: true`), ESM (`"type": "module"`).
* **Dependencies (`package.json`):**
  * `playwright` (Chromium headless rendering + exact DOM layout measurement)
  * `zod` (strict runtime validation of `project.json` and all edit ops)
  * `sharp` (fast PNG crop, label overlay, and 6/9-panel filmstrip stitching)
  * `@modelcontextprotocol/sdk` (MCP stdio server exposing all 14 tools)
  * `ws` (live reload WebSocket for `preview_serve`)
  * Dev: `typescript`, `tsx`, `vitest`, `@types/node`, `@types/ws`
* **External binaries expected on `PATH`:** `ffmpeg`, `ffprobe`.
* **No frontend build step:** `stage.html` and `preview.html` are plain, self-contained HTML + CSS + vanilla JS.

```text
cue/
├── package.json
├── tsconfig.json
├── plan.md
├── src/
│   ├── schema.ts              # Zod schemas + TS types for project.json & ops
│   ├── math.ts                # Easing curves, delta/pin lane evaluator, camera math, explain_pose
│   ├── ops.ts                 # Atomic edit_apply, $ref resolver, lane overlap check, undo history
│   ├── store.ts               # Read/write project.json + .cue/history/ snapshots
│   ├── renderer/
│   │   ├── browser.ts         # Persistent headless Chromium manager + local static asset server
│   │   ├── stage.html         # Deterministic frame renderer (all 6 elements, groups, camera, transitions)
│   │   ├── measure.ts         # DOM getBoundingClientRect() + 5 deterministic layout lint checks
│   │   └── filmstrip.ts       # render_still (with zoom_rect) + 6/9-panel labeled contact-sheet stitcher
│   ├── media/
│   │   ├── ffprobe.ts         # Media probing + scene-cut detection (media_scenes)
│   │   ├── frames.ts          # Deterministic FFmpeg frame extraction & cache (.cue/cache/frames/)
│   │   ├── hear.ts            # Word-level ASR (Groq Whisper API + local fallback) + pauses + beat onsets
│   │   ├── audio.ts           # FFmpeg filter_complex audio mixer, fades, auto-ducking, loudnorm, waveform PNG
│   │   └── export.ts          # Frame-by-frame Chromium pipe + FFmpeg H.264/AAC MP4 mux + ffprobe verify
│   ├── preview/
│   │   ├── server.ts          # Localhost 127.0.0.1 HTTP + WebSocket hot-reload server
│   │   └── preview.html       # Clean timeline scrubber UI (play/pause, shot jump, frame step)
│   ├── tools.ts               # Unified implementation of all 14 tools (shared by CLI & MCP)
│   ├── cli.ts                 # CLI entrypoint (`cue <tool> ...`)
│   └── mcp.ts                 # MCP stdio server (`cue-mcp`) exposing all 14 tools
├── tests/
│   ├── math.test.ts           # Easing curves, delta/pin math, explain_pose
│   ├── ops.test.ts            # $ref binding, lane collision rejection, atomic rollback, undo
│   └── e2e.test.ts            # Full 10s MP4 export + ffprobe audio/video check + filmstrip generation
└── assets/                    # Test footage, music, fonts
```

---

## 2. Exact `project.json` Schema (`src/schema.ts`)

### Coordinate & Time Rules (Non-Negotiable)

* **One spatial unit:** Canvas pixels (`(0, 0)` top-left, `+x` right, `+y` down). Every position, size, font size, radius, border, blur, and shadow offset is in canvas pixels.
* **One time unit:** Integer milliseconds (`ms`), **shot-local** (every shot starts at `0 ms`). Global movie time is the sum of preceding shots' `duration_ms` minus transition overlaps (if any).
* **Stacking order:** Array order inside `shot.items[]` (and `group.children[]` / `box.children[]`). Later items paint on top of earlier items.

### Top-Level Structure

```ts
interface Project {
  version: "0.1";
  stage: {
    width: number;       // e.g. 1080 or 1920
    height: number;      // e.g. 1920 or 1080
    fps: number;         // 24 | 30 | 60 (default 30)
    background: string;  // CSS color or linear/radial-gradient(...)
  };
  shots: Shot[];
  sounds: Sound[];       // Movie-level audio tracks (music, VO, SFX)
}
```

### Shot, Camera & Transitions

```ts
interface Shot {
  id: string;
  duration_ms: number;        // > 0
  background?: string;        // overrides stage.background if set
  camera: {
    rest: { x: number; y: number; zoom: number; rotation_deg: number }; // defaults: 0, 0, 1, 0
    moves: CameraMove[];      // strictly non-overlapping in time
  };
  transition_in?: Transition;
  transition_out?: Transition;
  items: Item[];
}

interface CameraMove {
  id: string;
  start_ms: number;
  end_ms: number;             // > start_ms
  to_x?: number;
  to_y?: number;
  to_zoom?: number;
  to_rotation_deg?: number;
  ease: Easing;
}

interface Transition {
  type: "cut" | "crossfade" | "dip_black" | "dip_white"
      | "slide_left" | "slide_right" | "slide_up" | "slide_down"
      | "wipe_left" | "wipe_right" | "wipe_up" | "wipe_down"
      | "whip_pan" | "zoom_cut";
  duration_ms: number;        // 0 for cut; typical 200-600
}
```

### Common Base Fields for Every `Item`

```ts
interface BaseItem {
  id: string;
  start_ms: number;           // >= 0
  end_ms: number;             // > start_ms
  x: number;
  y: number;
  w?: number;
  h?: number;
  scale_x?: number;           // default 1
  scale_y?: number;           // default 1
  rotation_deg?: number;      // default 0
  opacity?: number;           // 0..1, default 1
  pivot?: "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right"
        | "top" | "bottom" | "left" | "right" | [number, number]; // default "center"
  blend_mode?: "normal" | "multiply" | "screen" | "overlay";      // default "normal"
  filters?: {
    brightness?: number;      // default 1
    contrast?: number;        // default 1
    saturation?: number;      // default 1
    blur?: number;            // px, default 0
    grayscale?: number;       // 0..1, default 0
  };
  moves?: Move[];             // exclusive lanes per `prop` (no overlapping blocks on same prop)
}
```

### The 7 Item Kinds (Discriminated Union on `type`)

1. **`video`**:
   * `src: string` (relative to project root, e.g. `assets/talk.mp4`)
   * `trim_start_ms: number` (default `0`), `trim_end_ms?: number`
   * `speed?: number` (`0.25..4.0`, default `1.0`)
   * `fit?: "cover" | "contain" | "fill"` (default `"cover"`)
   * `crop?: { top?: number; right?: number; bottom?: number; left?: number }` (0..1 fractions)
   * `flip_x?: boolean`, `flip_y?: boolean`
   * `freeze_at_ms?: number` (holds a single source timestamp)
   * `muted?: boolean` (default `false`), `volume?: number` (`0..2`, default `1.0`)
2. **`image`**:
   * `src: string`, `fit?: "cover" | "contain" | "fill"`, `crop?`, `flip_x?`, `flip_y?`
3. **`text`**:
   * `content?: string` OR `spans?: Array<{ text: string; color?: string; weight?: number; italic?: boolean; bg?: string }>`
   * `font?: string` (default `"Inter, system-ui, sans-serif"`), `font_url?: string` (optional local `.ttf`/`.otf`/`.woff2` or Google Font)
   * `size: number` (px), `weight?: number` (default `600`), `line_height?: number` (default `1.15`), `letter_spacing?: number` (px, default `0`)
   * `align?: "left" | "center" | "right"` (default `"left"`), `color: string`
   * `pill_bg?: { color: string; padding_x: number; padding_y: number; radius: number }`
   * `shadow?: { x: number; y: number; blur: number; color: string }`
   * `animate_by?: { unit: "whole" | "line" | "word" | "char"; stagger_ms: number; effect: "fade" | "slide_up" | "pop"; duration_ms: number; ease?: Easing }`
4. **`captions`**:
   * `words: Array<{ text: string; start_ms: number; end_ms: number }>` (shot-local ms)
   * `font?: string`, `size: number`, `weight?: number`, `color: string`
   * `active_color: string`, `active_bg?: string`, `active_scale?: number` (default `1.06`)
   * `max_words_per_line?: number` (default `4`), `max_lines?: number` (default `2`)
   * `safe_margin_x?: number` (default `10%` of stage width)
5. **`box`**:
   * `fill?: string` (solid color or CSS gradient), `radius?: number` (px)
   * `border_width?: number`, `border_color?: string`
   * `shadow?: { x: number; y: number; blur: number; spread?: number; color: string }`
   * `backdrop_blur?: number` (px)
   * `clip_inside?: boolean` (default `false` — maps to `overflow: hidden` with border-radius clipping)
   * `layout?: { direction: "row" | "column"; gap?: number; padding?: number; align?: "start" | "center" | "end"; justify?: "start" | "center" | "end" | "space-between" }`
   * `children?: Item[]`
6. **`shape`**:
   * `kind: "line" | "arrow" | "circle" | "ring" | "rect" | "svg_path"`
   * `points?: Array<[number, number]>` (for `line`/`arrow`), `d?: string` (for `svg_path`)
   * `stroke_color?: string`, `stroke_width?: number`, `fill?: string`
   * `draw_progress?: number` (`0..1`, default `1` — animatable via SVG `stroke-dasharray`/`stroke-dashoffset` so arrows, underlines, and rings draw smoothly on screen)
7. **`group`**:
   * `children: Item[]` (inherits group transform, pivot, opacity, and moves)

### Exclusive Animation Lanes (`Move`)

```ts
type AnimProp = "x" | "y" | "w" | "h" | "scale" | "scale_x" | "scale_y"
              | "rotation_deg" | "opacity" | "radius" | "blur" | "draw_progress" | "volume";

type Easing = "linear" | "ease-in" | "ease-out" | "ease-in-out"
            | "snap" | "snap-in" | "snap-out" | "overshoot" | "hold"
            | [number, number, number, number]; // custom cubic-bezier

interface Move {
  id: string;
  prop: AnimProp;
  start_ms: number;
  end_ms: number;             // > start_ms (except hold where end_ms >= start_ms)
  from_delta?: number;        // offset from rest/previous value at start_ms
  to_delta?: number;          // offset from rest/previous value at end_ms
  to?: number;                // absolute target value when pin: true
  pin?: boolean;              // default false (deltas keep animations intact when layout shifts)
  ease: Easing;
}
```

* **Easing definitions (`src/math.ts`):**
  * `linear`: `(0, 0, 1, 1)`
  * `ease-in`: `(0.42, 0, 1, 1)`
  * `ease-out`: `(0, 0, 0.58, 1)`
  * `ease-in-out`: `(0.42, 0, 0.58, 1)`
  * `snap`: `(0.16, 1, 0.3, 1)` (fast launch, silky settle)
  * `snap-in`: `(0.7, 0, 0.84, 0)` (accelerates sharply into a cut)
  * `snap-out`: `(0.16, 1, 0.3, 1)` (enters at peak velocity and brakes)
  * `overshoot`: `(0.34, 1.45, 0.64, 1)` (light, restrained spring pop)
  * `hold`: step function (`t < 1 ? 0 : 1`)
* **Lane rule:** Two `Move` blocks on the same item and same `prop` MUST NOT overlap (`a.end_ms <= b.start_ms`). `edit_apply` rejects overlaps with a clear error naming both block IDs.

### Audio (`Sound`)

```ts
interface Sound {
  id: string;
  src: string;
  start_ms: number;           // global movie ms
  trim_start_ms?: number;     // default 0
  trim_end_ms?: number;
  volume?: number;            // 0..2, default 1.0
  fade_in_ms?: number;        // default 0
  fade_out_ms?: number;       // default 0
  speed?: number;             // 0.5..2.0, default 1.0
  loop?: boolean;             // default false
  duck_under_speech?: {
    target_volume: number;    // e.g. 0.18
    attack_ms: number;        // e.g. 150
    release_ms: number;       // e.g. 300
  };
  moves?: Move[];             // only prop: "volume"
}
```

---

## 3. Deterministic Rendering & Audio Pipeline

### Visual Rendering (`src/renderer/` + `src/media/frames.ts`)

* **Never screen-record a playing `<video>` element.** Every frame is 100% deterministic for timestamp `t_ms`.
* **Video Frame Extraction:**
  * For any `video` item visible at `shot_ms`, source time is `src_ms = freeze_at_ms ?? (trim_start_ms + (shot_ms - item.start_ms) * speed)`.
  * For single stills / filmstrips: extract just the required exact timestamps via fast FFmpeg seek (`-ss <sec> -i <src> -frames:v 1`) into `.cue/cache/frames/<hash>/`.
  * For `export_mp4`: batch-extract all frames needed for each `video` item in one FFmpeg command (`-ss ... -t ... -vf fps=<stage.fps>`) into `.cue/cache/export_<id>/`, so Chromium renders `<img src="http://127.0.0.1:<port>/...">` with zero decode stalls.
* **Persistent Headless Chromium (`browser.ts`):**
  * Launches Chromium once, opens `stage.html` at exact `stage.width × stage.height` (`deviceScaleFactor: 1`).
  * `window.__renderFrame(project, shotId, timeMs, frameUrlMap)` evaluates every item's transform/opacity/filters/camera/transition at `timeMs` via shared `math.ts` logic, updates DOM, awaits `document.fonts.ready` + `img.decode()` on all visible images, and resolves.
  * On `export_mp4`, pipes raw PNG buffers from `page.screenshot({ type: 'png' })` directly into `ffmpeg -f image2pipe -vcodec png -r <fps> -i pipe:0` stdin (zero giant PNG folders left on disk).

### Audio Mixing & MP4 Verification (`src/media/audio.ts` + `src/media/export.ts`)

* Collects:
  1. Audio from every non-muted `video` item across all shots (automatically offset to each shot's global start time + item `start_ms`, trimmed to `trim_start_ms..trim_end_ms`, sped up/down with `atempo`, scaled by `volume`).
  2. Every `Sound` in `project.sounds[]` (trimmed, looped if `loop: true`, faded with `afade`, volume-ducked via `volume='...'` expression over detected speech intervals when `duck_under_speech` is set).
* Builds one FFmpeg `filter_complex` mixing all active streams (`amix=inputs=N:duration=longest:dropout_transition=0:normalize=0`), followed by optional `loudnorm=I=-14:TP=-1.5:LRA=11` on `quality: "final"`.
* Muxes video (`libx264`, `-pix_fmt yuv420p`, `-movflags +faststart`; `draft` = 720p `-preset ultrafast -crf 28`, `final` = full stage resolution `-preset medium -crf 18`) + audio (`aac -b:a 192k -ar 48000`).
* **Mandatory Post-Export Check:** Runs `ffprobe` on the output MP4 and verifies exact resolution, duration within ±1 frame, and **presence of an AAC audio stream whenever any non-muted video or sound exists**. Fails loudly if audio is missing.

---

## 4. Exact Specification of All 14 Tools (`src/tools.ts`, `cli.ts`, `mcp.ts`)

Every tool returns structured JSON (plus file paths for PNG/MP4 outputs) and works identically via `cue <tool> --json '...'` and MCP.

 1. **`project_init({ width?, height?, fps?, background?, path? })`**
    * Creates a valid `project.json` (default `1080×1920`, `30 fps`, `#0B0D12`), creates `assets/` and `.cue/history/`.
 2. **`project_read({ path? })`**
    * Returns `{ project, total_duration_ms, shot_offsets: [{ id, start_ms, end_ms }], assets: [{ file, kind, width?, height?, fps?, duration_ms, has_audio }] }` by probing `assets/` with `ffprobe`.
 3. **`media_hear({ file, language? })`**
    * Transcribes speech to word-level timestamps `{ text, start_ms, end_ms }[]`, detects silent pauses `{ start_ms, end_ms, duration_ms }[]` (via FFmpeg `silencedetect`), and detects audio beat/transient onsets `beats_ms: number[]` (via PCM RMS energy delta).
    * **ASR Strategy:** Uses Groq Whisper (`whisper-large-v3-turbo` with `timestamp_granularities[]=word`) when `GROQ_API_KEY` is set; caches results in `.cue/cache/hear/<sha256>.json`; falls back gracefully to local `whisper` CLI if installed or returns pauses + beats + clear note if neither is available.
 4. **`media_scenes({ file, threshold? })`**
    * Runs FFmpeg `select='gt(scene,0.3)',showinfo` and returns `{ cuts_ms: number[], scenes: [{ index, start_ms, end_ms, duration_ms }] }`.
 5. **`edit_apply({ ops })`**
    * Atomic batch of up to 100 ops. Supports `ref: "name"` on creating ops so later ops in the same batch reference `"$name"` in any ID field.
    * Supported ops: `add_shot`, `update_shot`, `delete_shot`, `reorder_shots`, `add_item`, `update_item`, `delete_item`, `group_items`, `add_move`, `update_move`, `delete_move`, `set_camera`, `add_camera_move`, `delete_camera_move`, `add_sound`, `update_sound`, `delete_sound`, `set_transition`.
    * Validates the resulting project with Zod + lane-overlap check + asset existence check. If ANY op fails, **rolls back completely** and returns the exact op index and error message.
    * On success: saves a snapshot to `.cue/history/`, writes `project.json`, notifies `preview_serve` via WebSocket, and automatically runs `measure_frame` at the midpoint of each modified shot, returning `{ applied, refs, warnings[] }`.
 6. **`cut_silences({ shot_id, item_id, min_pause_ms?, pad_ms? })`**
    * Reads cached `media_hear` pauses for that `video` item, splits the clip into tightly trimmed sub-clips (or sequential shots) removing silences longer than `min_pause_ms` (default `450 ms`) while keeping `pad_ms` (default `80 ms`) breath padding, and adjusts `captions` if present.
 7. **`edit_undo({ steps? })`**
    * Restores `project.json` from `.cue/history/` (`steps` default `1`) and returns the restored summary.
 8. **`measure_frame({ shot_id, time_ms })`**
    * Renders the exact frame in Chromium and queries `getBoundingClientRect()` on every visible item.
    * Returns `{ items: [{ id, type, rect: { x, y, w, h }, line_count? }], warnings: LintWarning[] }`.
    * **5 Deterministic Lint Checks:**
      1. `off_screen`: item rect extends outside `0..stage.width` / `0..stage.height` (unless intentionally inside a clipping `box`).
      2. `outside_title_safe`: `text` or `captions` sits inside the outer 10% edge margin.
      3. `text_overflow`: text height exceeds its parent `box` height when `clip_inside: true`.
      4. `text_overlap`: two visible `text`/`captions` bounding boxes intersect.
      5. `missing_asset`: referenced file does not exist on disk.
 9. **`explain_pose({ shot_id, item_id, time_ms })`**
    * Pure math readout: returns `{ rest, lanes: { [prop]: { rest, blocks: [{ id, status: "done"|"active"|"future", progress, delta_or_pin, before, after }], final } } }`.
10. **`check_sync({ shot_id })`**
    * Compares every visual beat in the shot (shot start, item `start_ms`, `move.start_ms`, `camera.move.start_ms`) against nearest audio beat (`media_hear.beats_ms`) and spoken word onset, returning signed millisecond offsets (`delta_ms`).
11. **`render_still({ shot_id, time_ms, output_path?, zoom_rect? })`**
    * Renders full-res PNG (or cropped to `zoom_rect: { x, y, w, h }` via `sharp`), saves to `.cue/renders/` (or `output_path`), returns `{ path, width, height, warnings }`.
12. **`render_filmstrip({ shot_id, start_ms, end_ms, count?, output_path? })`**
    * Renders `count` (`6` or `9`, default `6`) evenly spaced frames across `start_ms..end_ms`, labels each tile with its `time_ms` (`e.g. 1250ms`), and stitches them into a single clean 3×2 or 3×3 grid PNG via `sharp`.
13. **`render_waveform({ start_ms, end_ms, output_path? })`**
    * Renders the mixed audio waveform for `start_ms..end_ms` using FFmpeg `showwavespic`, overlays numbered vertical markers for every shot cut and visual entrance in that span via `sharp` SVG composite, and returns `{ path, markers: [{ n, time_ms, label }] }`.
14. **`preview_serve({ port? })` & `export_mp4({ output_path, quality?, normalize_audio? })`**
    * `preview_serve`: serves `preview.html` on `http://127.0.0.1:<port>` (default `3456`) with play/pause, timeline scrubber, shot selector, and instant WebSocket reload when `project.json` changes.
    * `export_mp4`: renders full deterministic MP4 (`draft` 720p or `final` native res) with mixed audio + `ffprobe` verification, returning `{ path, width, height, fps, duration_ms, has_audio, size_bytes }`.

---

## 5. Verification & Acceptance Gate

Before declaring v0.1 complete, the implementation MUST pass all three gates:

1. **Unit Tests (`vitest run`):**
   * `math.test.ts`: verifies all 9 easing curves, rest-state deltas, `pin: true` overrides, chained camera moves, and `explain_pose` accuracy.
   * `ops.test.ts`: verifies `$ref` creation/animation in one batch, strict rejection of overlapping lane blocks, atomic rollback on bad op, and `edit_undo`.
2. **End-to-End Real Video Proof (`e2e.test.ts`):**
   * Using real footage in `assets/` (or auto-generated FFmpeg test talking clip + music tone if `assets/` has no files), executes the full agent workflow (`project_init` → `media_hear` → `edit_apply` → `measure_frame` → `render_filmstrip` → `render_waveform` → `export_mp4`) to produce `out/v0.1-proof.mp4` (10–12 seconds, 1080×1920, 30 fps) containing:
     * **Shot 1 (0–2s):** Dark card + animated `text` hook (`snap` curve + word stagger).
     * **Shot 2 (2–7s):** Rounded `box` (`clip_inside: true`) framing a real `video` clip with subtle 2D camera push-in, word-highlighted `captions`, and auto-ducked background `sound`.
     * **Shot 3 (7–9.5s):** 2-up split-screen `box` layout + self-drawing `shape` arrow (`draw_progress: 0 → 1`) + `crossfade` / `slide_left` transition.
     * **Shot 4 (9.5–11s):** Clean closing `box` + `text` card with audio fade-out.
   * Verifies via `ffprobe`: exact `1080×1920`, `30 fps`, duration within ±1 frame, **valid AAC audio stream present**, and `0` layout lint warnings from `measure_frame`.
3. **Visual Inspection:**
   * Generates `out/v0.1-proof-filmstrip.png` (9-panel contact sheet) and inspects it visually to confirm crisp typography, zero clipped text, zero black/broken frames, and clean framing.