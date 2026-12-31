"""Recheck boundary color and reconstruct corroborated mixed gaps on a new pin."""
import json
import sys
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from boundary import audit, correspond
from common import Job, VisionFailure, emit
from edges import nearest_guides, separate, ownership
from transport import FlowProvider, Transport


@dataclass
class Observation:
    sample: dict
    frame: object
    rgb: np.ndarray
    rgba: np.ndarray
    confidence: np.ndarray
    validity: np.ndarray


def connected(a, b):
    """Identity was certified from the selection outwards, in either direction."""
    if not a or not b or not (a["visible"] and b["visible"]) or abs(a["displayID"]-b["displayID"]) != 1:
        return False
    for first, second in ((a, b), (b, a)):
        support = second.get("support", {})
        if (support.get("flow", {}).get("pts") == [first["pts"], second["pts"]] and
                support.get("subjectOverlap", 0) >= .60 and support.get("subjectSupport", 0) >= .20):
            return True
    return False


def norm(v):
    return np.linalg.norm(v, axis=1)


def witness(source, peer, pair, x, y):
    """Register on the provider's original analysis grid. Sample colors only
    at actual native pixels of the adjacent presentation, never interpolating
    a color through a gap or treating another mixed pixel as clean."""
    u, v, ok = correspond(source, pair, x, y)
    # A registered opaque peer is a direct foreground observation only.
    # Its background still needs an independent, visible interior nearby.
    matte = peer.rgba[:, :, 3].astype(np.float32)
    a = matte[v, u]
    ok &= (peer.validity[v, u] == np.where(a==1., 128, 255)) & (peer.confidence[v, u] >= 16)
    image = source.linear_at(peer.frame, u, v)
    guides = []
    for foreground in (True, False):
        gx, gy, near = nearest_guides(matte, u, v, foreground, max(20., 52.*min(source.size)/1080.))
        samples = source.linear_at(peer.frame, gx, gy)
        guide = np.median(samples, axis=1)
        # Check the eroded interiors *after* lookup as well. The native
        # nearest-side routine includes a narrow quantization tolerance.
        clean = (peer.validity[gy, gx] == (128 if foreground else 255)) & (matte[gy, gx] == int(foreground))
        clean &= (peer.confidence[gy, gx] >= 128) & (np.linalg.norm(samples-guide[:, None], axis=2) < .055)
        n = clean.sum(axis=1)
        # Nearest-side fallback can return a seed more than once. Only
        # accept a single coordinate when observing that exact interior.
        direct = clean & (gx == u[:, None]) & (gy == v[:, None])
        labels = gx+gy*source.size[0]
        distinct = np.max(np.where(clean, labels, -1), axis=1) > np.min(np.where(clean, labels, np.inf), axis=1)
        ok &= near & (distinct | direct.any(axis=1))
        guides.append((samples*clean[:, :, None]).sum(axis=1)/np.maximum(n[:, None], 1).astype(np.float32))
    fg, bg = guides
    ok &= norm(image-bg-a[:, None]*(fg-bg)) < .075
    return ok, a, fg, bg


def recover(image, prior, left, right):
    """Check the independent predictions *before* an exact reconstruction
    projection. Clamping out-of-gamut alpha would hide bright overshoots."""
    valid, a, f, b = left
    other, a2, f2, b2 = right
    fg, bg = (f+f2)*.5, (b+b2)*.5
    d = fg-bg
    contrast = norm(d)
    projected = ((image-bg)*d).sum(axis=1)/np.maximum(contrast**2, 1e-6)
    alpha = projected.astype(np.float16).astype(np.float32)
    residual = np.maximum(norm(image-b-alpha[:, None]*(f-b)), norm(image-b2-alpha[:, None]*(f2-b2)))
    good = valid & other & (norm(f-f2)<.08) & (norm(b-b2)<.08) & (contrast>.13)
    good &= (alpha>.005) & (alpha<.995) & (residual<.055) & (abs(alpha-prior)<.15)
    good &= (abs(alpha-a)<.20) & (abs(alpha-a2)<.20)
    ids = np.flatnonzero(good)
    coverage = alpha[ids, None]
    signed, front, back = separate(image[ids], coverage, fg[ids], bg[ids], .12, .12)
    bounded = (np.minimum(front, back)>=0).all(axis=1) & (np.maximum(front, back)<=1).all(axis=1)
    ids = ids[bounded]
    packet = np.column_stack([signed[bounded], coverage[bounded]]).astype(np.float16)
    return ids, packet, residual[ids]


def refine(job, flow, current, before, after):
    sample = current.sample
    rgba, validity = current.rgba, current.validity
    source = job.source
    try:
        peers = [(peer, Transport(current.rgb, peer.rgb, flow, pts=(sample["pts"], peer.sample["pts"])))
                 for peer in (before, after)]
    except VisionFailure as error:
        if error.info["error"] != "flow_gap":
            raise
        return sample
    # Do not feed any inferred endpoint or recovery back into another solve.
    rgba, validity = rgba.copy(), validity.copy()
    # A connected frame with no unsupported pixels has no temporal edge to
    # solve. Avoid rebuilding guides and auditing every such frame. Older
    # packets without the count remain conservative and are audited once.
    unsupported = current.sample.get("separation", {}).get("unsupported")
    changes = audit(source, current, peers, rgba, validity) if unsupported is None or unsupported > 0 else {}
    y, x = np.nonzero((current.validity == 0) & (current.confidence >= 16) &
                      (rgba[:, :, 3] > 0) & (rgba[:, :, 3] < 1))
    recovered, guide_error = 0, None
    if len(x):
        image = source.linear_at(current.frame, x, y)
        left, right = (witness(source, peer, pair, x, y) for peer, pair in peers)
        ids, packet, errors = recover(image, rgba[y, x, 3].astype(np.float32), left, right)
        if len(ids):
            rgba[y[ids], x[ids]] = packet
            validity[y[ids], x[ids]] = 255
            recovered, guide_error = len(ids), errors.max()
    if not (recovered or changes.get("refit")):
        return sample
    y, x = np.nonzero((rgba.view(np.uint64) != current.rgba.view(np.uint64))[:, :, 0] |
                      (validity != current.validity))
    image = source.linear_at(current.frame, x, y)
    packet = rgba[y, x].astype(np.float32)
    rgb, alpha = packet[:, :3], packet[:, 3:]
    fg = image*alpha + rgb
    bg = image*(1-alpha) - rgb
    error = np.max(np.abs(fg+bg-image))
    if not np.isfinite(error) or error>2e-6:
        raise VisionFailure("edge_reconstruction", "Revised colors failed to recombine", sample["pts"])
    _, _, stats, _ = cv.connectedComponentsWithStats(np.uint8(validity == 0), 8)
    separation = dict(sample["separation"], ownership=ownership(current.rgb, rgba),
                      unsupported=int(np.count_nonzero(validity == 0)),
                      opaque=int(np.count_nonzero(validity == 128)), gaps=stats[1:, :4].tolist())
    support = dict(sample["support"], temporalEdges=dict(
        pts=[before.sample["pts"], after.sample["pts"]], recovered=recovered,
        maxGuideError=guide_error, maxError=error, **changes))
    support["uncertain"] = separation["unsupported"]
    support.pop("uncertainBounds", None)
    if separation["unsupported"]:
        left, top, width, height = cv.boundingRect(np.uint8(validity == 0))
        w, h = source.size
        support["uncertainBounds"] = [left/w, top/h, (left+width)/w, (top+height)/h]
    i = sample["displayID"]
    planes = dict(sample["planes"], matte=job.write_plane("matte", i, rgba),
                  validity=job.write_plane("validity", i, validity, "u8"))
    return dict(sample, planes=planes, separation=separation, support=support)


def prepare(job):
    prior = job.request["previous"]
    records = {s["displayID"]:s for s in prior["samples"]}
    source = job.source
    provenance = prior["provenance"]
    flow = FlowProvider(job)
    grid = tuple(provenance["grid"])
    job.provenance.update({k:provenance[k] for k in
                           ("grid", "referencePTS", "seed", "positive", "negative", "edgeFormat", "transfer")})
    targets = {i for i in job.wanted if connected(records.get(i-1), records[i])
               and connected(records[i], records.get(i+1))}
    job.result = {i:records[i] for i in job.wanted}
    window = {}
    if targets:
        # Old observations may lack ownership on the unpaired endpoints.
        # Supply it while the same decoded image and native packet are live.
        visible = {i for i in job.wanted if records[i]["visible"]}
        for i, frame in source.walk(min(min(targets)-1, min(visible)), max(max(targets)+1, max(visible))):
            window.pop(i-3, None)
            if i not in visible and not targets.intersection((i-1, i+1)):
                continue
            sample = records[i]
            if frame.pts != sample["pts"]:
                raise VisionFailure("presentation_mismatch", "Temporal witness PTS changed", sample["pts"])
            def read(slot):
                return job.read_plane(sample["planes"][slot])
            window[i] = Observation(sample, frame, source.image(frame, grid), read("matte"),
                                    read("confidence")[:, :, 0], read("validity")[:, :, 0])
            if i-1 in targets:
                job.result[i-1] = refine(job, flow, window[i-1], window[i-2], window[i])
                job.progress("temporal_edges", i-min(targets), max(targets)-min(targets)+1)
            for index in (i-1, i):
                if index not in visible or index == i and index in targets:
                    continue
                result = job.result[index]
                if "ownership" not in result["separation"]:
                    obs = window[index]
                    split = dict(result["separation"], ownership=ownership(obs.rgb, obs.rgba))
                    job.result[index] = dict(result, separation=split)
    reports = [s["support"]["temporalEdges"] for s in job.result.values()
               if "temporalEdges" in s.get("support", {})]
    if not reports:
        raise VisionFailure("edge_observation", "No boundary had independent temporal support.",
                            dict(paired=len(targets), requested=len(job.wanted)),
                            "Prepare a prompted observation with visible neighbors on both sides.")
    unchanged = []
    for i in sorted(job.wanted):
        sample = job.result[i]
        if sample["visible"] and "temporalEdges" not in sample["support"]:
            if unchanged and unchanged[-1][1] == sample["pts"]:
                unchanged[-1][1] = source.end_pts(i)
            else:
                unchanged.append([sample["pts"], source.end_pts(i)])
    totals = {key:sum(d.get(key, 0) for d in reports) for key in ("recovered", "refit", "overRange", "strands")}
    job.provenance["temporalEdges"] = dict(version=2, parent=prior["digest"], key=prior["key"],
                                         paired=len(targets), changed=len(reports), spatialPTS=unchanged, **totals)
    job.finish(prior["method"], limitations=prior.get("limitations", []),
               confidence_source=provenance["confidenceSource"])


if __name__ == "__main__":
    cv.setNumThreads(2)
    cv.setRNGSeed(16491)
    try:
        prepare(Job(json.load(sys.stdin)))
    except VisionFailure as exc:
        emit(**exc.info)
        sys.exit(3)
