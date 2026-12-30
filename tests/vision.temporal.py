"""Run in the local vision runtime with python -B tests/vision.temporal.py.

The numerical controls below use measured linear-light RGB, not a display
PNG. The public positive replay lives in tests/vision.temporal.ts.
"""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"src"/"vision"))
from temporal import connected, recover


class TemporalTest(unittest.TestCase):
    def test_one_observation_must_certify_both_directions(self):
        ref = dict(visible=True, displayID=4, pts=101)
        adjacent = dict(visible=True, displayID=3, pts=78, support=dict(
            subjectOverlap=.8, subjectSupport=.7, flow=dict(pts=[101, 78])))
        self.assertTrue(connected(ref, adjacent))
        self.assertTrue(connected(adjacent, ref))
        for missing in (None, dict(adjacent, visible=False), dict(adjacent, displayID=2),
                        dict(adjacent, pts=79), dict(adjacent, support={})):
            self.assertFalse(connected(ref, missing))

    def test_both_mixtures_must_agree_before_exact_projection(self):
        fg = np.float32([[.05, .12, .22]])
        bg = np.float32([[.68, .72, .32]])
        image = .25*fg+.75*bg
        a = np.float32([.25])
        peer = np.array([True]), a, fg, bg
        ids, packet, error = recover(image, a, peer, peer)
        self.assertEqual(ids.tolist(), [0])
        self.assertLess(error[0], 1e-6)
        self.assertEqual(packet.dtype, np.float16)
        rgb, alpha = packet[:, :3].astype(np.float32), packet[:, 3:].astype(np.float32)
        self.assertTrue(np.any(rgb<0))
        np.testing.assert_allclose(image*alpha+rgb, .25*fg, atol=.0001)
        np.testing.assert_allclose(image*(1-alpha)-rgb, .75*bg, atol=.0001)
        for bad in ((np.array([False]), a, fg, bg), (peer[0], a+.3, fg, bg),
                    (peer[0], a, fg+.3, bg), (peer[0], a, fg, bg-.3)):
            self.assertFalse(recover(image, a, peer, bad)[0].size)
            self.assertFalse(recover(image, a, bad, peer)[0].size)
        self.assertFalse(recover(image, a+.4, peer, peer)[0].size)
        self.assertFalse(recover(image+np.float32([.1, 0, -.1]), a, peer, peer)[0].size)
        flat = peer[0], a, fg, fg+.01
        self.assertFalse(recover(fg+.005, a, flat, flat)[0].size)

    def test_bright_desk_tip_cannot_be_fit_by_registered_dark_guides(self):
        # Linear measurements at 586000, with registered 585000 and 587000.
        left = (np.array([True]), np.float32([.532]), np.float32([[.104, .082, .074]]),
                np.float32([[.585, .448, .326]]))
        right = (np.array([True]), np.float32([.428]), np.float32([[.071, .053, .046]]),
                 np.float32([[.613, .472, .346]]))
        image = np.float32([[.721, .588, .527]])
        # Upper bound on the best achievable fit is the brighter endpoint.
        fg, bg = (left[2]+right[2])*.5, (left[3]+right[3])*.5
        projected = ((image-bg)*(fg-bg)).sum()/((fg-bg)**2).sum()
        self.assertAlmostEqual(projected, -.336, places=3)
        self.assertGreater(np.linalg.norm(image-bg), .26)
        self.assertFalse(recover(image, np.float32([.555]), left, right)[0].size)

    def test_park_contradicts_the_observed_coverage_even_with_one_good_guide(self):
        # Locked 0.1s park stripe, (1088,1429), PTS 32032. The unprompted
        # preview already lacks identity. Even granting both neighbors this
        # frame's color pair would require a .81 jump in alpha.
        image, a = np.float32([[.040, .025, .002]]), np.float32([.163])
        fg, bg = np.float32([[.020, .013, .012]]), np.float32([[.503, .441, .283]])
        projected = ((image-bg)*(fg-bg)).sum()/((fg-bg)**2).sum()
        self.assertAlmostEqual(projected, .976, places=2)
        self.assertGreater(np.linalg.norm(image-bg-a*(fg-bg)), .56)
        peer = np.array([True]), np.float32([projected]), fg, bg
        self.assertFalse(recover(image, a, peer, peer)[0].size)


if __name__ == "__main__":
    unittest.main()
