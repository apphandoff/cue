# 03 · providers, ACP and MCP (`cue-agents`)

cue doesn't sell model access. Users bring the plans they already pay for. The agent brings its own loop and its own login; cue is the world the agent acts in. That's the whole architecture.

## 1. the shape

```
                 ┌──────────────── cue app (Tauri) ────────────────┐
                 │                                                 │
  user ⇄ chat UI ⇄ Session Router ──ACP (stdio)──► agy acp        │  main model: Gemini
                 │        │       ──ACP (stdio)──► codex-acp       │  main model: GPT/Codex
                 │        │       ──ACP (stdio)──► claude-code-acp │  main model: Claude
                 │        │       ──native loop──► DeepSeek API    │  main model: DeepSeek
                 │        │                                        │
                 │        └─► every agent gets the SAME tools ◄────┤
                 │              cue MCP server (stdio + local HTTP)│
                 │                                                 │
                 │  Eyes Service ──► EyesProvider (antigravity |   │
                 │                    gemini-api | local)          │
                 └─────────────────────────────────────────────────┘
```

- **ACP (Agent Client Protocol)**: cue is the ACP **client**. It spawns the agent's CLI, streams the conversation, renders tool calls as live cards and handles permission requests in its own UI.
- **MCP (Model Context Protocol)**: cue is the MCP **server**. On session start, cue passes its MCP server config to the agent (ACP `session/new` → `mcpServers`). Every agent, whatever its vendor, sees the identical 11 verbs (05).
- **Antigravity ACP is first-class.** It's the default main model, including long-horizon autonomous builds, and the default eyes and image source for every other agent. The provider adapters stay because they're good engineering (any provider is one config line), not as a hedge.
- **Native loop**: for API-key models with no CLI agent (DeepSeek), cue runs its own agent loop (tool-calling, streaming, context compaction) against the same MCP tools in-process.

## 2. provider manifest

Each provider is one TOML manifest in `providers/`. Adding a provider never touches cue's code.

```toml
[provider]
id        = "antigravity"
kind      = "acp"                   # acp | native
command   = "agy"
args      = ["acp"]
auth      = ["oauth-personal", "gemini-api-key", "agent-platform"]
roles     = ["main", "eyes", "image"]   # what it can serve (image = canvas `art` + asset generation, 06 §5)
vision    = "video"                 # none | image | video
models    = ["gemini-4-hydrogen", "…"]
default_eyes_model = "gemini-4-hydrogen"
default_eyes_effort = "low"
install_hint = "https://antigravity.google/docs/cli"   # shown in setup if the command is missing

[limits]
eyes_concurrency = 3
retry = { max = 4, backoff_ms = [500, 2000, 8000, 30000] }
```

Built-in manifests: `antigravity`, `codex` (via the `codex-acp` adapter), `claude-code` (via the `claude-code-acp` adapter), `deepseek` (native, `api_key`). Model ids are config, never code.

## 3. setup flow (first run)

1. **Antigravity sign-in (required).** cue launches `agy acp` and calls ACP `authenticate` with `oauth-personal`. The browser sign-in opens; cue waits on the ACP response. Success → tick. Antigravity is the default **eyes** and the default **main** model.
2. **Pick a main model** (pill selector, default Gemini): Antigravity (Gemini), Codex (Continue with ChatGPT), Claude Code, or DeepSeek (paste API key). Each non-default option runs its own ACP `authenticate` or stores its key in the OS keychain (Windows Credential Manager / macOS Keychain). Keys never touch disk in plain text and never enter a model's context.
3. **Eyes model check.** cue sends a 3-second test clip through the eyes path and expects a valid JSON answer. That proves sign-in, quota and video input in one go.

## 4. main model sessions

- **One ACP session per space.** Session state (conversation, the agent's own memory) belongs to the agent. cue only persists the session id and the space's documents.
- **Context bootstrap on `clone`:** the instruction body of `style.cue` (04) and the beat records header are added as an ACP resource in the first prompt turn. The rest is fetched by verbs on demand.
- **Permissions:** cue's MCP verbs are all safe within a space (every verb is undoable). cue auto-approves them. Anything outside the space (deleting a space, exporting to a path outside `exports/`) asks the user through the ACP permission UI.
- **Switching the main model mid-project:** allowed, between runs or after an abort. The new session starts from a Tier-2 handoff projection (§13) built from the canonical log and the documents: storyboard, open findings, committed taste constraints, pending gates. The document is the memory, so nothing is lost.
- **Who owns which loop.** An ACP agent runs its own model loop and its own context window; cue drives it through the ACP session lifecycle (`session/prompt`, streamed `session/update`, `session/cancel`, `session/request_permission`) and records every update in the canonical log (§11). The native loop (§8) is cue's own, so cue also owns its wire projection and compaction. The Run FSM (§10) wraps both identically, so the UI and the event stream never know which kind is running.

## 5. Eyes Service

The only component that talks to a vision model for indexing and critic review. It's never called by the main model directly; the main model asks for pixels with `look` (05).

```rust
trait EyesProvider {
    fn id(&self) -> &str;
    async fn describe_shots(&self, req: ShotsRequest) -> Result<ShotsAnswer, EyesError>;   // index stage 7
    async fn compare_beats(&self, req: CompareRequest) -> Result<CompareAnswer, EyesError>; // critic gate 2
    async fn health(&self) -> Health;
}
```

Implementations:

| impl | how it reaches Gemini | notes |
|---|---|---|
| `antigravity` (default) | a dedicated, headless `agy acp` session per job batch, working directory = a temp folder holding the clip; the prompt carries the JSON schema; the answer is parsed and validated | uses the user's sign-in and model choice (`gemini-4-hydrogen`, effort low) |
| `gemini-api` | direct REST with the Files API upload and `responseSchema` | needs `GEMINI_API_KEY` |
| `local` | the local detectors in 02 §7 | always available, lower fidelity |

**Request discipline:** every eyes call carries a JSON schema and a `prompt_version`. Invalid JSON → one repair retry with the validation error → else mark the beat `eyes=failed` and continue. Nothing in cue blocks on the eyes.

## 6. accounts, quota and fallback

```
eyes call ──► antigravity ──ok──► cache + merge
                │ 429/quota/auth expired/offline
                ▼
           gemini-api (if a key exists) ──ok──► cache + merge
                │ fail / no key
                ▼
           local detectors ──► merge as eyes local=… ──► queue the beat for upgrade
```

- **Quota exhausted:** the pill says `eyes paused · quota`. Indexing finishes with local eyes; the upgrade queue drains automatically when quota returns (checked by `health()` every 10 min, with backoff).
- **Sign-in expired:** a single card in chat, "Reconnect Antigravity", which re-runs ACP `authenticate`. Work continues with fallbacks meanwhile.
- **Multiple accounts:** the user may add more than one sign-in per provider. cue uses them in the order the user set and shows which one is active. cue never rotates accounts automatically to dodge limits.
- **Main model down mid-task:** the space shows "paused, main model unavailable". The user can switch the main model (section 4 handoff) or wait. The document state is always consistent, because every verb is atomic.

## 7. the MCP server

- **Transports:** stdio (for ACP-spawned agents) and `http://127.0.0.1:<port>/mcp` with a per-session bearer token (for anything external, Developer Mode only).
- **Tools:** the 11 verbs in 05. Nothing else is exposed to models. No shell, no file system outside the space.
- **Resources:** `cue://space/<id>/beats`, `cue://space/<id>/storyboard`, `cue://space/<id>/doc`, `cue://space/<id>/style`, `cue://space/<id>/spill/<sha>`, `cue://frame/<hash>.webp`. Agents may read these without calling a verb.
- **Notifications:** `index.progress`, `index.ready`, `render.progress`, `critic.findings`, `user.commit` (the taste layer changed, see 04).
- **Every call is logged** in the canonical log (§11) with: verb, args, diff, duration, preview frame URI. The interface reads it through the event stream (§14), never by tailing a file. `.cue/feed.jsonl` is a derived export for Developer Mode and bug reports.

## 8. the native loop (DeepSeek and any future API-only model)

- An OpenAI-compatible chat-completions client with tool calling.
- System prompt = cue's fixed harness preamble (≤ 400 tokens: what a space is, what the verbs do, the beat record format) + the `style.cue` body.
- Context policy: the wire projection (§11) with two-tier compaction (§13). Prompt caching stays hot because the projection's prefix is byte-stable.
- Same Run FSM, same permissions, same event stream, same cards. To the user, a DeepSeek session looks identical to an ACP one.

## 9. what this file guarantees about runs

Sections 10–14 are the production harness. Nothing in `cue-agents` is a happy-path loop: every run has a typed state, every interruption repairs itself, every long output spills to disk, every approval suspends without holding a worker, and every UI view can reload mid-stream without losing or duplicating a token. These types are frozen in Phase 1 (11 §5).

## 10. the Run FSM

A **run** is one user request carried to an outcome in one space. A space has at most one active run; a message sent during a run is queued and delivered at the next turn boundary as a user note (steering), never interleaved mid-stream.

```rust
pub enum RunState {
    Idle,
    Running   { run: RunId, turn: u32 },                  // executing verbs, building the next request
    Streaming { run: RunId, turn: u32, msg: MsgId },      // model tokens arriving
    AwaitingApproval { run: RunId, gate: GateId },        // suspended; no worker, no open connection held
    Aborting  { run: RunId, reason: AbortReason },
    Compacting{ run: RunId, tier: CompactionTier },
    Failed    { run: RunId, error: RunError, recoverable: bool },
    Done      { run: RunId, outcome: Outcome },
}
```

| from | event | to | side effects |
|---|---|---|---|
| `Idle` | `UserMessage` | `Running` | append to the log, build the projection |
| `Running` | `RequestSent` | `Streaming` | |
| `Streaming` | `Delta` | `Streaming` | emit `msg.delta` / `tool.args_delta` |
| `Streaming` | `TurnEnd{stop: tool_use}` | `Running` | validate + execute the tool calls (§12) |
| `Streaming` | `TurnEnd{stop: end_turn}` | `Done` | |
| `Running` | `GateOpened` | `AwaitingApproval` | persist the gate, release the worker |
| `AwaitingApproval` | `GateResolved` | `Running` | append the answer as the tool result (native) or as the next prompt (ACP) |
| `Running` | `ContextOverThreshold` | `Compacting` | §13, then back to `Running` |
| any active | `Abort` | `Aborting` | §10.1 |
| `Aborting` | `Settled` | `Idle` | orphan repair done, log consistent |
| `Running`, `Streaming` | `ProviderError{retryable}` | same state | backoff 0.5 / 2 / 8 / 30 s in place |
| `Running`, `Streaming` | retries exhausted, or non-retryable | `Failed` | orphan repair; `recoverable` = the log is consistent and the provider may return |
| `Failed{recoverable}` | `Resume` or a new `UserMessage` | `Running` | projection rebuilt from the log |
| `Done`, `Failed` | (terminal for the run) | `Idle` | the session is free |

Every transition is written to `.cue/space.sqlite` (`runs` table) before its side effects run. On app start, a run found in `Running` or `Streaming` goes through orphan repair and lands in `Failed{recoverable:true, reason:"app closed"}` with a **resume** action; a run in `AwaitingApproval` is restored exactly, card and all. Illegal transitions are a typed error in debug builds and a logged no-op in release; they never panic a worker.

### 10.1 abort and orphan repair

- **Visible in ≤ 250 ms, settled in ≤ 2 s.** `Abort` cancels the provider stream (HTTP drop for the native loop, `session/cancel` for ACP), sends MCP `notifications/cancelled` for in-flight calls, and gives each in-flight verb a 1.5 s deadline. Verbs are atomic (05 §1): each one either commits its diff or rolls back. There is no half-applied verb.
- **Orphan repair:** any `tool_use` in the log without a matching `tool_result` gets one, written by the harness from the verb's transaction record: `{"is_error": true, "aborted": true, "applied": false}` or `{"aborted": true, "applied": true, "diff": …}`. A partially streamed assistant message is closed with `stop_reason: "aborted"`. The next request is therefore always well-formed for every provider: no dangling `tool_use`, no unpaired ids, no session that refuses to continue.
- Repair is idempotent and runs on every load, so a crash in the middle of repair is repaired again.

## 11. the canonical log and the wire projection

Two different things, never mixed:

| | canonical log | wire projection |
|---|---|---|
| what | everything that happened, provider-neutral | what one provider is sent this turn |
| where | `.cue/space.sqlite` table `events`, append-only (WAL) | computed, cached by `(last_seq, policy_version, provider)` |
| mutation | never: no update, no delete | rebuilt freely; compaction lives here |
| shape | `{seq, run_id, ts, kind, payload, prev_hash}`; content blocks normalised (text, tool_use, tool_result, image_ref, gate, compaction, abort, error, provider_switch, run_state) | the provider's wire format (Anthropic messages, OpenAI chat, Gemini contents, ACP prompt) |

`project(log, policy, provider) → Vec<WireMessage>` is a **pure function**. The projection is ordered for prompt caching:

```
[ stable prefix ]  harness preamble · tool definitions (sorted, schema-stable) · style.cue body · beat header
                    byte-identical for the life of the session → cache breakpoint
[ summary ]        Tier-2 summary, present only after a Tier-2 compaction → cache breakpoint
[ turns ]          append-only between compactions
```

Rules that keep caches hot (Anthropic `cache_control`, OpenAI and DeepSeek prefix caching, Gemini implicit caching):
- Nothing volatile in the prefix: no timestamps, no run ids, no current storyboard. Live state reaches the model as tool results and notifications in the tail.
- Between compactions the projection only appends. Tier 1 rewrites history at one cut point, in batches (§13), so the prefix survives.
- **Provider switch** re-renders the same log for the new provider. The log never contains provider-specific blocks, so switching from Gemini to Claude is a re-projection, not a translation of a transcript.

## 12. tool execution (self-repairing)

Every verb call goes through one executor:

1. **Validate** the arguments against the verb's JSON Schema (generated from the Rust types, 05 §1). Invalid → no side effect, and a structured error: `{code:"E_ARGS", path:"/at/anchor", got:"chest", expected:["subject.chest","subject.head",…], did_you_mean:"subject.chest", hint:"anchors are track names, see look{beat, detail:\"tracks\"}"}`.
2. **Loop guard.** The same invalid call three times in a run → `E_REPEATED` with the last diagnosis and the instruction to change approach. The model can't spin.
3. **Execute** inside a transaction with a per-verb deadline (`look` 5 s, `place`/`tune` 3 s, `canvas` 10 s). Long work (`render`, `index`, `canvas{art}`) returns a job handle at once and reports through notifications; it never holds the run.
4. **Budget the result.** Each verb result is capped (default 2,000 tokens, per-verb overrides). Over the cap, the executor keeps the head (60% of the budget) and the tail (40%) by whole lines, writes the full output to `.cue/spill/<sha256>.<ext>`, and returns `{truncated:true, spill:"cue://space/<id>/spill/<sha>", bytes, lines, summary}`. The model reads any range with `look{spill, range}` (05). Frames are always URIs, never inline pixels.
5. **Append** the result to the log, emit `tool.result`, continue.

### approval gates (non-blocking)

A **gate** is a persisted question that suspends a run: `ask` in manual mode, ACP `session/request_permission`, destructive actions (deleting a space, exporting outside `exports/`, overwriting a committed taste patch), template merges (04 §6).

```rust
pub struct Gate { id: GateId, run: RunId, kind: GateKind, question: String, options: Vec<GateOption>,
                  created_seq: u64, resolved: Option<GateAnswer> }
```

- The run moves to `AwaitingApproval` and its worker is released. No task sleeps on a channel and no provider connection stays open while the user is away for hours.
- **Native loop:** the tool result is simply written when the gate resolves, and the next request goes out.
- **ACP agents:** the verb returns `{status:"awaiting_user", gate}` immediately; the harness preamble tells every agent to end its turn on that status. The answer arrives as the next `session/prompt`, a structured `gate.resolved` message. No MCP call stays open, so no client timeout can fire.
- Gates have no timeout, survive restarts and show as cards in chat and in the space (10).

## 13. two-tier compaction

Compaction changes only the projection. The canonical log is never edited.

- **Tier 1, micro-pruning** (projection > 60% of the model's context window). Old `tool_result` bodies, outside the last 2 turns and beyond the most recent 8 results, are replaced by stubs: `[pruned · look{beats} · 1.1k tokens · cue://space/<id>/spill/<sha>]`. `tool_use` blocks and ids stay, so pairing is never broken. Pruning happens at a single cut point and only when it saves ≥ 25% of the tail, so one cache miss buys many cheap turns.
- **Tier 2, structured handoff** (> 80% after Tier 1, a provider switch, or a session rebuild). The harness writes a summary from the documents, not from memory: goal, storyboard status, decisions taken (with beat ids), open findings, committed taste constraints, pending gates, jobs in flight, plus a ≤ 300-token intent note the model writes once. A fresh projection is `prefix + summary + the last 3 turns verbatim`. A `compaction{tier:2, from_seq, to_seq, summary}` event goes into the log.
- ACP agents compact their own context. cue's Tier 2 is what seeds a new ACP session after a provider switch or a failed session.

## 14. the event stream (backend → UI)

One typed stream per space (types frozen in Phase 1 and generated to TypeScript):

```ts
type CueEvent = { seq: number; space: SpaceId; run?: RunId } & (
  | { kind: "run.state"; state: RunState }
  | { kind: "msg.delta"; msg: MsgId; text: string } | { kind: "msg.done"; msg: MsgId }
  | { kind: "tool.start"; call: CallId; verb: Verb } | { kind: "tool.args_delta"; call: CallId; json: string }
  | { kind: "tool.result"; call: CallId; ok: boolean; summary: string; diff?: string; frame?: FrameURI; spill?: string }
  | { kind: "gate.open"; gate: Gate } | { kind: "gate.resolved"; gate: GateId; answer: GateAnswer }
  | { kind: "index.progress"; job: JobId; stage: number; pct: number } | { kind: "index.ready"; job: JobId }
  | { kind: "render.progress"; job: JobId; pct: number } | { kind: "critic.findings"; findings: Finding[] }
  | { kind: "user.commit"; commit: CommitId; lines: string[] }
  | { kind: "snapshot"; state: SpaceSnapshot }               // resume after a large gap
  | { kind: "error"; code: string; message: string })
```

- **Monotonic `seq`** per space, the canonical log's own sequence. A view subscribes with `subscribe(space, after_seq)` over a Tauri v2 `ipc::Channel`. The backend replays everything after `after_seq` from the log, then goes live. A gap over 5,000 events gets one `snapshot` and then the tail.
- The UI drops any event with `seq ≤ last_seen` and re-subscribes on a gap, so reloads, route switches and window sleeps never lose or duplicate a delta.
- Rendering behaviour (rAF coalescing, sticky-bottom scroll) is in 10 §3.

## 15. boundaries

- Providers own: the loop, the login, the model, the agent's own memory.
- cue owns: tools, documents, the index, rendering, the eyes cache, the UI.
- Nothing provider-specific ever appears in a template, a document or the index. Swapping Gemini for Claude changes who thinks, never what the space is.
