"""Writer rejection and face-only witnesses on a real desk presentation.

Use the local matting runtime and set CUE_FIXTURES to _test in a worktree.
"""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

import av
import numpy as np

VISION = Path(__file__).resolve().parents[1] / "src" / "vision"
sys.path.insert(0, str(VISION))
from common import Job, VisionFailure
from person import Detectors, norm


class ConfidenceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures = Path(os.environ.get("CUE_FIXTURES", "_test")).resolve()
        path = str(fixtures / "sample video to edit (3).mp4")
        with av.open(path) as media:
            s = media.streams.video[0]
            pts = sorted(p.pts for p in media.demux(s) if p.pts is not None and not p.is_discard)
            source = dict(path=path,stream=s.index,width=s.width,height=s.height,rotation=0,
                          timeBase=[s.time_base.numerator,s.time_base.denominator])
        req = dict(source=source,kind="track_person",ref=pts[100],samples=[dict(displayID=100,pts=pts[100])])
        catalog = json.loads((VISION/"models.json").read_text("utf8"))
        tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        cls.addClassCleanup(tmp.cleanup)
        cls.job = Job(dict(request=req,dir=tmp.name,temp=tmp.name,key="writer",
                           models={"face":catalog["face"]},modelDir=fixtures.parent/".models"/"vision"))

    def test_missing_or_invalid_provider_score_cannot_publish(self):
        job = self.job
        job.samples[0]["confidence"] = .99
        for value in (None,True,"1",np.nan,np.inf,-.1,0.,1.01):
            with self.subTest(value=value):
                row = dict(visible=True,support=dict(visibility=[.9],medianError=.01,heldOutError=.01))
                if value is not None:
                    row["confidence"] = value
                job.result[job.ref] = row
                with self.assertRaises(VisionFailure) as error:
                    job.finish("test",confidence_source="provider")
                self.assertEqual(error.exception.info["error"],"evidence_invalid")
                self.assertFalse((job.temp/"result.json").exists())

    def test_face_without_pose_requires_a_second_crop(self):
        job = self.job
        _,frame = next(job.source.walk(job.ref,job.ref))
        rgb = job.source.image(frame,job.source.grid())
        with ExitStack() as stack:
            detector = Detectors(job.models,stack)
            face, = detector.detect(rgb,"face")
            self.assertIsNone(face.visibility)
            ids = [33,263]
            observed,reason,info = detector.face(rgb,face,ids)
            self.assertIsNone(reason)
            self.assertIs(observed,face)
            self.assertNotEqual(face.crop,info["crop"])
            peer, = detector.detect(rgb,"face",info["crop"])
            self.assertGreater(info["cropDisagreement"],0.)
            self.assertAlmostEqual(info["cropDisagreement"],max(norm(face.pts[ids]-peer.pts[ids])))


if __name__=="__main__":
    unittest.main()
