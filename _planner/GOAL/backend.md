# Public backend · From request to delivery

Owns the interface of the finished editor. The calls below are targets to implement. The stripped repository has no working Cue CLI. Keep one importable TypeScript entry point, `src/backend.ts`, and one thin transport, `src/cli.ts`. Both phases extend this surface.

## 1. One client contract

Export `execute(projectDir, request, {signal?, onProgress?}) → Promise<Reply>`. The project directory resolves to one persisted edit. Use Node ESM, the existing TypeScript toolchain and a package script `"cue": "tsx src/cli.ts"`. No server or persistent daemon required. Allow an in-process client to reuse decoded resources without making process lifetime part of project state.

From the repository root on Windows, a caller can run the following once the command exists.

```powershell
$project = Join-Path $PWD '_test\runs\desk\edit'
$requests = Join-Path $PWD '_test\runs\desk\requests'
npm run --silent cue -- --project $project --request (Join-Path $requests '01-create.json')
npm run --silent cue -- --project $project --request (Join-Path $requests '02-edit.json')
npm run --silent cue -- --project $project --request (Join-Path $requests '03-render.json')
```

Accept a single UTF-8 JSON object in the request file or on stdin when `--request -` is used. Exactly one JSON reply on stdout. Progress and human diagnostics on stderr. Exit 0 for accepted operations including explicitly pending jobs, 2 for invalid intent, 3 for missing evidence or unavailable capability, 4 for execution failure, 5 for revision conflict, 130 for cancellation. No binary media, environment values or transcripts in logs. Return artifact paths.

These three requests are independent files in order. Relative input, block and output paths resolve against the invocation root, which the library receives as `request.root` or defaults to process cwd. Normalize before storage. Use the installed, pinned font resource named by the supplied package mapping. A real client can point to its own font file.

```json
{
  "op":"create",
  "format":{"size":[1080,1920],"fps":[30,1],"range":["0s","10s"],"audioHz":48000,
            "primaries":"bt709","transfer":"bt709","seed":41},
  "assets":{"desk":{"path":"_test/sample video to edit (3).mp4"},
            "display":{"fontPackage":"@fontsource/anton","weight":400,"style":"normal","subset":"latin"}},
  "font":"display"
}
```
```json
{"op":"apply","base":0,"cue":"talk = footage(\"desk\", src=[3s,13s])\nhead = compose.text(\"A different cut\", width=810px, pos=[540px,240px])"}
```
```json
{"op":"render","rev":1,"kind":"mp4","out":"_test/runs/desk/first.mp4"}
```

The first request produces revision 0. A second create never overwrites a project. The example needs no analysis. The master-plan block can replace the second request via `file`. Use `{"op":"apply","base":1,"cue":"change: head.fill = \"#ED6734\""}` for one revision of the example. An attempt to use the same base again must leave the accepted edit intact.

## 2. Complete operation set

| `op` | Inputs and result |
|---|---|
| `capabilities` | No project needed. Return version, each supported constructor, fields, units, defaults, readable outputs, phase implemented, resource prerequisites and availability. Missing hardware or credentials are states. Never probe by launching paid jobs. |
| `create` | As above. Probe metadata, validate pinned fonts, bind immutable asset identities and initialize a finite project. Default background opaque black. Empty assets allowed. |
| `register` | `base,assets` using the same descriptor map. Add stable aliases, never replace a digest behind an existing alias. A new source gets a new alias. Missing files can be relinked by verified identical digest. |
| `apply` | `base` plus exactly one of `cue`, `file` or canonical `patch`. Return revision, changed addresses, affected time ranges and objects, preserved evidence, missing dependencies and warnings. A transaction may contain new bindings and edits together. |
| `prepare` | `base, targets:[ID], range?, allowRemote:[]`. Resolve the dependency closure. Accept `"speech"` and `"vision"` only when authorized for those sources. Return job IDs, requested source ranges and required evidence. Cached work may complete immediately. |
| `status` | `job` returns stage, progress in completed samples or chunks, provider receipt without secrets, missing support and result digests. Jobs survive process exit. |
| `resume` | `job,base` queries or continues a submitted job and attaches verified results to the current compatible revision. Idempotent. Never start a duplicate paid job because the client restarted. |
| `cancel` | `job` cancels local work, requests remote cancellation where available, reports actual remote state and prevents future automatic publication. An AbortSignal or Ctrl+C also stops local rendering and cleans partial outputs. |
| `inspect` | `rev?,id?,range?,cursor?,limit?`. No ID lists the project roots, assets, duration, pending work and next cursor. An ID returns node, authored fields, drivers, dependents, slots, parts, effective overrides and evidence. For a speech request include paged tokens, sample times and confidence. Default limit 50. |
| `measure` | `rev?,expr,at` evaluates a typed value query such as `box(head.word[1])` or `project(cam,point,t)` at a project instant. Include units, basis, source sample and visibility bounds. Read-only expression grammar, no constructors. |
| `explain` | `rev?,path,at` traces one value from authored default to explicit overrides, driver keys, time mapping, linked samples, transforms and final value. Include the shortest writable paths. Expose masking by other drivers. |
| `render` | `rev,kind,out` plus `at` for `png`, optional half-open `range` for `wav` or `mp4`. Include exact sample times, selected streams, digests, output stats and diagnostic IDs. Optional `passes` writes named diagnostic planes beside output. Support `id, coverage, alpha, Z, validity, normals, visibility, coc` as their producers ship. |
| `restore` | `base,fromRev` creates a new revision equal to a previous snapshot. Preserve history, digests and provenance. Never rewrite an existing revision. |

Time fields accept Cue time expressions in strings or exact rational pairs in seconds. Resolve relative expressions against the named snapshot. Omitted `rev` on queries reads HEAD once. Query errors identify missing data without triggering preparation or changing HEAD. `inspect` can always describe an unresolved binding.

## 3. Preparation, publication and recovery

An authored block can request a word that has never been transcribed. Parse and type-check the entire block, including the occurrence and source range. Store a symbolic request and mark only the dependent nodes pending. Unknown spelling matches cannot be established until evidence arrives. Pending time must never become zero.

```text
apply(base=r)    → revision r+1, pending request IDs
prepare(base=r+1, targets=[...]) → existing bindings or job receipt
resume(job, base=current)        → pending | verified evidence + binding revision
inspect(rev=...)                 → resolved token IDs or exact repair diagnostics
render(rev=...)                  → artifact or refusal scoped to requested interval
```

Local synchronous preparation can bind in its own immediate revision and return that number. Submission records live outside authored intent. Bind results atomically after checking source digest, stream, prompts, model settings, shot basis and actual interval. If HEAD advanced, publish against the supplied fresh base only when the request fingerprint still matches. An irrelevant color change is safe. An identity change is stale. Keep usable chunks under their digest and report the conflict. A retry that finds the exact bound result is a no-op. Never mutate a pinned render.

A CLI job may persist a provider run ID and use `resume` for subsequent steps. No background web service. Keep original media local by default. Send only permitted windows and necessary context. Read secrets from the process environment at the boundary, never from the project language. Do not ship an environment file or credentials with a job.

## 4. Failure is a typed backend result

Every reply includes `{ok,op,rev,state,result,diagnostics}`. States are `ready, pending, partial, rejected, failed, cancelled`. A request can successfully report a partial artifact. A deliverable with missing required samples cannot succeed. Each diagnostic has a stable code, severity, message, owning node, writable address or request ID, source span if authored, affected project interval, actual source PTS interval and time base when applicable, optional UV region, observations, required condition and concrete repair. Omit inapplicable fields. Never hide errors in a log-only path.

```json
{
  "code":"order_uncertain","severity":"error","node":"cross","address":"ring.rz",
  "message":"The near edge cannot be separated from the hand over this interval.",
  "source":{"asset":"desk","ticks":[690000,694000],"timeBase":[1,30000]},
  "project":[[23,1],[347,15]],"uv":[0.29,0.36,0.56,0.71],
  "observed":{"gap":0.012,"twoSigma":0.046,"unit":"u"},
  "required":{"band":0.035},"repair":"Increase the authored separation or constrain the hand depth."
}
```

Example assumes an untrimmed desk occurrence. Group adjacent identical failures so one defect yields a usable interval. Return the root cause before consequential missing values. Diagnose compile errors before publishing a revision, resource failures before exporting a dependent range, and runtime failures before renaming an output. Preserve the last good project and file. Progress events include `requestId, stage, completed, total?, unit, cancellable`. No dependency on a window or an interactive console.
