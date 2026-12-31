# Pillar 2 design receipt

This receipt defines the smallest truthful shared depth path. It is a design
only. No graph schema, renderer, or test code is changed by this receipt.

## Shared source-time packet

Depth is prepared on demand for the exact oriented source presentations consumed
by a frame plan. The packet is content-addressed and authenticated by the
original source digest, stream index, source time base, presentation PTS and
display ID for every sample.

Each sample carries the following native-grid fields.

- `Z` is positive optical camera Z in the packet's declared gauge.
- `sigma` is the propagated 1-sigma depth uncertainty in the same units.
- `validity` marks measured or reconstructed pixels. Zero is an unknown gap.
- `normal` and the optional foreground/background Z fields remain in the same
  source basis when a subject matte provides the split.
- `K`, distortion identity and the source orientation bind pixel coordinates to
  the camera ray.
- `T` is the measured world-to-camera transform for that PTS when camera motion
  is supported. A fixed or view-relative solve states its narrower calibration
  tier explicitly.

The packet records `basisID`, provider and model/kernel digests, calibration
tier (`relative` or independently calibrated `metric`), units, pose support,
validity statistics and held-out reprojection error. Relative learned depth is
never presented as metric scale. A packet is reusable only when all source,
PTS, basis and kernel digests match.

## Unbound render law

An unbound group retains authored world geometry through the consuming camera.
For group world transform `G` and camera world transform `C`, vertices are
evaluated in group-camera space with `G^-1 * C`. The transform is applied once.
The renderer does not flatten the group to a 2D plate before visibility is
resolved.

Every synthetic fragment keeps premultiplied color, coverage, stable member ID
and positive optical Z in the same camera basis as the packet. Native `Z`,
`sigma` and `validity` are sampled at the fragment's source-space projection.
The fragment may cross the photographed subject only where native validity is
nonzero and

`abs(Z_synthetic - Z_native) <= max(2 * sigma_native, 0.02 * Z_native)`.

Inside that soft uncertainty band ownership is blended continuously by the
normalized signed difference. Outside the band the nearer fragment wins. A
zero-validity sample, missing transform, mismatched basis, or unresolved
crossing is unknown and blocks publication with a typed failure. No ordinal
depth or flat reorder can satisfy this rule.

## Collection identity

Collections store ordered stable slot keys and references to existing members.
Distribution owns placement parameters and emits per-member transforms without
baking them into the member graph. A revision changes a slot's content or the
distribution relation by key. It never retargets by array position, so reorder,
insert and delete preserve unrelated member identity and cached depth work.

## Falsifiable real-frame gate

Use a fresh project and the unused desk interval `10.0s–11.0s` from
`_test/sample video to edit (3).mp4`. Prepare one reconstruct packet only for
the exact source presentations needed by a single PNG frame at `10.5s`, using
the existing source-time ingest and no prior project graph.

Author two translucent unbound surfaces under one camera. Their projected
footprints must overlap by at least 10% of the smaller surface. One surface must
cross the other in authored depth at the sampled frame. The gate passes only if

1. the manifest and every packet plane digest verify against the source and
   requested PTS,
2. `Z`, `sigma` and `validity` are finite on the overlap,
3. at least one contiguous pixel column changes frontmost member ownership
   across two sampled times around `10.5s`,
4. the PNG crops show both surfaces on both sides of the crossing with no flat
   plate ordering, and
5. removing or corrupting the packet makes the same render fail before GPU
   allocation.

The required typed failures are `depth_missing` for absent coverage,
`depth_stale` for digest or source mismatch, `depth_invalid` for nonfinite or
zero-validity support, `basis_conflict` for incompatible K/T or calibration,
and `depth_ambiguous` when the uncertainty band cannot establish ownership.
