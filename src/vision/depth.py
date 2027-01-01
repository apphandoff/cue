"""Reference-scaled relative optical depth from the FP32 Depth Anything V2 Small model."""
import hashlib

import cv2 as cv
import numpy as np
import onnxruntime as ort

from common import VisionFailure


def network(path, grid, directml):
    options = ort.SessionOptions()
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    # Fixed patch dimensions allow DirectML to compile the graph once per clip.
    for name, size in zip(("batch_size", "width", "height"), (1, *grid)):
        options.add_free_dimension_override_by_name(name, size)
    if directml:
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        provider = "DmlExecutionProvider"
        settings = {"device_filter": "gpu", "performance_preference": "high_performance"}
    else:
        provider, settings = "CPUExecutionProvider", {}
    if provider not in ort.get_available_providers():
        raise VisionFailure("vision_provider_unavailable", "Depth execution provider unavailable", provider)
    session = ort.InferenceSession(path, options, providers=[(provider, settings)])
    session.disable_fallback()
    if session.get_providers()[0] != provider:
        raise VisionFailure("vision_provider_unavailable", "Depth execution provider could not start", provider)
    return session, provider


def stabilize(previous, gray, current, xy, dt):
    """Warp prior inverse depth only across consistent motion and appearance.
    Local image expansion predicts increasing disparity, preserving approach."""
    last, disparity = previous
    flow = cv.calcOpticalFlowFarneback(gray, last, None, .5, 3, 13, 2, 5, 1.1, 0)
    back = cv.calcOpticalFlowFarneback(last, gray, None, .5, 3, 13, 2, 5, 1.1, 0)
    coords = xy + flow

    def warp(img):
        return cv.remap(img, coords, None, cv.INTER_LINEAR)

    # A zoom s maps current pixels back to a patch of area 1/s^2.
    grad = cv.GaussianBlur(flow, (0, 0), 4)
    du = cv.Sobel(grad, cv.CV_32F, 1, 0, scale=1/8)
    dv = cv.Sobel(grad, cv.CV_32F, 0, 1, scale=1/8)
    area = (1 + du[:,:,0]) * (1 + dv[:,:,1]) - du[:,:,1] * dv[:,:,0]
    prediction = warp(disparity) / np.sqrt(np.maximum(.01, area))
    use = (np.sum((flow + warp(back))**2, axis=2) < 1) & (cv.absdiff(warp(last), gray) < 18)
    use &= (area > .8) & (area < 1.25) & (np.abs(prediction-current) < .2 * current)
    weight = np.float32(np.exp(-dt / .08))
    return np.where(use, current + weight*(prediction-current), current)


def prepare(job):
    req, source = job.request, job.source
    grid = tuple(max(14, round(d/14)*14) for d in source.grid(longest=294))
    model, device = network(job.models["depth"], grid, req.get("directml"))
    region = req.get("region", [.25, .25, .5, .5])
    w,h = grid
    xy = np.indices((h,w), np.float32)[::-1].transpose(1,2,0)
    mean = np.float32([.485,.456,.406])
    std = np.float32([.229,.224,.225])

    def predict(rgb):
        tensor = (rgb / np.float32(255) - mean) / std
        disparity = model.run(["predicted_depth"], {
            "pixel_values": np.ascontiguousarray(tensor.transpose(2,0,1)[None])
        })[0][0]
        if not np.isfinite(disparity).all() or not np.any(disparity>0):
            raise VisionFailure("depth_invalid", "No finite depth prediction")
        return disparity

    def convert(frame):
        return source.image(frame, grid)

    # Pin the gauge to a single source PTS even for independently prepared ranges.
    start, end = job.samples[0]["displayID"], job.samples[-1]["displayID"]
    frames = source.walk(start, end, convert)
    if job.ref == start:
        _, reference = next(frames)
    else:
        _, reference = next(source.walk(job.ref, job.ref, convert))
    ref = predict(reference)
    x,y,rw,rh = region
    patch = ref[int(y*h):round((y+rh)*h), int(x*w):round((x+rw)*w)]
    support = patch[patch>0]
    if not support.size:
        raise VisionFailure("depth_reference", "Reference region lacks depth support", region)
    scale = float(np.median(support))
    basis = (req["source"]["digest"], source.stream, req["ref"], region, grid, device)
    job.provenance.update(grid=grid, device=device, precision="float32", mode="relative",
                          basisID=hashlib.sha256(repr(basis).encode()).hexdigest(),
                          poseSupport="view", region=region, referencePTS=req["ref"],
                          scaleSource="reference region median disparity", referenceInverseDepth=scale,
                          temporal="bidirectional flow with local scale compensation", farLimit=100)
    previous = None
    for i in range(start, end+1):
        rgb = reference if i == start == job.ref else next(frames)[1]
        current = ref if i == job.ref else predict(rgb)
        gray = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
        if previous is not None and i != job.ref:
            current = stabilize(previous, gray, current, xy, source.seconds(i)-source.seconds(i-1))
        previous = gray, current
        if i in job.wanted:
            # Model output is inverse relative depth. Zero is an unbounded far
            # surface, never a foreground occluder or a new normalization point.
            confidence = np.mean(current > scale*.01)
            if not confidence:
                raise VisionFailure("depth_invalid", "No finite surface within the relative depth range", source.pts[i])
            z = scale / np.maximum(current, np.float32(scale*.01))
            job.result[i] = dict(visible=True, confidence=confidence,
                                 planes=dict(z=job.write_plane(i,z,"z")))
        job.progress("depth", i-start+1, end-start+1)
    job.finish("depth-anything-v2-small", confidence_source="Fraction of pixels closer than the far limit",
               limitations=["Relative view only. No metric calibration or measured world pose.",
                            "Far disparity saturates at Z=100 relative units."])
