"""Distinct captured events retain their own stable upload identities."""
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import config
import database
import sync


class AttendanceEventIdentityTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        patcher = mock.patch.object(config, 'DB_PATH', str(Path(self.directory.name) / 'events.db'))
        patcher.start()
        self.addCleanup(patcher.stop)
        database._local.conn = None
        self.addCleanup(self.close)
        database.init_db()
        self.server_id = 'a' * 32
        self.worker = database.add_worker('Alex', np.ones(512), server_id=self.server_id)

    @staticmethod
    def close():
        conn = getattr(database._local, 'conn', None)
        if conn is not None:
            conn.close()
        database._local.conn = None

    def test_distinct_same_second_manual_events_have_stable_distinct_keys(self):
        from datetime import datetime
        with mock.patch.object(database, 'datetime', wraps=datetime) as clock:
            clock.now.return_value = datetime.fromisoformat('2026-11-29T12:00:00+00:00')
            first = database.record_manual_attendance(request_id='first', worker_id=self.worker, action='clock_in')
            second = database.record_manual_attendance(request_id='second', worker_id=self.worker, action='clock_in')
        rows = database.get_unsynced_logs()
        self.assertEqual(rows[0]['timestamp'], rows[1]['timestamp'])
        keys = [sync._build_idempotency_key(row, self.server_id) for row in rows]
        self.assertNotEqual(keys[0], keys[1])
        self.close()
        database.init_db()
        self.assertEqual(keys, [sync._build_idempotency_key(row, self.server_id) for row in database.get_unsynced_logs()])
        replay = database.record_manual_attendance(request_id='first', worker_id=self.worker, action='clock_in')
        self.assertEqual(first, replay)
        self.assertNotEqual(first['log_id'], second['log_id'])
        self.assertEqual(len(database.get_unsynced_logs()), 2)

    def test_lost_upload_response_keeps_distinct_payload_keys_for_retry(self):
        for _ in range(2):
            database.log_attendance(self.worker, 'Alex', 'clock_in', timestamp='2026-11-29T12:00:00+00:00')
        payloads = []
        def upload(*args, **kwargs):
            payloads.append(kwargs['json']['logs'])
            if len(payloads) == 1:
                raise sync.requests.Timeout('response lost after server accepted events')
            response = mock.Mock(status_code=200)
            response.json.return_value = {'acknowledged': len(kwargs['json']['logs'])}
            return response
        with mock.patch.object(sync, '_auth_headers', return_value={}), mock.patch.object(sync.requests, 'post', side_effect=upload):
            self.assertFalse(sync.sync_attendance())
            self.assertEqual(database.count_unsynced_logs(), 2)
            self.close()
            database.init_db()
            self.assertTrue(sync.sync_attendance())
        self.assertEqual(database.count_unsynced_logs(), 0)
        self.assertEqual(len(payloads), 2)
        self.assertEqual(payloads[0], payloads[1])
        self.assertEqual(len({entry['idempotency_key'] for entry in payloads[0]}), 2)

    def test_pre_upgrade_queued_row_keeps_exact_legacy_key(self):
        conn = database._get_conn()
        conn.execute("INSERT INTO attendance_log (worker_id, worker_name, action, timestamp, kiosk_id, server_worker_id) VALUES (?, 'Alex', 'clock_in', ?, 'old-kiosk', ?)",
                     (self.worker, '2026-11-29T12:00:00+00:00', self.server_id))
        conn.commit()
        # Model an existing pre-upgrade table: the new nullable column is absent.
        if 'source_event_id' in {row[1] for row in conn.execute('PRAGMA table_info(attendance_log)')}:
            conn.execute('ALTER TABLE attendance_log DROP COLUMN source_event_id')
            conn.commit()
        self.close()
        database.init_db()
        row = database.get_unsynced_logs()[0]
        expected = hashlib.sha256(f"{self.server_id}|2026-11-29T12:00:00+00:00|clock_in|old-kiosk".encode()).hexdigest()
        self.assertEqual(sync._build_idempotency_key(row, self.server_id), expected)
        self.assertIsNone(row.get('source_event_id'))


if __name__ == '__main__':
    unittest.main()
