# Cue delivery log

## Current block · Public A–C, then live transitions and spatial passes

Resumed 2026-12-28 17:38 UTC. The earlier log lagged the working tree. Public entry points are `src/backend.ts` and `src/cli.ts`. `npm run build` passes. `npm test` 53 passed, one opt-in acoustic test (`CUE_TEST_SPEECH=1`), log `_test/runs/suite-start.log`. This proves components only.

- [x] A/B public observations below. Next improve motion during real-time review under load and avoid any unsupported branch silently accepting input.
- [x] C public client in `_test/runs/C-client/take-U2nkFu`. 72 operations passed, including retime, repeated-token ambiguity, pause evidence, ducking, restore, missing-vs-silent controls and mixed delivery. Continuous fractional splits preserve exact PCM digest `520634e7...`. A 0.005 ms source jump changes digest and reports the join. 64 decoded frames, 101702 AAC samples, zero drift, −14.8 LUFS, −4.4 dBFS true peak, 47.6 dB SDR and .995+ 20 ms correlation. Tracked client is `tests/acceptance/c-sound.ts`.
- [x] D/E real type transition and camera proof. `node --import tsx tests/picture-proof.ts D-letter` exported 78 frames with open letter coverage and re-export after width edit. Native stills show the O counter and final shaped copy. `tests/camera-proof.ts E-camera6` exported 540×960 desk views at frames 0/15/30/45. The 3D “Outside” layer depth-tests in front of the plate. Camera motion pulls the plate inward and the same public geometry query returns its projected box.
- [x] F fresh held-out film. `tests/heldout-proof.ts F-heldout` created a kitchen edit, delivered before.mp4 and after.mp4 from separate revisions, then changed copy, event peak and accent color in one request. Each is 120 frames, 4.000 s with 192000 PCM samples. FFprobe reports video and AAC from time zero. Muted native playback reports 120 decoded frames and visual strips show the longer title and changed accent. The browser review dropped 7–9 callbacks under full machine load while the encoded cadence stayed exact.
- [x] G–I and K evidence prepared. Vision commit `5826886` adds local OpenCV/MoGe camera, dense z/sigma/normals/validity and relative depth. Its real desk/park/kitchen/aerial run accepted dense samples, showed approach depth decreasing and returned explicit `calibration_required`, `constraint_conflict`, `fixed_conflict` and `pose_unsupported` refusals. Optics commits `f1acf16`, `8841d12`, docs `91a43b9` pass 10 WebGL tests and real desk evidence. A full receiver with 21% normal disagreement is refused, while split reconstruction recombines within 9.2e-5. Missing background/aperture support remains an explicit diagnostic. Backend attachment and pass export wiring are still open.

## Final verification after the spatial slice

- `npm run build` passes. `npm test` reports 58 passed and 1 intentionally skipped speech test. `node --import tsx --test tests/vision.test.ts` reports 2 passed. The depth negative controls run from the root cache and return the expected calibration, constraint and fixed-motion diagnostics.
- The public backend remains intentionally explicit about unsupported diagnostic passes. `render.passes` fails with `pass_unsupported` until a producer can supply an actual plane. It does not write a counterfeit Z, normal or validity image. Captured subject/depth/light preparation is public and pinned, but final picture attachment and pass export are still Phase 2 work.

## First moving picture · initial notes

Working on the backend from the reset commit 7736edf. No previous todo existed. Inputs remain read-only. Use the repository root for all commands. Runs live under `_test/runs/<gate>-<name>`. Only commit code, tests, replayable recipes, documentation and this record. Keep media, weights and credentials local.

- [x] Read plan and inspect the checkout. `npm ci --no-audit --no-fund` succeeded. Node 26.11.1, FFmpeg 9.0.1, Python 3.11, Chromium ANGLE on GTX 1050 Ti with EXT_color_buffer_float and 2/4/8 sample RGBA16F. The old renderer depends on removed project modules and rounded millisecond URLs. Retain ISO boxes, SPS audit, file identity, color and matrix kernels. Replace the deleted semantics with sample records.
- [x] `ffprobe -show_streams -show_packets` on the originals confirms signed kitchen rotation −90 and discard dependencies, studio 10-bit 4:2:2 unknown transfer and start PTS 500 for sound, and no audio in aerial. Separate worktrees for independent audio, shaping and vision preparation, sharing no mutable source files.
- [ ] Next resolve exact display indexes and validate GPU decode, color and output against FFmpeg. Render desk [3,8) with a vector and production sound. Carry the same plan through the CLI.
- [ ] B public transactions and reopen. C occurrence mapping and anchors. D shaped masks. E time and space. F full authored film and revision.
- [ ] G–L real observations, moving edges, depth, bounded tools, optics and resumed delivery on both films.

Only mark gates complete after evidence. The detailed pass and failure conditions are in proof.md.

## A · moving execution evidence, 2026-12-28

- Internal exercise `node --import tsx _test/runs/A-desk/kernel.ts movie` then the same command without `movie`. Desk 3–8 s, 1080×1920, 30 fps, rotating 12-ray vector. `_test/runs/A-desk/{desk.mp4,desk.wav,verification.json,seeks.json,moving.json}`. GPU reads native YUV planes, linear premultiplied RGBA16F, 4 samples, no display window. PNG readbacks at frames 0, 11, 82 and 149 matched the same continuous RGBA bytes exactly. Audio 240000 stereo samples, peak .920512, zero clipped, AAC track starts at zero and ends at 240000, measured peak −.742 dB. Full video decode 150, PTS drift zero.
- Preserved `bad-tags.mp4`. Color flags alone left SPS primaries and transfer at 2 and omitted nclx. Explicit filter metadata and x264 VUI fixed both. `check.png` includes signed kitchen rotation at 2740 and studio PTS 240 decoded as yuv422p10le. BT.709 transfer was an explicit test assumption for studio, no claim about camera log. Kitchen 206 packets, 8 discarded, 198 displayed. Exact lookups verified at 2760→2740, 2761, 2781, 2800, 2821.
- Native video tool handshake returned 401. Ran muted local headless playback at speed via `node --import tsx tests/playback.ts _test/runs/A-desk/desk.mp4`. The browser's movie document autoplay and rewind cost callbacks, so separate player startup from cadence measurement. Keep visual review and FFmpeg measurements independent.
- Next replace the temporary internal construction by the shared public evaluator. Gate A remains open until the public replay, rejection of untagged studio and output comparisons. Internal kernel is ignored evidence only.

## A/B · public replay and selective revision

- `node --import tsx tests/public-proof.ts B-native`, continued with `node --import tsx tests/public-proof.ts B-native revision`. The first draft attempted to address the *new* third word on a two-word base. The correct base selector is word[1]. See preserved base-selector-rejection.json. The corrected script replays on a fresh folder. All input requests and replies under `_test/runs/B-native/requests`.
- Revision 1 desk [3,8), real 1080×1920 AVC/BT.709, 150 pictures, 0 ticks drift. 240000 samples stereo PCM, peak .920512 and no clips. Decoded AAC peak −.714 dB, true peak −.7 dB. FFmpeg PSNR for frames 0/11/82/149 against PNG direct seeks 49.47/48.06/48.37/46.45 dB. Repeated revision 1 reused 5 of 5 chunks and PCM. `node --import tsx tests/playback.ts _test/runs/B-native/desk.mp4` ran muted 1× for 5.06 s, 150 total, player dropped 2 under load. Review strip and frame changes at 0.3 and 3.0 s. Browser timing is recorded separately from validated movie cadence. Video connector still returned 401. No raw audio returned.
- B revision 2 pinned at 19f, invalid word[88] rejected with HEAD and PNG digest intact. Corrected copy, highlight and peak published once as 3. CLI reopen showed the same highlighted word at index 2 and scale 1.09. Stale base 2 rejected. Restore 2 as 4 produced byte-identical PNG.
- `node --import tsx tests/precision-proof.ts A-native` verifies kitchen rotation −90, 206/8/198 declared/discarded/presented, and all five PTS checks from the public measure path. Upright kitchen.png at 2760/600 reads 2740. Untagged studio rejected with transfer_unknown, last good file present. Explicit test-only BT.709 transfer for studio.png at 7.5 s, 10-bit 4:2:2 PTS 240 with assumption returned. Visually compared both stills in B-native/crit.png.

