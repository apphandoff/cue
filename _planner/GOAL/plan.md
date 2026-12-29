# Cue · Backend execution plan

**Start here.** Build the editor an agent can call to turn a real speaking take into a designed, editable film. A short block of Cue specifies composition. A second request can change a single choice without asking for the other choices again. The output must hold up in motion, through a recut and after reopening the project.

The repository root is `C:\Users\hp\Music\Cue`. Use the six original files in `_test` as read-only input. Work on the backend in both phases. No application windows, panels, timeline, web client, agent harness or UI work. Headless Chromium may execute GPU commands. A future client must use the same backend calls as the terminal.

## Operating instructions

1. Read this file and the current block of [todo.md](todo.md). Open only the linked specification for the problem in front of you. Each owns one contract. All information needed for implementation is in this directory and the source tree.
2. Work through the active phase continuously. A proof is a checkpoint inside the assignment. The phase ends only at its exit gate. Keep the progress record, actual commands, artifacts and unresolved findings current so a fresh context can resume immediately.
3. Fix the earliest incorrect representation when output breaks. Preserve the failing interval. Alternative internals are welcome when they satisfy the same observable guarantees and solve a demonstrated problem. Record the reason and before/after evidence in the relevant checklist entry.
4. Parallelize independent work when useful. One owner for each mutable contract. Publish changes as coherent, working slices. Do not stage input videos, generated runs, secrets or model weights. This checkout does not currently ignore every one of those paths.

## The product in one request

This is valid Phase 1 input after registering the desk take and a display font. The first title is an exact design decision. The second edit changes the timing of a family of properties without replacing its curves.

```cue
talk = footage("desk", src=[3s,13s])
hit = event(talk.start + 12f, peak=7f, release=18f)
title = compose.text("One decision", font="display", width=816px,
                     pos=[540px,245px], at=hit.start, until=talk.end)
couple(hit) {
  size = drive(title.scale, [(0f,.64),(on_peak,1.17),(13f,.96),(on_release,1)])
  sharp = drive(title.blur, [(0f,21px),(on_peak,5px),(on_release,0px)], offset=60ms)
  lift = drive(title.pos.y, [(0f,34px),(on_peak,-9px),(on_release,0px)], mode="add")
}
```

```cue
change: hit.peak = 9f
change: title.word[1].fill = "#F4BD44"
```

Replace the event's `at` with a real token from the take. Cut material ahead of it. Place the same design inside a perspective shot. Every one of those operations uses the same object and driver identities. Phase 2 can put the title behind a hand, attach it to a physical surface or emit it from a custom tool without introducing a new title type.

## One execution path

```text
Cue block + base revision  →  parse, resolve, validate  →  immutable project revision
                                            │                      │
                            requested evidence only       sample project at t
                                            ↓                      ↓
source PTS / audio samples  →  pinned artifacts   →  evaluated picture + audio plans
                                                              ↓
                                   decode → draw / mix → frame, audio range or MP4
```

The agent owns taste, asset choice, placement and timing. Cue owns measurements and repeatable execution. A source observation belongs to the asset. A trim belongs to an occurrence. A design belongs to editable objects and relationships. A rendered pixel belongs to an evaluated instant. Persist these distinctions.

**Invariants that protect the ceiling**

- One typed property address works for an object, subpart, effect, camera, light, relation, collection member or exposed input. No independent animation system per object kind.
- Source PTS, project time, word identity and audio sample position survive every boundary. No rounded milliseconds as identity. No model work during rendering.
- Geometry keeps its local basis, per-instance identity, homogeneous transform, depth and coverage until the consuming pass. A plate is an explicit creative decision. Never reduce an entire scene to a list of flattened images.
- One shared measurement and evaluation path serves queries, stills, seeks, shutter samples and exports. One saved graph is authoritative. User-visible substitutions require a named authored choice.
- Import inspects metadata. Queries are read-only. The editor never chooses a layout, the best frame, a style or an edit on the agent's behalf. Do not extract motion from an edited reference.

## Phase 1 · Deliver a complete editor for authored pictures and sound

Work in this dependency order. Carry a living edit through every step. Run the named gates in [proof.md](proof.md) as soon as the behavior exists.

| Work | What to deliver | Open when building |
|---|---|---|
| P1.1 · First moving picture | Extract the surviving execution kernels. Drive a trim, transformed graphic and real production audio from evaluated samples. Export the first moving passage. | [execution.md](execution.md), gate A |
| P1.2 · Public editing path | Make that passage entirely from Cue through the importable API and CLI. Persist, reopen, revise atomically and explain a value. Remove the provisional construction path. | [backend.md](backend.md), [project.md](project.md), gate B |
| P1.3 · Editorial time | Recut, slip, split, retime and mix. Align speech on request. Retain exact word, pause and transient bindings across changes. | [time.md](time.md), gate C |
| P1.4 · Picture | Build addressable shaped type, vector and media content, geometry queries, coverage, still and moving masks, compositing, transitions and effects. | [picture.md](picture.md), gate D |
| P1.5 · Movement and space | Drive all compatible properties, including effects and camera. Film actual meshes and live nested pictures. Integrate motion over the shutter. | [motion.md](motion.md), gate E |
| P1.6 · Finish a film | Revise and deliver a fresh multi-take sequence using only public calls. Correct timing, audio, geometry, render and export discrepancies at their source. | [proof.md](proof.md), gate F |

**Phase 1 exit.** The editor alone handles the complete authored composition, sound and revision workload. A new process can inspect an existing edit, change the word that triggers a move, replace one piece of artwork, move the camera and export without touching code. Save the project, source block, patch history, rendered before/after pair and evidence. A flat title demo or isolated graphics benchmark cannot close this phase.

## Phase 2 · Make the design interact with the photographed world

Continue directly on the saved Phase 1 project and the same public interfaces. No replacement project format.

| Work | What to deliver | Open when building |
|---|---|---|
| P2.1 · Placement | Track a person, face, hand and arbitrary patch. Separate following, reframing and surface attachment. Solve real planar and deforming surfaces. | [tracking.md](tracking.md), gate G |
| P2.2 · Edges | Isolate the actual subject. Reconstruct two edge colors. Prove moving hair, fingers, glasses and independent occluders. | [tracking.md](tracking.md), gate H |
| P2.3 · Shared space | Solve real camera support and relative depth. Preserve body motion while removing drift. Prove a sloping card crossing before elaborate art direction. | [depth.md](depth.md), [optics.md](optics.md) §1, gate I |
| P2.4 · New behaviors | Distribute live collections. Connect fields to properties. Define, reuse, override and upgrade bounded project tools. Apply them to the working depth shot. | [tools.md](tools.md), gate J |
| P2.5 · Integration | Light and refocus real and authored surfaces in one basis. Handle motion, unknown visibility and true scale requirements explicitly. | [optics.md](optics.md), gate K |
| P2.6 · Delivery | Finish diagnostics, dependency-local preparation, cancellation, repeatable seeking, revision recovery and complete render acceptance across all six originals. | [backend.md](backend.md), [proof.md](proof.md), gate L |

**Phase 2 exit.** A client can discover capabilities, register media, author, prepare, query, revise, diagnose, resume and deliver through the public backend alone. Every claimed operation has positive evidence and an honest unsupported case. Run an unrelated design after the first one. A reference-specific path, a hidden manual fix or a pending dependency is unfinished work.
