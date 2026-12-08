# 10 · interface and live experience

Calm on the surface, monstrous underneath. The user sees a quiet glass chat over a living sky; the engine's whole power appears only when they reach for it. Every surface below is a real, routed view with one owner for its state, so nothing in the UI is a mock-up of something that lives elsewhere.

## 1. stack and state ownership

- **Shell:** Tauri v2 window, React + TypeScript, the Rust engine in-process. Routing: TanStack Router with typed params and search params. View state: one store per route (Zustand), hydrated from a backend snapshot and kept live by the event stream (03 §14).
- **Ownership rule:** the backend owns every piece of truth (documents, runs, gates, index, taste, settings). The frontend owns only view state (scroll position, open drawers, selection) and a seq-ordered cache of events. A reload or a route switch loses nothing, because nothing important was only in the frontend.
- **IPC:** Tauri commands for requests, typed `ipc::Channel`s for streams (events, preview packets). Every command and event type is generated from Rust (specta) and frozen in Phase 1 (11 §5). No hand-written TS types for backend data.
- **`Cloudscape.tsx`** (the user's WebGL sky shader) is mounted once at the root and never remounted. Routes are glass layers over it. It renders at 0.5× device pixel ratio, caps at 30 fps while any preview plays, and pauses when the window is hidden or unfocused for 10 s, so the sky never steals GPU time from the engine.

### 1.1 live preview transport (UI side; the engine side is 01 §10)

Preview frames never travel as JSON, base64 or per-frame PNGs.

| path | when | how |
|---|---|---|
| **encoded stream** (primary) | playback, scrubbing, the agent building live | the engine hardware-encodes the preview in low-latency mode (01 §10); packets arrive as raw bytes on a Tauri `ipc::Channel` (an `ArrayBuffer` in JS, no serialisation), go into a hardware `VideoDecoder` (WebCodecs, available in WebView2 and in WKWebView), and each `VideoFrame` is uploaded to the card's WebGL2 canvas and closed the same frame |
| **exact still** | paused, edit-mode selection, before/after compares | one lossless RGBA8 frame. Windows: written into a pooled `ICoreWebView2SharedBuffer` and posted to script, so JS reads the engine's memory with no copy. Elsewhere: raw bytes on the channel |
| **raw fallback** | no hardware encoder, or WebCodecs init fails | raw RGBA8 at card resolution (540×960, 2 MB a frame) through the same shared-buffer ring or channel, capped at 30 fps. A Developer Mode badge says `raw` |

- Only visible cards stream (an `IntersectionObserver` gates subscription); off-screen cards hold a poster frame. At most two streams run at once; the expanded sheet and the workspace player get full resolution.
- **Latency budget, diff to pixels: ≤ 80 ms** = incremental compile ≤ 50 ms (01 §2) + render, encode, transport, decode and present ≤ 30 ms.
- Why not a native GPU surface under the webview: it can't be blurred by the glass layers above it, and it can't scroll with a chat transcript without frame-late rect syncing. The encoded stream keeps the preview a normal element the glass system can sit on.

## 2. the shell and its chrome

```
┌──────────────────────────────────────────────────────────────┐
│ (⌂)          [ Chat | Projects ]        (⟲)(▦)  [⌘K] (◉)    │  floating pills, glass
│                                                              │
│  Sun                     ┌──────────────┐                    │
│  Dec 6                   │ user bubble  │                    │
│  11:16 AM        ┌────────────────────┐                      │
│                  │ assistant bubble   │                      │
│                  └────────────────────┘                      │
│                  ┌──────────────────────────────┐            │
│                  │   LIVE CARD (space preview)  │  (⤢)(↓)    │  hover: expand, download
│                  │                              │            │
│                  │ [✓ Edited arthur-ep12 · 58s] │            │  status pill
│                  └──────────────────────────────┘            │
│                                          ↓ new               │  appears only when scrolled up
│                  [ Message cue…            (+) (🎙) ]        │  one input bar
│                                       [indexing clip_a 43%]  │  bottom-right pill
└──────────────────────────────────────────────────────────────┘
```

The chrome is the same on every route and stays this quiet: **⌂** (home, `/`), the **Chat | Projects** pill (`/app/:session` | `/space`), two small icons for **/reverse** (⟲) and **/templates** (▦), **⌘K** search (a command palette over sessions, spaces, templates, effects and resources), and the avatar menu (settings, Developer Mode, about). `/effects` and `/resources` open from ⌘K, from the workspace and from the avatar menu. Nothing else is permanently on screen.

### glass tokens

| token | value |
|---|---|
| surface | `rgba(255,255,255,0.55)`, `backdrop-filter: blur(24px) saturate(140%)` |
| surface-strong (bubbles) | `rgba(255,255,255,0.82)` |
| ink | `#16202b` |
| pill dark | `#16202b`, white text |
| radius | bubbles 22px, cards 24px, pills 999px |
| shadow | `0 10px 40px rgba(40,70,110,0.12)` |
| motion | every UI transition 180–240 ms, `cubic-bezier(.2,.8,.2,1)`; no bounce in the chrome |
| type | one sans family, 14–15 px body, 13 px pills |

## 3. the chat surface

### 3.1 streaming without jank

- **rAF coalescing.** Events land in a per-message buffer. Once per `requestAnimationFrame` the buffer flushes: text deltas are concatenated per message, tool deltas merged per call, and the store updates once. A 200-token-per-second stream causes 60 renders a second, not 200.
- **Incremental markdown.** Only the last open block of a streaming message is re-parsed; finished blocks are frozen and memoised.
- **Sticky-bottom scroll lock.** The view follows new content only while the user is within 48 px of the bottom. Scrolling up unlocks it and shows a quiet **↓ new** pill; clicking it or scrolling back re-locks. Cards that grow (an expanding live card, an image loading) are anchored by a `ResizeObserver`, so the reading position never jumps. Old messages use `content-visibility: auto`.
- **Resume.** Each view stores its `last_seq` and re-subscribes with it (03 §14) after a reload, a route switch or a sleep: no lost tokens, no duplicated ones.

### 3.2 the live card

The agent's work in chat is always one compact card per task.

- **While working:** the card shows the **live preview** of the space, playing the current state of the document on loop around the beat being edited. The status pill reads the current step in one line, from the event stream: "Placing *attention* behind him · beat 7". A thin progress hairline runs along the card's bottom edge.
- **Done:** the pill becomes `✓ <one-line outcome>` ("Edited arthur-ep12 · 58 s · 2 beats tightened"). The preview plays the final export, muted, with sound on hover.
- **Hover (top-right):** two round glass buttons, **expand** and **download**.
- **Expand:** the card grows into a full-screen glass sheet (shared-element transition, 240 ms) with the player and the top-right actions **edit**, **download**, **versions**, **open workspace**, **close**. While the agent is still working, the expanded view is the same live canvas at full size, so the user watches over the agent's shoulder.
- **Stop:** while a run is active the input bar's send button becomes **stop**. It shows `stopping…` within 250 ms and settles within 2 s (03 §10.1).
- **Critic note:** if any findings remain open after the final round, a quiet amber line under the pill: "1 beat could be stronger · show".
- **Gates:** a suspended run shows its question inline as option tiles (§7). The card's pill reads "waiting for you".

## 4. routes and surfaces

| route | surface | backend owner | streams |
|---|---|---|---|
| `/` | entry: first-run setup if incomplete (§10); otherwise redirect to the most recent active session; otherwise a fresh empty glass chat (a session is created on the first message, not on visit) | settings, sessions | none |
| `/app/:session` | the main agent interface: glass chat, live cards with hover expand/download, inline manual-mode option cards, gate cards, indexing pill, sticky scroll, Developer Mode inspector drawer | the session's runs and canonical log (03 §11) | events, preview |
| `/space` | all spaces: a glass grid or list with poster frames, bound `@template`, last outcome, indexing state, live preview on tiles where an agent is working; search, filter (template, state, date); create, clone, delete (delete is a gate) | space registry | per-tile summary events |
| `/space/:project` | the workspace (below) | that space | events, preview |
| `/templates` | installed `@template`s: poster clip, kind, version, archetype count, taste-layer size | template registry | none |
| `/templates/:style` | the inspector: `style.cue` header (as chips and tables) and body, archetypes with `for` lines and 2 s preview clips, components, materials, refs; the user's template-level taste layer with merge; **clone into a space**; **send to /reverse** to modify | that template | none |
| `/reverse` | the reversing hub: one drop zone that takes videos, pairs, tutorials, packs and zips, and routes them to the right mode (08 §1); past sessions; `missing-capabilities.md` viewer with status filters | reverse sessions | summary events |
| `/reverse/:session` | an active reverse session: per-mode progress (detection, decomposition, technique list, pack parse), showcase split previews, cross-verification conflicts, proof clips side by side, the template card (08 §9) or the component cards (08 §10), and the gaps it filed | that `@reverse` space | events, preview |
| `/effects` | the `@effects` library: filterable grid, Quick Look previewer on hover (a 2 s loop on a sample clip), the four controls, drag into an open workspace (07 §7) | effect registry | preview |
| `/resources` | the global Resource DB: semantic search (text + image embeddings), filters by kind, key and origin, inspector for plates, cutouts, part sets and fonts, template-key management, license view | `cue-res` | none |
| `/settings/:tab` | a glass sheet over the current route (the route underneath stays mounted): **Providers & Accounts**, **Default Models**, **GPU, Render & Cache**, **Storage**, **Developer Mode** | settings | health events |

Slugs are short and stable: a session slug is 8 characters of base32 from its id; a project slug is the space name in kebab case plus a 4-character suffix. The OS deep-link scheme `cueapp://` opens any route (`cue://` is reserved for MCP resources, 03 §7).

### the workspace (`/space/:project`)

The direct view of one space, for when the user wants their hands on it. A left rail of tabs, the player in the middle, panels on the right. The space's chat is a collapsible right panel bound to the same session, so the agent is one click away.

- **Preview / Edit:** full-screen live preview with the scrubber and beat ticks; **edit** enters direct manipulation (§5) and opens the commit sidebar (§6).
- **Storyboard:** the beat list (beat, archetype, idea, key, transition), editable inline; changes go through the `storyboard` verb's validation.
- **Canvas studio:** the components made in this space, each with its slots and dials as live controls, part sheets for rigged art, and the benchmark rebuild view when it's a kit fork (05 §4).
- **Resources:** the space's resolved resources and the Asset Registry (06 §4), with swap and replace.
- **Taste:** the space layer's log, orphaned patches, and the template merge manager with its diff review.

## 5. edit mode (direct manipulation)

Entered from the expanded sheet (**edit**) or the workspace (`/space/:project`, §4).

- **Scrubber** under the player with beat ticks (b01…bNN), the storyboard ideas as tooltips.
- **Select:** click anything on the preview → hit-test against the compiled IR → the node's outline appears with handles. The node id is resolved, so the selection is exact, even for text behind the person.
- **Move / scale / rotate:** drag handles. Moves snap to free zones and anchors (magnetic, with a subtle tick). Holding Alt detaches from the anchor (becomes a `frame` position, recorded in the patch).
- **Retime:** drag a node's in/out marks on the scrubber; they snap to syllables.
- **Swap:** double-click a card or plate → resource picker (DB search + thumbnails) → swap.
- **Text:** double-click → inline edit of the slot.
- **Effects library:** a left glass drawer with preset cards (filters: all, favourite, template, my presets; look switch). Drag onto the preview → anchor hover tag "Person · chest · 1.9 m" → drop (07 §7).
- **Properties:** a right panel with the four controls (Quick Look / Speed / Slots / Style) for effects, and the rig picker for the camera.

## 6. the commit sidebar

A right sidebar slides in on the first edit.

```
┌ Changes ─────────────────────────────┐
│ • Moved "attention" up a bit (beat 7)│
│   why? [keep key words above the…  ] │
│ • Swapped the painting (beat 12)     │
│   why? [                           ] │
│ • Slowed the counter (beat 5)        │
│                                      │
│ 1 orphaned change  ⚠ re-attach       │
│                                      │
│ [ Discard ]              [ Commit ]  │
└──────────────────────────────────────┘
```

- Each line is generated from the patch (template sentences per property, so it's instant and never hallucinated).
- **Commit** sends the batch to the taste layer and notifies the agent (04 §6).
- **Orphaned patches** (their beat was removed by a re-cut, 04 §6) sit under the list with **re-attach** (a beat picker, pre-filled with the lineage suggestion) and **drop**. Gate 3 waits on them (09 §4).
- **Merge into template** appears in the space's menu when suggested or asked. It opens as a gate (03 §12) and the diff review: each candidate change shows `style.cue` before/after and two beats rendered both ways side by side, with approve/skip per candidate.

## 7. manual mode surfaces

- **Storyboard review card:** a glass card listing beats with their ideas. Each beat the model asked about (`ask`, 05 §3) expands into 2–3 option tiles + a free-text box with attach (images, video, any file, with previews), the same shape as the cue interview page. **Approve storyboard** resolves the gate and the build starts.
- **`ask` cards** for anything else (hero pick, ambiguous genre in /reverse) use the same option-tile component. Every one is a gate (03 §12): it survives a restart and never times out.
- Mode switch: a small `Auto | Manual` pill in the workspace header and on the live card. Default: Manual for the first 3 projects, then Auto (the user can pin either).

## 8. Developer Mode

A toggle in settings, off by default. When on:
- `/app/:session` gets an **inspector drawer**: every verb call with args, the diff (KDL, coloured), duration, the preview frame, spill handles, critic findings with codes, token counts and cache hits per turn, the run's state transitions, and compaction events.
- The space file view shows the hidden `.cue/` folder (index tables, cache sizes, the canonical log), and `feed.jsonl` can be exported.
- "Approve all" appears in the merge review.
- An MCP inspector shows the local HTTP endpoint and token (03 §7).
- A performance HUD on the preview: fps, frame time per pass, transport path (`stream`, `still`, `raw`), tile cache hit rate, VRAM against the budget (01 §13).

## 9. indexing pill (bottom-right, exact)

- One pill: `indexing clip_a · 43%` with a hairline progress ring.
- Multiple jobs: `indexing 3 files · 61%`, click → a small list with per-file stages.
- Done: green tick + "indexed", 2 s, fade out.
- Eyes paused: amber dot + "eyes paused · quota", click → details and a reconnect action.
- Waiting on a model download: `waiting for models · 62%` (00, local models and binaries). Offline: `offline · stage 6 queued`.

## 10. first run (on `/`)

A single glass sheet with four checks that run in parallel and tick green one by one:
1. **Providers:** Antigravity sign-in (03 §3), then the optional main-model picker.
2. **GPU and media:** adapter, VRAM budget, hardware decode and encode capability probe (cached in settings), the bundled FFmpeg and ONNX Runtime verified by checksum (00).
3. **Local models:** the required ONNX models download in the background with sizes shown, resumable and checksum-verified (00). The user can start chatting while they download; stages that need a missing model queue.
4. **Storage:** the library and cache location, with free space.

The sheet closes itself when providers and GPU are green. Models keep downloading behind the pill.

## 11. failure modes

| failure | behaviour |
|---|---|
| the event channel drops | the view re-subscribes from `last_seq`; a 2 s grey hairline shows on the card |
| `VideoDecoder` errors or the hardware decoder is lost | re-create once, then fall back to the raw path for that card |
| the webview reloads mid-run | the run continues in the backend; the view resumes from `last_seq` |
| a route points at a deleted space or session | redirect to `/space` or `/` with a one-line note |
| GPU budget pressure | the engine's ladder (01 §13); the UI drops off-screen streams first |
