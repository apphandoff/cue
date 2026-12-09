# cue — progress report
**As of:** 2026-12-09 · contracts 1.3.0 · P1–P5 closed · P6 M4 met. `STATE.md` is the handoff file; this is the summary.

## Phases
| phase | result |
|---|---|
| P1 contracts | closed — schemas, 11 verbs, Run FSM, CueEvent IPC, code catalogs frozen; `accept p1` PASS |
| P2 engine | closed — cue-doc (KDL → typed IR, incremental compile ≤ 2.3 ms), cue-core (solver, shaping, wgpu 2.5D lit compositor, materials, DoF/motion blur, LUT, VRAM ladder, tile cache, colour emoji), cue-media (FFmpeg 8.1, D3D11VA decode, NVENC encode, LUFS mixer, preview stream); export 5.3× realtime |
| P3 index | closed — cue-index: probe/proxy, ASR (Groq default), align, prosody, shots+motion, person geometry, eyes, beats; lazy RVM mattes; resumable `cue-indexd` worker |
| P4 craft kit | closed — 13 native kit primitives, 5 rig verbs, 5 material presets, deterministic vello_cpu rasters; `accept p4` PASS in 15 s |
| P5 agents | closed — Gemini (agy ACP) built clone→storyboard→place→render on the real clip through cue's MCP server in 121 s; same document re-exports frame-identical; Claude Code adapter verified; canvas Half 1 builds the spec benchmark in 14 calls |

## P6 so far: the first @template:arthur reel
- Gemini (agy ACP) built a full arthur reel from the raw clip in one turn: 45 verbs, an effect on all 24 beats (6 effect kinds), exported with 0 findings, and it fixed its own two refusals.
- arthur now exists:
  - the style, a warm gallery grade, paper and wall textures, and 7 hand-drawn ink illustrations;
  - 8 effects: 6 in the shared library, plus illustration-arthur and painting-cutaway.
- The engine now wraps and fits captions, sets key words in the accent serif, and draws imported line art on.
- **Needs you:** painting-cutaway, arthur's signature, has no paintings yet. Downloading public-domain paintings waits for your OK.

## P3 in numbers (GTX 1050 Ti)
- 60 s real clip indexed in **95 s** (393 s before lazy matting); 24 beats, 177 words.
- Matting only where a subject sits behind a card: 2–3 of 30 chunks ever computed; flicker 0.0289 (gate 0.04).
- Real 60 s export from the index's beats: 1643 frames 1080×1920 in 31.2 s.
- Groq pool verified against the real API (auth path). Real Groq transcription is **blocked on this machine: no key**; tests fall back to explicit `CUE_ASR=local`.

## P5 in numbers
- One ACP turn and 12 successful verbs produced an exported draft with 0 open findings. The agent fixed a safe-area collision from the check payload without being told.
- Typed errors repair themselves: Claude Code and Gemini both corrected `E_ARGS` calls on the next try.
- Crash recovery: interrupted runs park as recoverable, dangling tool calls are answered, and the log's hash chain holds.

## Incidents
- **p3_killed hung 4.5 h**: piped worker stdout was never read; the pipe filled and the worker blocked. Fixed (drain thread + deadline); tests now use an 8 s cached clip.

## Decisions for the owner
- The native loop (Groq/DeepSeek) is unit-tested but never run live: no keys here.
- Canvas `art` (image generation) and `parts` (segmentation) wait for the v1.0 adapters.
- Add Groq keys (`GROQ_API_KEYS=k1,k2,...` or `~/.cue/groq-keys`) to exercise the default ASR path.
- FFmpeg 8.1 instead of 7 (7.1 builds no longer published).
- Perf gates at spec values need an RTX-3060-class runner.
