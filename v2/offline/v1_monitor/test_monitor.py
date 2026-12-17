"""Only synthetic input and newly created temporary evidence directories."""
import copy
import json
import os
from pathlib import Path
import socket
import tempfile
import unittest

from observer import Hold, Observer, PINS, SOURCES, STEPS, fixture
from supervisor import Gate, child, claim, exercise, reap

T = 10000


class Observations(unittest.TestCase):
    def setUp(self):
        self.watch = Observer("run", T, T + 60000)
        self.watch.sample(fixture(T), T)

    def fault(self, **changes):
        state = {**fixture(T + 500), **changes}
        with self.assertRaises(Hold):
            self.watch.sample(state, T + 500)
        with self.assertRaises(Hold):
            self.watch.sample(fixture(T + 501), T + 501)

    def test_missing_unknown_and_extra(self):
        for key in fixture(T):
            for mode in ("missing", "unknown"):
                with self.subTest(key=key, mode=mode):
                    obs = Observer("r", T, T + 60000)
                    state = fixture(T)
                    if mode == "missing":
                        del state[key]
                    elif state[key] is not None:
                        state[key] = None
                    else:
                        state[key] = "unknown"
                    with self.assertRaises(Hold):
                        obs.sample(state, T)
        self.fault(unexpected="unknown")

    def test_no_relabelled_freshness(self):
        for source in SOURCES:
            for timestamp in (T - 2001, T + 1, None, True):
                with self.subTest(source=source, timestamp=timestamp):
                    state = fixture(T)
                    state["sampled"][source] = timestamp
                    with self.assertRaises(Hold):
                        Observer("r", T, T + 60000).sample(state, T)
            state = fixture(T)
            del state["sampled"][source]
            with self.assertRaises(Hold):
                Observer("r", T, T + 60000).sample(state, T)

    def test_launcher_cannot_own_scanner_port(self):
        self.fault(port_owners=[["127.0.0.1", 5555, 729, 810]])

    def test_duplicate_listener(self):
        self.fault(port_owners=[*PINS["port_owners"], ["::1", 5555, 989, 101]])

    def test_camera_disappears(self):
        self.fault(camera_owners=[])

    def test_stale_idle_frame_despite_green_flags(self):
        self.fault(frame=T - 1700)

    def test_stale_idle_detection(self):
        self.fault(detection=T - 1700)

    def test_service_progress_gap(self):
        self.watch.sample(fixture(T + 1000), T + 1000)
        with self.assertRaisesRegex(Hold, "gap"):
            self.watch.sample(fixture(T + 2001), T + 2001)

    def test_wall_rollback(self):
        self.fault(wall=fixture(T)["wall"] - 1)

    def test_wall_step(self):
        self.fault(wall=fixture(T)["wall"] + 601)

    def test_timer_stuck(self):
        self.fault(watchdog_due_ms=fixture(T)["watchdog_due_ms"])

    def test_source_rollback_despite_fresh_response(self):
        self.fault(frame=T - 1)

    def test_suspend(self):
        self.fault(monotonic=T + 100)

    def test_elapsed_rollback(self):
        self.watch.sample(fixture(T + 500), T + 500)
        with self.assertRaises(Hold):
            self.watch.sample(fixture(T + 490), T + 490)

    def test_deadline_without_client_activity(self):
        for t in range(T + 1000, T + 60000, 1000):
            self.watch.sample(fixture(t), t)
        with self.assertRaisesRegex(Hold, "deadline"):
            self.watch.sample(fixture(T + 60000), T + 60000)

    def test_observed_recovery_cannot_reopen(self):
        self.fault(camera_ok=False)


def fault_case(field, value):
    def test(self):
        self.fault(**{field: value})
    return test


for name, value in {
    "watchdog_oneshot": "failed", "restart_policy": "no", "health_fault_epoch": 11,
    "ui_status": "error", "device": "another", "boot": "new", "active": "failed", "sub": "stopping",
    "enabled": False, "result": "exit-code", "main_pid": 732, "start_ticks": 816,
    "scanner_pid": 732, "scanner_start": 816, "scanner_parent": 700, "launch_marker": [],
    "cgroup": "competitor", "known_workers": 0, "invocation": "new", "restarts": 3, "unit_revision": 14, "release": "replacement",
    "trial": True, "timer": "inactive", "timer_enabled": False, "watchdog_result": "failed",
    "watchdog_due_ms": 0, "watchdog_target": "other.service", "restart_pending": True,
    "health_pid": 732, "generation": "different", "camera_generation": 5, "camera_ok": False,
    "model_ok": False, "policy_ok": False, "degraded": "no_workers_synced",
    "sync_online": False, "sync_auth_ok": False, "auth_faults": ["push"], "queued_logs": 1,
    "retryable_logs": 1, "rejected_logs": 1, "queued_attempts": 1, "rejected_attempts": 1,
    "queue_fault_epoch": 10, "port_owners": [["0.0.0.0", 5555, 731, 815]],
    "camera_owners": [*PINS["camera_owners"], ["other", 222, 55]], "inventory_complete": False,
    "v2_service": "active", "v2_display": "activating", "v2_autostart": True,
    "competitors": ["manual-client"], "resource_fault_epoch": 8, "persistent_digest": "drift",
    "settings_epoch": 9, "ntp": 1, "ntp_source": "cached", "clock_step_epoch": 5,
    "ntp_error_ms": 101, "free_mib": 511, "cpu_permille": 801, "temp_mc": 75001,
    "throttled": True, "oom_count": 1,
}.items():
    setattr(Observations, "test_fault_" + name, fault_case(name, value))


class Evidence(unittest.TestCase):
    def setUp(self):
        self.gate = Gate("run", T, T + 60000)
        self.watch = Observer("run", T, T + 60000)
        self.intent = {"op": "baseline"}
        self.challenge = self.gate.challenge("baseline", self.intent, T)
        self.proof = self.watch.sample(fixture(T + 1), T + 1, self.challenge)

    def test_each_step_requires_fresh_sources(self):
        self.gate.consume(self.proof, self.intent, T + 1)
        for i, op in enumerate(STEPS[1:], 1):
            intent = {"op": op}
            t = T + 100 * i
            challenge = self.gate.challenge(op, intent, t)
            stale = copy.deepcopy(self.watch)
            state = fixture(t + 1)
            state["sampled"]["clock"] -= 1
            with self.assertRaisesRegex(Hold, "cached"):
                stale.sample(state, t + 1, challenge)
            proof = self.watch.sample(fixture(t + 1), t + 1, challenge)
            self.gate.consume(proof, intent, t + 1)
        self.assertTrue(self.gate.closed)

    def test_substitution_and_sticky_rejection(self):
        for key in self.challenge:
            with self.subTest(key=key):
                bad = copy.deepcopy(self.proof)
                bad["challenge"][key] = "other"
                gate = copy.deepcopy(self.gate)
                with self.assertRaises(Hold):
                    gate.consume(bad, self.intent, T + 1)
                with self.assertRaises(Hold):
                    gate.consume(self.proof, self.intent, T + 1)
        with self.assertRaises(Hold):
            self.gate.consume(self.proof, {"op": "swapped"}, T + 1)

    def test_contradictory_proof(self):
        bad = copy.deepcopy(self.proof)
        bad["state"]["camera_ok"] = False
        with self.assertRaisesRegex(Hold, "camera_ok"):
            self.gate.consume(bad, self.intent, T + 1)

    def test_no_replay(self):
        self.gate.consume(self.proof, self.intent, T + 1)
        with self.assertRaises(Hold):
            self.gate.consume(self.proof, self.intent, T + 1)

    def test_no_parallel_or_skipped_intent(self):
        with self.assertRaises(Hold):
            self.gate.challenge("baseline", self.intent, T)
        with self.assertRaises(Hold):
            Gate("run", T, T + 60000).challenge("finish", self.intent, T)

    def test_delayed_delivery_expired_frame_or_deadline(self):
        for when, patch in [(T + 1000, {}), (T, {"checked": T + 1}),
                            (T + 1, {"oldest": T - 2000}), (T + 1, {"deadline": T + 60001}),
                            (T + 1, {"pins": "swapped"}), (T + 1, {"oldest": True})]:
            with self.subTest(when=when, patch=patch), self.assertRaises(Hold):
                copy.deepcopy(self.gate).consume({**self.proof, **patch}, self.intent, when)
        gate = Gate("run", T, T + 2)
        c = gate.challenge("baseline", self.intent, T)
        proof = Observer("run", T, T + 2).sample(fixture(T + 1), T + 1, c)
        with self.assertRaises(Hold):
            gate.consume(proof, self.intent, T + 2)


class Processes(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)

    def trace(self):
        return [json.loads(line) for line in (self.root / "trace").read_text().splitlines()]

    def test_synthetic_run(self):
        self.assertEqual(exercise(self.root), list(STEPS[1:7]))
        rows = self.trace()
        self.assertEqual([r["observed"] for r in rows if "observed" in r], list(STEPS))
        self.assertEqual(rows[-1]["result"], "SYNTHETIC_ONLY")
        samples = [r["proof"] for r in rows if "observed" in r]
        self.assertEqual(len({p["challenge"]["nonce"] for p in samples}), len(STEPS))
        self.assertEqual({p["challenge"]["run"] for p in samples}, {rows[0]["run"]})
        for field in PINS:
            self.assertEqual(samples[0]["state"][field], samples[-1]["state"][field])
        with self.assertRaises(Hold):
            exercise(self.root)

    def interrupted(self, scenario, expected):
        with self.assertRaises(Hold):
            exercise(self.root, scenario)
        last = self.trace()[-1]
        self.assertEqual(last["result"], "HOLD")
        self.assertEqual(last["steps"], expected)
        self.assertEqual(last["remote"], "UNKNOWN")
        with self.assertRaises(Hold):
            exercise(self.root)

    def test_monitor_crash(self):
        self.interrupted("crash", ["preflight"])

    def test_monitor_hang(self):
        self.interrupted("freeze", ["preflight"])

    def test_partial_pipe(self):
        self.interrupted("truncated", ["preflight"])

    def test_autonomous_idle_monitor_fault(self):
        self.interrupted("idle-fault", ["preflight"])

    def test_inert_bench_dies(self):
        self.interrupted("bench-exit", ["preflight"])

    def test_unmanaged_competitor(self):
        self.interrupted("competitor", ["preflight"])

    def test_late_ntp_failure_even_after_finish(self):
        self.interrupted("late-clock", list(STEPS[1:7]))

    def test_restoration_drift(self):
        self.interrupted("drift", list(STEPS[1:7]))

    def test_unknown_scenario_is_not_healthy(self):
        self.interrupted("unknown", [])

    def test_interrupted_claimant_cannot_restart(self):
        script = """import sys, os
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from supervisor import claim, journal
root = Path(sys.argv[2])
claim(root, {"owner":"dead"})
journal(root, op="preflight", intent="synthetic")
os._exit(41)
"""
        p = child("-c", script, str(Path(__file__).parent), str(self.root))
        self.addCleanup(reap, p)
        self.assertEqual(p.wait(timeout=3), 41)
        self.assertEqual(json.loads((self.root / "claimed").read_text())["default"], "HOLD")
        with self.assertRaises(Hold):
            exercise(self.root)
        self.assertEqual(self.trace(), [{"op": "preflight", "intent": "synthetic"}])

    def test_torn_or_abandoned_claim(self):
        (self.root / "claimed").touch()
        with self.assertRaises(Hold):
            claim(self.root, {"grant": "other"})

    def test_competing_processes_one_permanent_slot(self):
        script = """import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from supervisor import claim, Hold
sys.stdin.read(1)
try:
    claim(Path(sys.argv[2]), {"owner":sys.argv[3]})
except Hold:
    sys.exit(9)
"""
        procs = [child("-c", script, str(Path(__file__).parent), str(self.root), owner) for owner in ("a", "b")]
        for p in procs:
            self.addCleanup(reap, p)
            os.write(p.stdin.fileno(), b"x")
        self.assertEqual(sorted(p.wait(timeout=3) for p in procs), [0, 9])
        with self.assertRaises(Hold):
            exercise(self.root)

    def test_denial_in_child(self):
        p = child("-c", """import socket
for family in (socket.AF_INET, socket.AF_INET6, socket.AF_UNIX):
    try: socket.socket(family)
    except PermissionError: continue
    raise SystemExit(1)
try: socket.socketpair()
except PermissionError: raise SystemExit(0)
raise SystemExit(2)
""")
        self.addCleanup(reap, p)
        self.assertEqual(p.wait(timeout=3), 0)
        with self.assertRaises(PermissionError):
            socket.socket()


class FreshSources(unittest.TestCase):
    def test_each_queue_vetoes_even_when_cached_health_is_green(self):
        from sources import queues
        from stream import synthetic_db
        for table, value in (("attendance_log", "0"), ("recognition_attempts", "0"),
                             ("attendance_rejections", "NULL"), ("recognition_rejections", "NULL"),
                             ("attendance_log", "2"), ("recognition_attempts", "NULL")):
            with self.subTest(table=table, value=value):
                db = synthetic_db()
                db.execute(f"INSERT INTO {table} VALUES({value})")
                db.commit()
                with self.assertRaises(Hold):
                    queues(db)

    def test_released_and_synced_are_clear_but_incomplete_or_cached_snapshot_is_not(self):
        from sources import queues
        from stream import synthetic_db
        db = synthetic_db()
        db.executescript("INSERT INTO attendance_log VALUES(1); INSERT INTO recognition_rejections VALUES('released');")
        queues(db)
        for sql in ("DROP TABLE recognition_attempts", "BEGIN"):
            db = synthetic_db()
            db.execute(sql)
            with self.assertRaises(Hold):
                queues(db)

    def test_uncached_kernel_status_and_error_each_time(self):
        from sources import kernel_clock
        for code, status, error in [(5, 0, 10), (0, 64, 10), (0, 4096, 10), (0, 0, 100001), (0, 0, -1)]:
            def query(tx):
                self.assertEqual(tx._obj.modes, 0)
                tx._obj.status, tx._obj.maxerror = status, error
                return code
            with self.assertRaises(Hold):
                kernel_clock(query)

    def test_fresh_sql_does_not_override_health_fault_or_stale_camera(self):
        from sources import acquire
        from stream import synthetic_db, synthetic_health
        for patch in ({"camera_generation": 5}, {"detection_generation": None},
                      {"queued_logs": 1}, {"last_camera_frame": 7.9}, {"last_detection": 10.1},
                      {"last_detection": None}, {"last_camera_frame": float("nan")}, {"pid": 732}):
            with self.subTest(patch=patch), self.assertRaises(Hold):
                def health():
                    return {**synthetic_health(), "last_camera_frame": 10, "last_detection": 10, **patch}
                state = acquire(fixture(T), synthetic_db, health, lambda: 30, lambda: T, lambda: 10)
                Observer("run", T, T + 60000).sample(state, T)
