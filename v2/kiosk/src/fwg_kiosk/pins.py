"""Supervisor PINs at the kiosk: the lossy local verifier (CONTRACT 6.7) and the per-kiosk lockout (R-PIN-02).

Kiosks hold only the top `bits` bits of PBKDF2-HMAC-SHA256(pin, verifier salt), never the server's hash.
That rejects ~4095 of 4096 wrong PINs at the pad, so supervisor mode works offline, but a stolen kiosk
yields hundreds to thousands of candidate PINs, not the PIN. Everything supervisor mode can do that
matters (manual punches, enrollment) carries the PIN to the server, which checks its full hash.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import threading
import time
from typing import Callable

from .config import constants


def pin_hash(pin: str, salt: bytes, iterations: int) -> bytes:
    """The server-side hash (domain/digest.ts); kiosks never hold one. Kept for the shared vector."""
    P = constants()["pin"]
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, iterations, P["hashBytes"])


def verifier(pin: str, salt: bytes, iterations: int, bits: int) -> int:
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, iterations, 4)
    return int.from_bytes(dk, "big") >> (32 - bits)


def well_formed(pin: str) -> bool:
    P = constants()["pin"]
    return pin.isascii() and pin.isdigit() and P["minLength"] <= len(pin) <= P["maxLength"]


def fits(pin: str, sup: dict) -> bool:
    """True when `pin` gives this supervisor's verifier (the right PIN, or ~1 in 2^bits wrong ones)."""
    got = verifier(pin, base64.b64decode(sup["salt"]), sup["iterations"], sup["bits"])
    return hmac.compare_digest(got.to_bytes(4, "big"), int(sup["verifier"]).to_bytes(4, "big"))


class PinPad:
    """Checks a PIN against the supervisors' verifiers; 5 failures lock the pad for 300 s."""

    def __init__(self, supervisors: Callable[[], list[dict]], clock: Callable[[], float] = time.monotonic):
        P = constants()["pin"]
        self._supervisors, self._clock = supervisors, clock
        self.max_failures, self.lockout_s = P["maxFailedAttempts"], P["lockoutSeconds"]
        self.failures, self.locked_until = 0, 0.0
        self._lock = threading.Lock()

    def retry_after(self) -> int:
        return max(0, int(self.locked_until - self._clock() + 0.999))

    def check(self, pin: str, member_id: str | None = None) -> tuple[list[dict], int]:
        """Returns (every supervisor the PIN fits, seconds locked); `member_id` narrows it to one.

        More than one fit is possible with a lossy verifier: the caller asks who is there.
        Verification and counting are atomic.
        """
        with self._lock:
            if self.locked_until > self._clock():
                return [], self.retry_after()
            found = []
            if well_formed(pin):
                found = [s for s in self._supervisors()
                         if (member_id is None or s["member_id"] == member_id) and fits(pin, s)]
            if found:
                self.failures = 0
                return found, 0
            self.failures += 1
            if self.failures >= self.max_failures:
                self.failures, self.locked_until = 0, self._clock() + self.lockout_s
            return [], self.retry_after()
