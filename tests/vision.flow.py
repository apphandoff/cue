"""Exercise both real providers on source PTS without writing or reading audio.

From the checkout root after installing the pinned checkpoint, run
    py -3.11 -B tests/vision.flow.py
The supplied desk and kitchen originals are required. All generated evidence
stays in _test/runs/first-flow. Set CUE_FIXTURES and CUE_MODEL_DIR for a worktree.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

import av
import cv2 as cv
import numpy as np

SYS = Path(__file__).resolve().parents[1] / "src" / "vision"
sys.path.insert(0, str(SYS))
from common import Job, VisionFailure
from flow_install import install
from transport import FlowProvider, Transport

FILES = Path(os.environ.get("CUE_FIXTURES", "_test")).resolve()
MODELS = Path(os.environ.get("CUE_MODEL_DIR", ".models/vision")).resolve()
OUTPUT = FILES / "runs" / "first-flow"
CATALOG = json.loads((SYS / "flow_models.json").read_text("utf8"))


def pair(file, pts, rotation, destination):
    path = FILES / ("sample video to edit " + file)
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    with av.open(str(path)) as container:
        v = container.streams.video[0]
        ticks = sorted(p.pts for p in container.demux(v) if p.pts is not None and not p.is_discard)
        source = dict(path=str(path), digest=digest, stream=v.index, width=v.width, height=v.height,
                      timeBase=[v.time_base.numerator, v.time_base.denominator], rotation=rotation)
    views = [dict(pts=stamp, displayID=ticks.index(stamp)) for stamp in pts]
    request = dict(source=source, ref=pts[0], samples=views, kind="isolate_subject", seed=[.47, .39])
    job = Job(dict(request=request, dir=destination, temp=destination, key="flow",
                   modelDir=MODELS, models=CATALOG))
    grid = job.source.grid()
    frames = [(frame.pts, job.source.image(frame, grid)) for _, frame in job.source.walk(job.first, job.last)]
    assert [p for p, _ in frames] == list(pts), "Nonadjacent or incorrect source presentations"
    return job, frames[0][1], frames[1][1]


def code(test, op, expected):
    with test.assertRaises(VisionFailure) as cm:
        op()
    test.assertEqual(cm.exception.info["error"], expected)
    return cm.exception.info


class FlowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cv.setNumThreads(2)
        OUTPUT.mkdir(parents=True, exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(dir=OUTPUT, prefix="checks-")
        cls.cache = Path(cls.temporary.name)
        cls.desk = pair("(3).mp4", (100000, 101000), 0, cls.cache)
        cls.kitchen = pair("(2).MOV", (2740, 2761), -90, cls.cache)
        cls.primary = FlowProvider(cls.desk[0])
        cls.fallback = FlowProvider(provider="dis")
        cls.results = {}

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()
        (OUTPUT / "transport-checks.json").write_text(json.dumps(cls.results, indent=2), "utf8")

    def test_provider_contract(self):
        self.assertEqual(self.primary.info["provider"], "neuflow-v2")
        self.assertEqual(self.desk[0].provenance["flow"], self.primary.info)
        self.assertEqual(self.primary.info["precision"], "float32")
        self.assertEqual(self.primary.info["device"], "cpu")
        self.assertEqual(self.primary.info["sha256"], CATALOG["neuflow"]["sha256"])
        self.assertEqual(self.fallback.info["provider"], "dis")
        self.assertNotIn("sha256", self.fallback.info)
        code(self, lambda: FlowProvider(provider="auto"), "vision_provider_unavailable")
        missing = self.cache / "absent"
        code(self, lambda: FlowProvider(model_dir=missing), "model_missing")
        missing.mkdir()
        changed = missing / CATALOG["neuflow"]["name"]
        changed.write_bytes(b"wrong")
        code(self, lambda: FlowProvider(model_dir=missing), "model_changed")
        with self.assertRaises(ValueError):
            install(missing, changed)
        self.assertEqual(changed.read_bytes(), b"wrong")

    def test_observed_motion(self):
        for label, (job, a, b) in (("desk", self.desk), ("kitchen", self.kitchen)):
            self.assertEqual(a.shape, (1920, 1080, 3))
            stamps = tuple(s["pts"] for s in job.samples)
            provider = self.primary if label == "desk" else FlowProvider(job)
            for method in (provider, self.fallback):
                start = time.perf_counter()
                motion = Transport(a, b, method, pts=stamps)
                seconds = time.perf_counter() - start
                self.assertGreater(motion.support, .75)
                self.assertGreater(motion.report["confidence"], .5)
                self.assertEqual(motion.report["pts"], list(stamps))
                self.assertFalse(np.array_equal(motion.forward, -motion.backward))
                g, h = [cv.cvtColor(i, cv.COLOR_RGB2GRAY) for i in (a, b)]
                metrics = []
                for reverse, original, target in ((False, g, h), (True, h, g)):
                    moved, mask = motion.warp(original, reverse)
                    self.assertGreater(mask.mean(), .72)
                    self.assertTrue(np.all(moved[~mask] == 0))
                    repeated, support = motion.warp(original[:, :, None], reverse)
                    self.assertTrue(np.array_equal(repeated[:, :, 0], moved))
                    support[:] = False
                    self.assertTrue(np.array_equal(mask, motion.warp(original, reverse)[1]))
                    baseline = float(cv.absdiff(original, target)[mask].mean())
                    registered = float(cv.absdiff(moved, target)[mask].mean())
                    self.assertLess(registered, baseline * .9)
                    metrics.append(dict(reverse=reverse, before=baseline, after=registered, valid=float(mask.mean())))
                self.results[label + "-" + method.name] = dict(
                    source=job.request["source"]["digest"], timeBase=job.source.metadata.get("timeBase", job.request["source"]["timeBase"]),
                    rotation=job.request["source"]["rotation"], grid=motion.full.tolist(), report=motion.report,
                    warp=metrics, provider=method.info, seconds=seconds)

    def test_known_motion_and_disocclusion(self):
        a = self.desk[1]
        h, w = a.shape[:2]
        displacement = np.float32([18, -12])
        b = cv.warpAffine(a, np.float32([[1, 0, 18], [0, 1, -12]]), (w, h))
        for method in (self.primary, self.fallback):
            motion = Transport(a, b, method)
            native = motion.forward * motion.full / motion.size
            error = np.linalg.norm(native - displacement, axis=2)[motion.forward_ok]
            self.assertLess(float(np.median(error)), 1.)
            self.assertLess(float(np.quantile(error, .90)), 1.6)
            points = np.array([[540.5, 720.5], [1078., 1280.], [.5, .5]])
            mapped, good = motion.prompts(points)
            self.assertEqual(good.tolist(), [True, False, False])
            self.assertLess(float(np.linalg.norm(mapped[0] - points[0] - displacement)), 1.)
            _, valid = motion.warp(a)
            self.assertFalse(valid[:, :18].any())
            self.assertFalse(valid[-12:, :].any())
            self.results["translation-" + method.name] = dict(
                expected=displacement.tolist(), recovered=(mapped[0] - points[0]).tolist(),
                median=float(np.median(error)), p90=float(np.quantile(error, .9)),
                exposedAccepted=int(valid[:, :18].sum() + valid[-12:, :].sum()))

    def test_gaps(self):
        a = self.desk[1]
        for method in (self.primary, self.fallback):
            gap = code(self, lambda: Transport(a, self.kitchen[1], method), "flow_gap")
            self.assertLess(gap["observed"]["support"], method.minimum_support)
            code(self, lambda: Transport(a, np.zeros_like(a), method), "flow_gap")
            code(self, lambda: Transport(a, a[1:], method), "flow_input")
            code(self, lambda: Transport(a, a, method, pts=(1, 1)), "flow_pts")
            self.results["cut-" + method.name] = gap
        code(self, lambda: Transport(a[:, :, 0], a[:, :, 0], self.primary), "flow_input")

    def test_local_cache(self):
        job, first, second = self.desk
        with tempfile.TemporaryDirectory(dir=self.cache) as folder:
            saved = job.root
            job.root = Path(folder)
            try:
                provider = FlowProvider(job)
                stamps = (100000, 101000)
                a = Transport(first, second, provider, pts=stamps)
                self.assertEqual(provider.hits, 0)
                job.request["seed"] = [.32, .55]
                again = FlowProvider(job)
                start = time.perf_counter()
                b = Transport(first, second, again, pts=stamps)
                seconds = time.perf_counter() - start
                self.assertEqual(again.hits, 1)
                self.assertEqual(a.report, b.report)
                self.assertTrue(np.array_equal(a.forward, b.forward))
                self.assertTrue(np.array_equal(a.backward, b.backward))
                reverse = Transport(second, first, again, pts=stamps[::-1])
                self.assertEqual(again.hits, 2)
                self.assertTrue(np.array_equal(reverse.forward, a.backward))
                self.assertTrue(np.array_equal(reverse.backward, a.forward))
                self.assertEqual(reverse.report["backward"], a.report["forward"])
                path = again._cache(first, second, stamps)
                self.assertNotEqual(path, again._cache(second, first, stamps))
                self.assertNotEqual(path, again._cache(first, second, (99000, 100000)))
                with path.open("r+b") as f:
                    f.seek(-1, 2)
                    byte = f.read(1)[0]
                    f.seek(-1, 2)
                    f.write(bytes([byte ^ 1]))
                code(self, lambda: Transport(first, second, again, pts=stamps), "evidence_stale")
                self.results["cache"] = dict(reusedAcrossSeed=True, warmSeconds=seconds, staleRejected=True)
            finally:
                job.root = saved
                job.request["seed"] = [.47, .39]


if __name__ == "__main__":
    unittest.main(verbosity=2)
