"""Test-only interlock. No client, signing key, service control or network."""
from __future__ import annotations

import os
from pathlib import Path
import secrets
import select
import subprocess
import sys

from observer import Hold, Observer, PINS, STEPS, digest, integer, now, packet, require, send, wire


class Gate:
    """Only the supervisor owns the observer's private return pipe."""
    def __init__(self, run, start, deadline):
        require(integer(start) and integer(deadline) and start < deadline <= start + 60000, "budget")
        self.run, self.start, self.deadline = run, start, deadline
        self.last, self.ordinal, self.pending, self.closed = start, 0, None, False

    def challenge(self, op, intent, t):
        require(not self.closed, "closed gate")
        self.closed = True
        require(self.pending is None and STEPS[self.ordinal] == op, "out of order")
        require(integer(t) and self.last <= t < self.deadline, "request time")
        self.pending = {"run": self.run, "ordinal": self.ordinal, "op": op, "issued": t,
                        "nonce": secrets.token_hex(16), "intent": digest(intent)}
        self.closed = False
        return dict(self.pending)

    def consume(self, proof, intent, t):
        require(not self.closed, "closed gate")
        self.closed = True
        c, self.pending = self.pending, None
        require(c is not None and type(proof) is dict, "unsolicited evidence")
        require(set(proof) == {"challenge", "checked", "oldest", "deadline", "state", "sample", "pins"}, "observer fault")
        require(wire(proof["challenge"]) == wire(c) and digest(intent) == c["intent"], "wrong run or intent")
        checked, oldest = proof["checked"], proof["oldest"]
        require(all(integer(x) for x in (t, checked, oldest, proof["deadline"])) and
                proof["deadline"] == self.deadline and c["issued"] <= checked <= t < self.deadline and
                t - c["issued"] < 1000 and oldest <= checked and t - oldest <= 2000, "stale evidence")
        # Recompute the complete single-sample verdict. Only the observer
        # holds continuous history between challenges. The pipe, not the
        # digest, identifies the sole permitted writer.
        replay = Observer(self.run, c["issued"], self.deadline)
        replay.seq = self.ordinal
        require(wire(replay.sample(proof["state"], checked, c)) == wire(proof), "inconsistent evidence")
        self.ordinal += 1
        self.last, self.closed = t, self.ordinal == len(STEPS)


def claim(root, binding):
    # A fixed one-encounter slot in a private test directory. Even a torn
    # claim blocks a second process, including on restart with another owner.
    try:
        fd = os.open(root / "claimed", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError as exc:
        raise Hold("slot already occupied") from exc
    with os.fdopen(fd, "wb") as f:
        f.write(wire({"binding": binding, "default": "HOLD"}) + b"\n")
        f.flush()
        os.fsync(f.fileno())
    directory = os.open(root, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def journal(root, **record):
    with (root / "trace").open("ab") as log:
        log.write(wire(record) + b"\n")
        log.flush()
        os.fsync(log.fileno())


def child(*args):
    return subprocess.Popen([sys.executable, "-I", "-B", *args], env={},
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, close_fds=True)


def reap(p):
    if p is not None:
        if p.poll() is None:
            p.kill()  # Only a direct, unreaped synthetic child, never an observed PID.
        p.wait()
        p.stdin.close()
        p.stdout.close()


def exercise(root: Path, scenario="healthy", budget=60000):
    """Simulate one run. Never accepts executable paths or observation data."""
    binding = {"device": PINS["device"], "boot": PINS["boot"], "grant": "fixture-grant",
               "kiosk": "fixture-registration-3", "owner": secrets.token_hex(16),
               "monitor_epoch": secrets.token_hex(16), "bench_epoch": secrets.token_hex(16),
               "protocol": "fwg-bench-v2", "manifest": "fixture-manifest", "pins": digest(PINS)}
    claim(root, binding)
    watcher = dummy = None
    dispatched = []
    try:
        require(scenario in {"healthy", "idle-fault", "drift", "late-clock", "bench-exit",
                             "freeze", "truncated", "crash", "competitor"}, "unknown fixture")
        require(integer(budget), "invalid budget")
        start = now()
        deadline = start + min(60000, budget)
        run = digest([binding, start, deadline])
        gate = Gate(run, start, deadline)
        journal(root, run=run, start=start, deadline=deadline)
        watcher = child(str(Path(__file__).with_name("observer.py")))
        send(watcher.stdin.fileno(), {"scenario": scenario, "run": run, "start": start, "deadline": deadline})
        stream = watcher.stdout.fileno()
        remaining = min(deadline, start + 1000) - now()
        require(remaining > 0 and select.select([stream], [], [], remaining / 1000)[0] and
                packet(stream) == {"ready": run}, "startup")
        for op in STEPS:
            if op == "preflight":
                # A fixed inert stand-in. It only consumes bytes until EOF.
                dummy = child("-c", "import sys; sys.stdin.buffer.read()")
            if op == "restored":
                dummy.stdin.close()
                require(dummy.wait(timeout=0.5) == 0, "bench exit")
                reap(dummy)
                dummy = None
            if op == "open" and scenario == "idle-fault":
                require(not select.select([stream], [], [], 0.65)[0], "idle monitor failure")
            if op == "open" and scenario == "bench-exit":
                dummy.kill()
                dummy.wait()
            intent = {"synthetic": True, "op": op, "run": run}
            journal(root, intent=digest(intent), op=op)
            challenge = gate.challenge(op, intent, now())
            send(watcher.stdin.fileno(), challenge)
            timeout = min(challenge["issued"] + 1000, deadline) - now()
            require(timeout > 0 and select.select([stream], [], [], timeout / 1000)[0], "monitor timeout")
            proof = packet(stream)
            if isinstance(proof, dict) and "fault" in proof:
                raise Hold("monitor fault: " + str(proof["fault"]))
            if op != "restored":
                require(watcher.poll() is None, "monitor exited")
            if dummy is not None:
                require(dummy.poll() is None, "bench exited")
            gate.consume(proof, intent, now())
            # Recheck at the last local boundary after validation work.
            final = now()
            require(final < deadline and final - challenge["issued"] < 1000 and
                    final - proof["oldest"] <= 2000, "dispatch expired")
            if op in STEPS[1:7]:
                # Only a simulation marker, never a wire body or authorization.
                require(os.write(dummy.stdin.fileno(), b".") == 1, "bench interrupted")
                dispatched.append(op)
            journal(root, observed=op, proof=proof)
        require(watcher.wait(timeout=0.5) == 0 and gate.closed and
                gate.ordinal == len(STEPS) and now() < deadline, "incomplete restoration")
        journal(root, result="SYNTHETIC_ONLY", remote="UNCONTACTED", steps=dispatched)
        return dispatched
    except BaseException as exc:
        reap(dummy)
        dummy = None
        journal(root, result="HOLD", remote="UNKNOWN", restoration="UNVERIFIED",
                fault=str(exc) if isinstance(exc, Hold) else type(exc).__name__, steps=dispatched)
        raise Hold("synthetic run stopped") from exc
    finally:
        reap(dummy)
        reap(watcher)


if __name__ == "__main__":
    # No standalone connected or configurable run mode.
    sys.exit("Offline test module only")
