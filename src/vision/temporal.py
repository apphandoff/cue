"""Revisit only unsupported mixed pixels of a verified prompted observation."""
import json
import sys
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from common import Job, VisionFailure, emit
from edges import nearest_guides, separate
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


def witness(source, flow, current, peer, x, y):
    """Register on the provider's original analysis grid. Sample colors only
    at actual native pixels of the adjacent presentation, never interpolating
    a color through a gap or treating another mixed pixel as clean."""
    pair = Transport(current.rgb, peer.rgb, flow, pts=(current.sample["pts"], peer.sample["pts"]))
    scale = pair.full / source.size
    xy, ok = pair.prompts((np.column_stack([x, y])+.5)*scale)
    u, v = np.clip(np.floor(xy/scale).astype(int), 0, np.array(source.size)-1).T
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
    y, x = np.nonzero((validity == 0) & (current.confidence >= 16) &
                      (rgba[:, :, 3] > 0) & (rgba[:, :, 3] < 1))
    if not len(x):
        return sample
    source = job.source
    image = source.linear_at(current.frame, x, y)
    try:
        left, right = (witness(source, flow, current, peer, x, y) for peer in (before, after))
    except VisionFailure as error:
        if error.info["error"] != "flow_gap":
            raise
        return sample
    ids, packet, errors = recover(image, rgba[y, x, 3].astype(np.float32), left, right)
    if not len(ids):
        return sample
    # Old planes remain immutable even inside this worker. A recovery must
    # never be used as evidence for a recovery in a subsequent presentation.
    rgba, validity = rgba.copy(), validity.copy()
    rgba[y[ids], x[ids]] = packet
    validity[y[ids], x[ids]] = 255
    rgb, alpha = packet[:, :3].astype(np.float32), packet[:, 3:].astype(np.float32)
    fg = image[ids]*alpha + rgb
    bg = image[ids]*(1-alpha) - rgb
    error = np.max(np.abs(fg+bg-image[ids]))
    if not np.isfinite(error) or error>2e-6:
        raise VisionFailure("edge_reconstruction", "Recovered colors failed to recombine", sample["pts"])
    _, _, stats, _ = cv.connectedComponentsWithStats(np.uint8(validity == 0), 8)
    separation = dict(sample["separation"], unsupported=int(np.count_nonzero(validity == 0)),
                      gaps=stats[1:, :4].tolist())
    support = dict(sample["support"], temporalEdges=dict(
        pts=[before.sample["pts"], after.sample["pts"]], recovered=len(ids),
        maxGuideError=errors.max(), maxError=error))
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
               and connected(records[i], records.get(i+1)) and records[i]["separation"]["unsupported"]}
    job.result = {i:records[i] for i in job.wanted}
    window = {}
    if targets:
        for i, frame in source.walk(min(targets)-1, max(targets)+1):
            window.pop(i-3, None)
            if not targets.intersection((i-1, i, i+1)):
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
    recovered = sum(sample.get("support", {}).get("temporalEdges", {}).get("recovered", 0)
                    for sample in job.result.values())
    job.provenance["temporalEdges"] = dict(version=1, parent=prior["digest"], key=prior["key"], recovered=recovered)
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
