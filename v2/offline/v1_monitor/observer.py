"""Synthetic, socketless V1 observer. No platform probes or client imports."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import select
import sys
import time

STEPS = ("baseline", "preflight", "open", "snapshot", "confirm_cache",
         "rejection", "finish", "after_finish", "restored")
SOURCES = ("service", "watchdog", "inventory", "health", "queues", "resources",
           "clock", "persistent")
# All numbers and identities below are invented test policy, not Pi defaults.
PINS = {
    "device": "fixture-device-3", "boot": "fixture-boot", "unit": "fw-gatekeeper-kiosk.service",
    "active": "active", "sub": "running", "enabled": True, "result": "success",
    # Installed release-launcher topology. The scanner child owns UI and camera.
    "main_pid": 729, "start_ticks": 810, "invocation": "fixture-invocation",
    "scanner_pid": 731, "scanner_start": 815, "scanner_parent": 729,
    "launch_marker": [[729, 810], [731, 815]], "cgroup": "fixture-v1-unit",
    "restart_policy": "always/5s", "restarts": 2, "unit_revision": 13, "release": "fixture-release", "trial": False,
    "watchdog_oneshot": "inactive/success", "timer": "active/waiting", "timer_enabled": True, "watchdog_result": "success",
    "watchdog_target": "fw-gatekeeper-kiosk.service", "restart_pending": False,
    "ui_status": "ok", "health_pid": 731, "generation": "fixture-process", "camera_generation": 4,
    "known_workers": 4, "camera_ok": True, "model_ok": True, "policy_ok": True, "degraded": None,
    "health_fault_epoch": 10, "sync_online": True, "sync_auth_ok": True, "auth_faults": [],
    "queued_logs": 0, "retryable_logs": 0, "rejected_logs": 0,
    "queued_attempts": 0, "rejected_attempts": 0, "queue_fault_epoch": 9,
    "port_owners": [["127.0.0.1", 5555, 731, 815]],
    "camera_owners": [["fixture-capture-set", 731, 815]], "inventory_complete": True,
    "v2_service": "inactive/disabled", "v2_display": "inactive/disabled",
    "v2_autostart": False, "competitors": [], "resource_fault_epoch": 7,
    "persistent_digest": "fixture-unit-dropins-config-boot-display", "settings_epoch": 8,
    "ntp": True, "ntp_source": "uncached-fixture", "clock_step_epoch": 4,
    "throttled": False, "oom_count": 0,
}
LIMITS = {"free_mib": (512, 16384), "cpu_permille": (0, 800),
          "temp_mc": (0, 75000), "ntp_error_ms": (0, 100), "watchdog_due_ms": (1, 35000)}


class Hold(Exception):
    """No further simulation steps may be authorized."""


def require(ok, reason):
    if not ok:
        raise Hold(reason)


def wire(value):
    return json.dumps(value, allow_nan=False, separators=(",", ":"), sort_keys=True).encode()


def digest(value):
    return hashlib.sha256(wire(value)).hexdigest()


def now():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def integer(x):
    return type(x) is int and x >= 0


def fixture(t):
    return {**copy.deepcopy(PINS), "free_mib": 1024, "cpu_permille": 200, "temp_mc": 45000,
            "ntp_error_ms": 25, "watchdog_due_ms": 30000 - t % 30000,
            "sampled": dict.fromkeys(SOURCES, t), "frame": t, "detection": t,
            "wall": t + 1800000000000, "monotonic": t}


class Observer:
    """Any incomplete check leaves this instance permanently closed."""
    def __init__(self, run, start, deadline):
        require(integer(start) and integer(deadline) and start < deadline <= start + 60000, "budget")
        self.run, self.start, self.deadline = run, start, deadline
        self.closed, self.seq = False, 0
        self.last = self.anchor = self.due = None

    def sample(self, state, t, challenge=None):
        require(not self.closed, "sealed observer")
        self.closed = True
        require(integer(t) and self.start <= t < self.deadline, "deadline")
        require(type(state) is dict and state.keys() == fixture(t).keys(), "incomplete observation")
        # Canonical bytes distinguish false from 0 and true from 1.
        for field, expected in PINS.items():
            require(wire(state[field]) == wire(expected), field)
        for field, (lo, hi) in LIMITS.items():
            value = state[field]
            require(integer(value) and lo <= value <= hi, field)
        stamps = state["sampled"]
        require(type(stamps) is dict and stamps.keys() == set(SOURCES), "source coverage")
        times = {**stamps, "frame": state["frame"], "detection": state["detection"]}
        for name, value in times.items():
            require(integer(value) and 0 <= t - value <= 2000, "stale or future " + name)
        due = t + state["watchdog_due_ms"]
        if self.due is not None:
            # Exact synthetic timer. Do not infer real systemd scheduling jitter.
            require(due == self.due + (30000 if t >= self.due else 0), "timer discontinuity")
        self.due = due
        wall, mono = state["wall"], state["monotonic"]
        require(integer(wall) and integer(mono), "clock")
        if self.last is not None:
            previous, old_wall, old_mono, old_times = self.last
            require(0 <= t - previous <= 1000, "observation gap")
            require(wall >= old_wall and mono >= old_mono, "clock rollback")
            require(all(times[k] >= v for k, v in old_times.items()), "source rollback")
        else:
            require(t - self.start <= 1000, "late baseline")
            self.anchor = wall - t, mono - t
        require(abs(wall - t - self.anchor[0]) <= 100 and
                abs(mono - t - self.anchor[1]) <= 25, "clock step or suspend")
        if challenge is not None:
            require(challenge["run"] == self.run and challenge["ordinal"] == self.seq and
                    self.seq < len(STEPS) and challenge["op"] == STEPS[self.seq], "wrong challenge")
            issued = challenge["issued"]
            require(integer(issued) and self.start <= issued < min(stamps.values()), "cached evidence")
            require(t - issued < 1000, "late challenge")
            self.seq += 1
        self.last = t, wall, mono, times
        self.closed = self.seq == len(STEPS)
        if challenge is not None:
            return {"challenge": challenge, "checked": t, "oldest": min(times.values()),
                    "deadline": self.deadline, "state": state, "sample": digest(state), "pins": digest(PINS)}


def packet(fd):
    # Private pipe, one atomic write below PIPE_BUF, at most one outstanding request.
    raw = os.read(fd, 4096)
    require(0 < len(raw) < 4096 and raw.endswith(b"\n"), "broken pipe")
    result = json.loads(raw)
    require(wire(result) + b"\n" == raw, "bad frame")
    return result


def send(fd, message):
    raw = wire(message) + b"\n"
    require(len(raw) < 4096 and os.write(fd, raw) == len(raw), "short write")


def simulate():
    # Scenario is fixed by the test supervisor, never by a guarded client.
    setup = packet(0)
    observer = Observer(setup["run"], setup["start"], setup["deadline"])
    scenario = setup["scenario"]
    send(1, {"ready": observer.run})
    while True:
        ready = select.select([0], [], [], 0.25)[0]
        c = packet(0) if ready else None
        if c and now() <= c["issued"]:
            time.sleep(0.002)  # Issue and fresh acquisition must be distinguishable.
        tick = now()
        state = fixture(tick)
        if scenario == "idle-fault" and c is None and observer.seq:
            state["camera_ok"] = False
        if c and c["op"] == "restored" and scenario == "drift":
            state["settings_epoch"] += 1
        if c and c["op"] == "after_finish" and scenario == "late-clock":
            state["ntp"] = False
        if c and c["op"] == "open":
            if scenario == "freeze":
                time.sleep(10)
            if scenario == "truncated":
                os.write(1, b"{")
                return
            if scenario == "crash":
                os._exit(43)
            if scenario == "competitor":
                state["competitors"] = ["unmanaged-v2"]
        proof = observer.sample(state, tick, c)
        if proof is not None:
            send(1, proof)
            if observer.closed:
                return


if __name__ == "__main__":
    try:
        simulate()
    except Hold as fault:
        try:
            send(1, {"fault": str(fault)})
        except BrokenPipeError:
            pass
        sys.exit(1)
