"""Exercise the native refinement boundary on a real moving subject against trees."""
import json
from pathlib import Path
import sys
import unittest

import cv2 as cv
import numpy as np

VISION = Path(__file__).resolve().parents[1] / "src" / "vision"
sys.path.insert(0, str(VISION))
from common import Job
from edges import native
from inference import Portrait


class RefinementTest(unittest.TestCase):
    def test_color_can_refine_a_transition_but_not_invent_one(self):
        directory = Path("_test/runs/park-refinement")
        directory.mkdir(parents=True, exist_ok=True)
        src = dict(path="_test/sample video to edit (4).mp4", width=2160, height=3840,
                   rotation=0, stream=0, timeBase=[1, 30000])
        samples = [dict(displayID=i, pts=1001*i) for i in range(29, 33)]
        req = dict(kind="isolate_subject", source=src, ref=samples[0]["pts"], samples=samples)
        model = json.loads((VISION/"models.json").read_text())["rvm"]
        job = Job(dict(request=req, models={"rvm": model}, modelDir=".models/vision",
                       dir=directory, temp=directory, key="refinement"))
        preview, source = Portrait(job), job.source
        for _, frame in source.walk(job.first, job.last):
            alpha = preview.run(source.image(frame, source.grid(short=720)))
        prior = cv.resize(alpha, source.size)
        refined = native(alpha, frame, source)
        inside, outside = prior > .995, prior < .005
        mixed = ~(inside | outside)
        self.assertGreater(np.count_nonzero(inside), 100000)
        self.assertGreater(np.count_nonzero(mixed), 1000)
        self.assertTrue(np.all(refined[inside] == 1))
        self.assertTrue(np.all(refined[outside] == 0))
        self.assertGreater(np.count_nonzero(abs(prior[mixed]-refined[mixed]) > .01), 1000)
        self.assertTrue(np.isfinite(refined).all() and refined.min() == 0 and refined.max() == 1)


if __name__ == "__main__":
    unittest.main()
