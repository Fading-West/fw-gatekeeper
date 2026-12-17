"""Offline observer. Only invented providers and private stdio. No live adapter switch."""
import json
from pathlib import Path
import select
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from observer import Observer, digest, fixture, now, require
from sources import acquire, kernel_clock
from supervisor import Gate


def synthetic_db(fault=False):
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE attendance_log(synced INTEGER);
        CREATE TABLE attendance_rejections(released_at TEXT);
        CREATE TABLE recognition_attempts(synced INTEGER);
        CREATE TABLE recognition_rejections(released_at TEXT);
    """)
    if fault:
        db.execute("INSERT INTO recognition_attempts VALUES(0)")
        db.commit()
    return db


def synthetic_health():
    t = time.monotonic()
    return dict(status="ok", pid=731, supervisor_boot_nonce="fixture-process",
                camera_generation=4, detection_generation=4, last_camera_frame=t, last_detection=t,
                camera_ok=True, model_ok=True, known_workers=4, policy_ok=True,
                degraded_reason=None, sync_online=True, sync_auth_ok=True, sync_auth_faults=[],
                queued_logs=0, rejected_logs=0, retryable_logs=0, queued_attempts=0, rejected_attempts=0)


def stream(scenario):
    start = now()
    gate = observer = None
    while True:
        ready = select.select([0], [], [], 0.20)[0]
        challenge = pulse = None
        if ready:
            raw = sys.stdin.buffer.readline(1024)
            if not raw:
                return
            intent = json.loads(raw)
            if gate is None:
                gate = Gate(intent["run"], start, start + 60000)
                observer = Observer(gate.run, start, gate.deadline)
            require(intent["run"] == gate.run, "run")
            if intent["op"] == "worker":
                require(4 <= observer.seq <= 6, "worker outside encounter")
                pulse = now()
            else:
                challenge = gate.challenge(intent["op"], intent, now())
            time.sleep(0.002)
        elif not gate:
            require(now() - start < 1000, "late baseline")
            continue
        op = "worker" if pulse is not None else challenge["op"] if challenge else None
        if op == "open" and scenario == "stall":
            time.sleep(10)

        def query(tx):
            tx._obj.maxerror = 25000
            return 5 if scenario == "clock" and op == "open" else 0

        def health():
            h = synthetic_health()
            if scenario == "camera" and op == "snapshot":
                h.update(camera_generation=5, detection_generation=5)
            if scenario == "late" and op == "restored":
                h.update(camera_ok=False)
            return h

        queued = (scenario, op) in (("queue", "open"), ("local", "worker"))
        state = acquire(fixture(now()), lambda: synthetic_db(queued),
                        health, lambda: kernel_clock(query))
        if scenario == "idle" and not op and observer.seq >= 2:
            state["competitors"] = ["second capture process"]
        tick = now()
        state["watchdog_due_ms"] = 30000 - tick % 30000
        proof = observer.sample(state, tick, challenge)
        if pulse is not None:
            stamps = state["sampled"].values()
            require(pulse < min(stamps) and tick - pulse < 1000, "late worker check")
            proof = dict(intent=intent, state=state, oldest=min(*stamps, state["frame"], state["detection"]))
        elif proof:
            gate.consume(proof, intent, now())
        if proof:
            print(json.dumps(dict(digest=digest(proof), age=now() - proof["oldest"],
                                  remaining=gate.deadline - now())), flush=True)
            if gate.closed:
                return
        else:
            print("alive", flush=True)


if __name__ == "__main__":
    stream(sys.argv[1])
