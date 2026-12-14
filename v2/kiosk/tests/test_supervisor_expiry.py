"""Session authorization must enforce idle expiry even when frame ticks stall."""
import threading
import unittest
from unittest.mock import Mock

from fwg_kiosk.app import Kiosk
from fwg_kiosk import state as S


class SupervisorExpiryTests(unittest.TestCase):
    def kiosk(self, now):
        k = Kiosk.__new__(Kiosk)
        k.lock = threading.RLock()
        k.clock = Mock(return_value=now)
        k.matcher = None
        k.state = S.State(mode=S.SUPERVISOR, supervisor=('m1', 'Ana'), until=100.0)
        k.session = {'token': 'session-token', 'id': 'm1', 'name': 'Ana', 'pin': '1234'}
        return k

    def test_expired_token_cannot_renew_without_frame_tick(self):
        for now in (100.0, 101.0):
            with self.subTest(now=now):
                k = self.kiosk(now)
                self.assertIsNone(k.supervisor('session-token'))
                self.assertIsNone(k.session)
                self.assertNotEqual(k.state.mode, S.SUPERVISOR)
                self.assertIsNone(k.supervisor('session-token'))

    def test_active_token_renews_but_invalid_token_does_not(self):
        k = self.kiosk(99.0)
        self.assertIsNone(k.supervisor('invalid-token'))
        self.assertEqual(k.state.until, 100.0)
        self.assertEqual(k.supervisor('session-token')['id'], 'm1')
        self.assertEqual(k.state.until, 99.0 + S.SUPERVISOR_IDLE_S)


if __name__ == '__main__':
    unittest.main()
