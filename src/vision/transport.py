"""Bidirectional transport between two upright, uncropped source presentations.

All input locations are pixel centers at (x+.5, y+.5). The learned model and
DIS predict XY displacements on an analysis grid. Each consumer gets landing
and reverse-agreement validity in its own raster, never extrapolated colors.
"""
import json
from pathlib import Path

import cv2 as cv
import numpy as np

from common import VisionFailure


def resize(a, size):
    return cv.resize(a, tuple(size), interpolation=cv.INTER_AREA if size[0] < a.shape[1] else cv.INTER_LINEAR)


class FlowProvider:
    """One pinned estimator per preparation job. DIS is always an explicit choice."""
    max_roundtrip = 1.5  # reference pixels at a short side of 1080
    max_appearance = 25.5  # code values, after bounded exposure compensation
    minimum_support = 0.12

    def __init__(self, job=None, *, provider=None, model_dir=None):
        self.name = job.request.get("flow", "neuflow-v2") if job is not None else provider or "neuflow-v2"
        if self.name == "neuflow-v2":
            entry = json.loads(Path(__file__).with_name("flow_models.json").read_text("utf8"))["neuflow"]
            path = job.models.get("neuflow") if job is not None else Path(model_dir or ".models/vision") / entry["name"]
            if not path or not Path(path).is_file():
                raise VisionFailure("model_missing", "NeuFlow v2 checkpoint is unavailable", entry["name"],
                                    "Install the pinned NeuFlow checkpoint or explicitly select flow=dis.")
            try:
                import torch
                from flow_neuflow import NeuFlow
                self.model = NeuFlow(path, entry["sha256"])
            except ImportError as e:
                raise VisionFailure("vision_runtime_missing", "NeuFlow v2 needs CPU PyTorch", str(e)) from e
            except (RuntimeError, OSError, KeyError) as e:
                raise VisionFailure("model_invalid", "Unable to load the verified NeuFlow model", str(e)) from e
            details = dict(model=entry["name"], sha256=entry["sha256"], runtime="torch", version=torch.__version__,
                           iterations=list(self.model.iterations), maxLongSide=400, input="BGR/255")
        elif self.name == "dis":
            self.model = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
            self.model.setUseSpatialPropagation(True)
            details = dict(model="DIS medium", runtime="opencv", version=cv.__version__, maxLongSide=960, input="gray8")
        else:
            raise VisionFailure("vision_provider_unavailable", "Choose neuflow-v2 or dis for flow", self.name)
        self.info = dict(provider=self.name, device="cpu", precision="float32", bidirectional=True,
                         maxRoundtripAt1080=self.max_roundtrip, maxLumaError=self.max_appearance,
                         minimumSupport=self.minimum_support, **details)
        if job is not None:
            job.provenance["flow"] = self.info

    def estimate(self, first, second):
        h, w = first.shape[:2]
        scale = min(1., self.info["maxLongSide"] / max(w, h))
        unit = 16 if self.name == "neuflow-v2" else 1
        size = tuple(unit * round(side * scale / unit) for side in (w, h))
        if min(size) < 32:
            raise VisionFailure("flow_extent", "The analysis grid has too few pixels for flow", size)
        a, b = resize(first, size), resize(second, size)
        try:
            if self.name == "neuflow-v2":
                return self.model.predict(a, b)
            if a.ndim == 3:
                a, b = (cv.cvtColor(image, cv.COLOR_RGB2GRAY) for image in (a, b))
            return self.model.calc(a, b, None), self.model.calc(b, a, None)
        except (cv.error, RuntimeError, ValueError) as e:
            raise VisionFailure("flow_failed", "The selected flow provider failed",
                                dict(provider=self.name, detail=str(e))) from e


class Transport:
    """Motion and observed support for this pair only, in both directions."""
    def __init__(self, first, second, provider=None):
        provider = provider if provider is not None else FlowProvider()
        if (first.shape != second.shape or first.dtype != np.uint8 or second.dtype != np.uint8
                or not ((first.ndim == 3 and first.shape[2] == 3) or (first.ndim == 2 and provider.name == "dis"))):
            raise VisionFailure("flow_input", "Flow needs matching upright RGB byte images",
                                dict(provider=provider.name, shapes=[first.shape, second.shape]))
        self.full = np.int32(first.shape[1::-1])
        a, b = (cv.cvtColor(frame, cv.COLOR_RGB2GRAY) if frame.ndim == 3 else frame for frame in (first, second))
        # A reverse match on two uniform fields carries no correspondence information.
        for image in (a, b):
            if np.count_nonzero(cv.absdiff(cv.dilate(image, None), cv.erode(image, None)) >= 8) < .002 * image.size:
                raise VisionFailure("flow_gap", "Insufficient image structure to confirm continuity",
                                    dict(provider=provider.name))
        self.forward, self.backward = provider.estimate(first, second)
        if (self.forward.shape != self.backward.shape or self.forward.ndim != 3 or self.forward.shape[2] != 2
                or not np.isfinite(self.forward).all() or not np.isfinite(self.backward).all()):
            raise VisionFailure("flow_invalid", "The flow model produced an invalid displacement field", provider.name)
        self.size = np.int32(self.forward.shape[1::-1])
        self.grid = np.stack(np.meshgrid(np.arange(self.size[0], dtype=np.float32),
                                         np.arange(self.size[1], dtype=np.float32)), axis=2)
        self._gray = (a, b)
        self._provider = provider
        a, b = resize(a, self.size), resize(b, self.size)
        self.forward_ok, self.forward_confidence, forward = self._check(a, b, self.forward, self.backward)
        self.backward_ok, self.backward_confidence, backward = self._check(b, a, self.backward, self.forward)
        self.support = min(forward["support"], backward["support"])
        self.report = dict(provider=provider.name, grid=self.size.tolist(), support=self.support,
                           confidence=min(forward["confidence"], backward["confidence"]),
                           forward=forward, backward=backward)
        if self.support < provider.minimum_support:
            raise VisionFailure("flow_gap", "Insufficient bidirectional continuity between presentations",
                                self.report, "Choose a shorter supported interval or a new reference on the far side of the gap.")

    def _check(self, a, b, vector, reverse):
        xy = self.grid + vector
        inside = ((xy >= 0) & (xy <= self.size - 1)).all(axis=-1)
        reverse_at = cv.remap(reverse, xy, None, cv.INTER_LINEAR)
        # Anisotropic grid rounding affects the units of both components.
        scale = np.float32(self.full / self.size * (1080. / min(self.full)))
        residual = np.linalg.norm((vector + reverse_at) * scale, axis=2)
        fb = residual / self._provider.max_roundtrip
        warped = cv.remap(b, xy, None, cv.INTER_LINEAR)
        delta = a.astype(np.float32) - warped
        offset = float(np.clip(np.median(delta[inside]), -20., 20.)) if inside.any() else 0.
        photo = np.abs(delta - offset) / self._provider.max_appearance
        ok = inside & (fb <= 1.) & (photo <= 1.)
        confidence = np.where(ok, np.exp(-.5 * (fb*fb + photo*photo)), 0.).astype(np.float32)
        return ok, confidence, dict(support=float(ok.mean()), confidence=float(confidence.mean()),
                                     landing=float(inside.mean()), reciprocal=float((inside & (fb <= 1.)).mean()),
                                     p90RoundtripAt1080=float(np.quantile(residual[ok], .9)) if ok.any() else None,
                                     lumaOffset=offset)

    def warp(self, plane, reverse=False):
        """Resample the first plane into the second presentation, or vice versa.

        A false validity bit always denotes a gap. Returned zeros in invalid
        pixels are not evidence of a black surface or a transparent subject.
        """
        if plane.ndim not in (2, 3) or plane.dtype not in (np.uint8, np.uint16, np.float32, np.float64):
            raise VisionFailure("flow_plane", "Warp needs a grayscale or multichannel numeric plane", str(plane.dtype))
        size = np.int32(plane.shape[1::-1])
        if min(size) < 1 or max(size) >= 32767:
            raise VisionFailure("flow_extent", "Unsupported remap plane dimensions", size)
        vector = self.forward if reverse else self.backward
        valid = self.forward_ok if reverse else self.backward_ok
        if np.array_equal(size, self.size):
            xy = self.grid + vector
            mask = valid.copy()
        else:
            xy = resize(vector, size)
            xy *= np.float32(size / self.size)
            xy[:, :, 0] += np.arange(size[0], dtype=np.float32)
            xy[:, :, 1] += np.arange(size[1], dtype=np.float32)[:, None]
            # Require all bilinear contributors to be valid, including in
            # disoccluded slivers between analysis samples.
            mask = resize(valid.astype(np.float32), size) >= .999999
            mask &= (xy[:, :, 0] >= 0) & (xy[:, :, 0] <= size[0]-1)
            mask &= (xy[:, :, 1] >= 0) & (xy[:, :, 1] <= size[1]-1)
            reference, other = self._gray if reverse else self._gray[::-1]
            if not np.array_equal(size, self.full):
                reference, other = resize(reference, size), resize(other, size)
            err = reference.astype(np.float32) - cv.remap(other, xy, None, cv.INTER_LINEAR)
            offset = self.report["forward" if reverse else "backward"]["lumaOffset"]
            mask &= np.abs(err - offset) <= self._provider.max_appearance
        result = cv.remap(plane, xy, None, cv.INTER_LINEAR, borderMode=cv.BORDER_CONSTANT)
        if result.ndim != plane.ndim:
            result = result[:, :, None]
        result[~mask] = 0
        return result, mask

    def prompts(self, points):
        """Map source pixel centers to the second presentation without snapping to a grid cell."""
        points = np.asarray(points, dtype=np.float64)
        if points.ndim != 2 or points.shape[1] != 2 or not np.isfinite(points).all():
            raise VisionFailure("flow_prompts", "Expected finite XY point pairs")
        if not len(points):
            return points.copy(), np.empty(0, bool)
        samples = np.float32(points * self.size / self.full - .5)[:, None, :]
        vector = cv.remap(self.forward, samples, None, cv.INTER_LINEAR)[:, 0]
        good = cv.remap(self.forward_ok.astype(np.float32), samples, None, cv.INTER_LINEAR)[:, 0] >= .999999
        landed = points + vector * self.full / self.size
        for xy in (points, landed):
            good &= ((xy >= .5) & (xy <= self.full - .5)).all(axis=1)
        return landed, good
