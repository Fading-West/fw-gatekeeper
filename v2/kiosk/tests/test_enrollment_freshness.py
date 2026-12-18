"""Enrollment discards expired camera evidence before and after inference."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
from fwg_kiosk.app import Kiosk, ENROLL_PENDING


class EnrollmentFreshnessTests(unittest.TestCase):
    def kiosk(self, age=0, inference_seconds=0):
        now = [100.0]
        class CaptureKiosk(Kiosk):
            @property
            def latest(self):
                return SimpleNamespace(ts_mono=now[0] - age, bgr=object())
        k = CaptureKiosk.__new__(CaptureKiosk)
        k.clock = lambda: now[0]
        def analyze(frame):
            now[0] += inference_seconds
            return SimpleNamespace(issue=None, embedding=np.ones(512))
        pipeline = SimpleNamespace(analyze=Mock(side_effect=analyze), model_version='test-model')
        k.kit = SimpleNamespace(pipeline=pipeline)
        k.api = SimpleNamespace(post=Mock(return_value={'status': 'pending'}))
        k.sync = SimpleNamespace(wake=Mock())
        def sleep(seconds):
            now[0] += seconds
        return k, sleep

    def test_expired_camera_frames_are_never_analyzed_or_uploaded(self):
        k, sleep = self.kiosk(age=6)
        with patch('fwg_kiosk.app.time.sleep', side_effect=sleep):
            self.assertFalse(k.enroll({'id': 'm1', 'pin': '1234'}, {}, 0)['ok'])
        k.kit.pipeline.analyze.assert_not_called()
        k.api.post.assert_not_called()

    def test_inference_that_outlives_frame_freshness_cannot_enroll(self):
        k, sleep = self.kiosk(inference_seconds=6)
        with patch('fwg_kiosk.app.time.sleep', side_effect=sleep):
            self.assertFalse(k.enroll({'id': 'm1', 'pin': '1234'}, {}, 0)['ok'])
        k.api.post.assert_not_called()

    def test_fresh_captures_still_submit_for_approval(self):
        k, sleep = self.kiosk()
        with patch('fwg_kiosk.app.time.sleep', side_effect=sleep):
            self.assertEqual(k.enroll({'id': 'm1', 'pin': '1234'}, {}, 0), {'ok': True, 'message': ENROLL_PENDING})
        k.api.post.assert_called_once()


if __name__ == '__main__':
    unittest.main()
