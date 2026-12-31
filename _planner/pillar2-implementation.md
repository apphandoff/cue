# Pillar 2 implementation lock

Use the existing `src/vision/depth.py` output. Do not invent another depth solver.

## Required end-to-end slice

A `reconstruct` evidence node must be a real graph node that can be prepared over a bounded source interval. Its prepared samples carry authenticated native-grid `z`, `sigma`, `validity`, `normal`, `raw`, `K`, optional `T`, `basisID`, calibration tier, and source/display identity. `prepare` must verify all plane digests before publication and return typed `depth_missing`, `depth_stale`, `depth_invalid`, `basis_conflict`, or `depth_ambiguous` before GPU allocation.

A group with `mode: "unbound"` and `depth: "scene-id"` must retain child geometry in world coordinates. At render time, each child vertex reaches camera space through the one agreed transform `G^-1 * C`. Do not flatten the group into a 2D plate or merely sort its children.

The renderer must receive a depth basis in the frame plan and sample native depth in the same source projection used by the photographed video. For every synthetic fragment, compare positive optical Z to native Z and sigma. Outside valid support, fail or use an explicit unsupported diagnostic. Within `abs(zSynthetic-zNative) <= max(2*sigma, .02*zNative)`, blend ownership continuously by normalized signed distance. Outside the band, the nearer surface owns the pixel. This must be per-fragment, not a whole-card mask.

## Slice proof

Use a fresh project on `_test/sample video to edit (3).mp4`, source interval 10.0–11.0s, one PNG at 10.5s and a second at 10.533s. Put one translucent unbound rectangle through the speaker at two world depths so the crossing changes frontmost ownership between the two frames. Inspect an enlarged crop. The crop must show a continuous partial crossing with the speaker visible both in front and behind, without a flat sticker edge. Corrupt or remove the depth blob and prove the same request rejects before GPU allocation.

If any one of graph, prepare, frame plan, projection, shader, failure path, and real crop is absent, revert the slice and report the missing law. Do not leave schema-only plumbing.