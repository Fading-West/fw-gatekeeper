"""In-memory stand-in for the Convex kiosk HTTP API (CONTRACT 6), for tests and the simulator demo.

    uv run python tests/fake_server.py --port 3299 --image face.png
seeds one worker whose template is the fake pipeline's embedding of face.png and a supervisor
with PIN 482913, then prints every request. Like the real server it hands out lossy PIN verifiers
and the (repo TEST) sealing key, and checks sealed manual-punch PINs.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from fwg_kiosk import pins, sealing  # noqa: E402
from fwg_kiosk.config import constants  # noqa: E402

C = constants()
TOKEN = C["kioskProtocol"]["credentialPrefix"] + "A" * 43
MODEL = C["face"]["modelVersion"]
PIN_FIXTURE = json.loads((Path(__file__).resolve().parents[2] / "spec/fixtures/pin.json").read_text())
SEALING_PUBLIC = PIN_FIXTURE["sealing"]["publicKey"]


def sealing_private_key():
    from cryptography.hazmat.primitives.asymmetric import rsa
    j = PIN_FIXTURE["sealing"]["privateJwk"]
    n = {k: sealing._b64url_int(j[k]) for k in ("n", "e", "d", "p", "q", "dp", "dq", "qi")}
    return rsa.RSAPrivateNumbers(n["p"], n["q"], n["d"], n["dp"], n["dq"], n["qi"],
                                 rsa.RSAPublicNumbers(n["e"], n["n"])).private_key()


def template_b64(vec) -> str:
    import numpy as np
    return base64.b64encode(np.asarray(vec, dtype="<f4").tobytes()).decode()


def worker(wid: str, name: str, vec=None, *, active=True, sequence=1, department="Framing") -> dict:
    return {"id": wid, "name": name, "employeeId": None, "department": department, "active": active,
            "sequence": sequence, "template": {"modelVersion": MODEL, "embedding": template_b64(vec)}
            if vec is not None and active else None}


def supervisor(member_id="m1", name="Dana Lee", pin: str | None = None, salt: bytes | None = None) -> dict:
    """m1 has the fixture verifier (PIN 482913); others get their own salt and, by default, PIN 135790.

    `pin` is not part of the server's payload: the fake keeps it to check sealed manual punches.
    """
    V = PIN_FIXTURE["verifier"]
    pin = pin or (V["pin"] if member_id == "m1" else "135790")
    salt = salt or (base64.b64decode(V["salt"]) if member_id == "m1" else hashlib.sha256(member_id.encode()).digest()[:16])
    return {"memberId": member_id, "name": name, "role": "supervisor", "_pin": pin,
            "pin": {"algorithm": "pbkdf2-sha256-trunc", "iterations": V["iterations"], "salt": base64.b64encode(salt).decode(),
                    "bits": V["bits"], "verifier": pins.verifier(pin, salt, V["iterations"], V["bits"])}}


class FakeConvex:
    def __init__(self, workers=(), supervisors=(), *, page_size=200, kiosk=None):
        self.workers = {w["id"]: w for w in workers}
        self.supervisors = list(supervisors)
        self.sealing_key: dict | None = SEALING_PUBLIC
        self._private = sealing_private_key()
        self.page_size = page_size
        self.kiosk = {"id": "k1", "name": "Main Entry", "direction": "in", "livenessRequired": False,
                      "matchThreshold": C["recognition"]["matchThreshold"], "minMargin": C["recognition"]["minMargin"],
                      **(kiosk or {})}
        self.applied: int | None = None
        self.receipt: dict | None = None
        self.punches: dict[str, dict] = {}
        self.attempts: dict[str, dict] = {}
        self.requests: list[tuple[str, dict, dict]] = []
        self.fail: dict[str, list[int]] = {}  # path -> statuses to return next (one per request)
        self.drop_results: set[str] = set()  # keys whose result row is omitted
        self.reject: dict[str, str] = {}  # key -> code
        self.retry: dict[str, dict] = {}  # key -> {"code", "retryAfterMs"?}: CONTRACT 6.4 "retry"
        self.health: dict | None = None  # last heartbeat health
        self.known_pins: dict[str, str] = {}
        self.on_request = None
        self.lock = threading.Lock()

    @property
    def sequence(self) -> int:
        return max((w["sequence"] for w in self.workers.values()), default=0)

    def handle(self, path: str, body: dict, headers: dict) -> tuple[int, dict]:
        with self.lock:
            self.requests.append((path, body, headers))
            if self.on_request:
                self.on_request(path, body)
            if self.fail.get(path):
                status = self.fail[path].pop(0)
                return status, {"error": {"code": {401: "UNAUTHORIZED", 403: "PIN_INVALID", 409: "RECEIPT_UNKNOWN"}.get(status, "ERR"),
                                          "message": "test"}}
            if headers.get("Authorization") != f"Bearer {TOKEN}":
                return 401, {"error": {"code": "UNAUTHORIZED", "message": "no"}}
            clock = headers.get(C["kioskProtocol"]["clockHeader"])
            if not clock or not clock.isdigit():
                return 400, {"error": {"code": "INVALID_REQUEST", "message": "clock header"}}
            return getattr(self, "r_" + path.strip("/").replace("/", "_"))(body)

    def _sups(self):
        # Members stay known after they leave the list: their offline punches still upload (R-PUNCH-04).
        self.known_pins.update({s["memberId"]: s["_pin"] for s in self.supervisors if "_pin" in s})
        sups = [{k: v for k, v in s.items() if k != "_pin"} for s in sorted(self.supervisors, key=lambda s: s["memberId"])]
        return sups, hashlib.sha256(json.dumps({"sealingKey": self.sealing_key, "supervisors": sups}, sort_keys=True).encode()).hexdigest()

    def r_heartbeat(self, body):
        self.health = body.get("health")
        return 200, {"serverTimeMs": int(time.time() * 1000), "clockOffsetMs": 0, "clockStatus": "ok",
                     "kiosk": self.kiosk, "factory": {"timezone": "America/Chicago"}, "modelVersion": MODEL,
                     "rosterSequence": self.sequence, "rosterAppliedSequence": self.applied,
                     "supervisorsDigest": self._sups()[1]}

    def r_supervisors(self, body):
        sups, digest = self._sups()
        return 200, {"digest": digest, "supervisors": sups, "sealingKey": self.sealing_key}

    def manual_pin_code(self, row) -> str | None:
        """CONTRACT 6.4 in miniature: the sealed PIN must open, belong to this row, and be the supervisor's."""
        seal = row.get("pinSeal")
        if not seal:
            return "PIN_REQUIRED"
        self._sups()
        if row["supervisorId"] not in self.known_pins:
            return "UNKNOWN_SUPERVISOR"
        try:
            opened = sealing.open_seal(self._private, seal["ciphertext"])
        except Exception:
            return "PIN_SEAL_INVALID"
        bind = sealing.binding(kiosk_id=self.kiosk["id"], key=row["key"], worker_id=row["workerId"], type=row["type"],
                               occurred_at=row["occurredAt"], supervisor_id=row["supervisorId"],
                               clock_synced=row["clockSynced"])
        if opened.get("bind") != bind:
            return "PIN_SEAL_INVALID"
        return None if opened.get("pin") == self.known_pins[row["supervisorId"]] else "PIN_INVALID"

    def r_roster(self, body):
        if body.get("cursor") is None:
            since = None if body.get("full") else self.applied
            self.receipt = {"id": f"r_{len(self.requests)}", "sequence": self.sequence, "since": since}
        elif not self.receipt or body.get("receiptId") != self.receipt["id"]:
            return 409, {"error": {"code": "RECEIPT_UNKNOWN", "message": "restart"}}
        since = self.receipt["since"]
        rows = sorted((w for w in self.workers.values() if since is None or w["sequence"] > since),
                      key=lambda w: w["sequence"])
        start = int(body.get("cursor") or 0)
        page = rows[start:start + self.page_size]
        done = start + self.page_size >= len(rows)
        return 200, {"receipt": {"id": self.receipt["id"], "sequence": self.receipt["sequence"]},
                     "mode": "full" if since is None else "delta", "workers": page,
                     "cursor": None if done else str(start + self.page_size), "done": done}

    def r_roster_ack(self, body):
        if not self.receipt or body.get("receiptId") != self.receipt["id"]:
            return 409, {"error": {"code": "RECEIPT_UNKNOWN", "message": "restart"}}
        self.applied = max(self.applied or 0, self.receipt["sequence"])
        self.receipt = None
        return 200, {"appliedSequence": self.applied}

    def _ingest(self, rows, store, content_keys):
        results = []
        for row in rows:
            k = row["key"]
            if k in self.drop_results:
                continue
            if k in self.reject:
                results.append({"key": k, "status": "rejected", "code": self.reject[k], "message": "test"})
            elif k in self.retry:
                results.append({"key": k, "status": "retry", "message": "test", **self.retry[k]})
            elif content_keys and row.get("workerId") not in self.workers:
                results.append({"key": k, "status": "rejected", "code": "UNKNOWN_WORKER", "message": "unknown"})
            elif content_keys and row.get("source") == "manual" and k not in store and (code := self.manual_pin_code(row)):
                results.append({"key": k, "status": "rejected", "code": code, "message": "test"})
            elif k in store:
                same = all(store[k].get(f) == row.get(f) for f in content_keys)
                results.append({"key": k, "status": "duplicate" if same else "rejected",
                                **({} if same else {"code": "KEY_CONFLICT", "message": "conflict"})})
            else:
                store[k] = row
                results.append({"key": k, "status": "created"})
        return results

    def r_punches(self, body):
        res = self._ingest(body["punches"], self.punches, ("workerId", "type", "occurredAt", "source"))
        return 200, {"results": [{**r, "punchId": "p_" + r["key"][:6], "clockTrust": "ok"}
                                 if r["status"] != "rejected" else r for r in res]}

    def r_attempts(self, body):
        return 200, {"results": self._ingest(body["attempts"], self.attempts, ())}

    def r_enroll_revision(self, body):  # CONTRACT 6.6: stored as pending until approved in the dashboard
        if body.get("recover"):
            return 200, {"status": "cancelled"}
        return 200, {"status": "pending", "pendingId": "pe1", "workerId": body["worker"].get("id"), "expiresAt": 1,
                     "message": "Saved. It waits for approval."}

    # ------------------------------------------------------------------ http
    def start(self, port: int = 0) -> str:
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                prefix = C["kioskProtocol"]["apiPrefix"]
                status, out = fake.handle(self.path.removeprefix(prefix), body, dict(self.headers))
                data = json.dumps(out).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", port), H)
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


if __name__ == "__main__":
    import cv2

    from fwg_kiosk.fake_face import embedding_for

    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=3299)
    p.add_argument("--image", required=True)
    a = p.parse_args()
    fake = FakeConvex([worker("w1", "Ana Ruiz", embedding_for(cv2.imread(a.image)))], [supervisor()])
    fake.on_request = lambda path, body: print(path, json.dumps(body)[:300], flush=True)
    print("fake convex at", fake.start(a.port), "token", TOKEN, flush=True)
    threading.Event().wait()
