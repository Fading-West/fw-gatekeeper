"""Repeat scans debounce after the clock is restored behind older evidence."""
import base64
import tempfile
import unittest
from pathlib import Path

from fwg_kiosk.store import Store
from fwg_kiosk.config import constants


class ClockRecoveryDebounceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'k.db')
        self.addCleanup(self.store.db.close)
        self.store.apply_roster('full', [{'id': 'w1', 'name': 'Alex', 'department': '', 'active': True,
            'sequence': 1, 'template': {'modelVersion': 'test', 'embedding': base64.b64encode(b'face').decode()}}])

    def scan(self, at):
        return self.store.record_face_punch(worker_id='w1', template=b'face', direction='auto',
                                            occurred_at=at, punch={}, attempt={})

    def test_future_history_cannot_hide_current_repeat_scans(self):
        debounce = constants()['recognition']['debounceMinutes'] * 60_000
        now = 1_000_000
        first = self.scan(now + 86_400_000)
        recovered = self.scan(now)
        self.assertEqual((first.status, first.type), ('created', 'in'))
        self.assertEqual((recovered.status, recovered.type), ('created', 'out'))
        repeat = self.scan(now + 1000)
        self.assertEqual((repeat.status, repeat.occurred_at), ('debounced', now))
        self.assertEqual(self.scan(now + debounce - 1).status, 'debounced')
        boundary = self.scan(now + debounce)
        self.assertEqual((boundary.status, boundary.type), ('created', 'in'))
        self.assertEqual(self.store.counts()['queuedPunches'], 3)
        self.assertEqual(self.store.counts()['queuedAttempts'], 3)

    def test_future_punch_at_exact_window_boundary_allows_new_scan(self):
        debounce = constants()['recognition']['debounceMinutes'] * 60_000
        self.scan(1_000_000)
        self.assertEqual(self.scan(1_000_000 - debounce + 1).status, 'debounced')
        boundary = self.scan(1_000_000 - debounce)
        self.assertEqual((boundary.status, boundary.type), ('created', 'out'))

    def test_small_backward_adjustment_still_debounces(self):
        self.scan(1_000_000)
        self.assertEqual(self.scan(999_000).status, 'debounced')


if __name__ == '__main__':
    unittest.main()
