"""Supervisor PINs: PBKDF2-HMAC-SHA256 (CONTRACT 6.7) and the per-kiosk lockout (R-PIN-02)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import threading
import time
from typing import Callable

from .config import constants


def pin_hash(pin: str, salt: bytes, iterations: int) -> bytes:
    P = constants()["pin"]
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, iterations, P["hashBytes"])


def well_formed(pin: str) -> bool:
    P = constants()["pin"]
    return pin.isascii() and pin.isdigit() and P["minLength"] <= len(pin) <= P["maxLength"]


def verify(pin: str, salt_b64: str, hash_b64: str, iterations: int) -> bool:
    expected = base64.b64decode(hash_b64)
    return hmac.compare_digest(pin_hash(pin, base64.b64decode(salt_b64), iterations), expected)


class PinPad:
    """Checks a PIN against every supervisor; 5 failures lock the pad for 300 s."""

    def __init__(self, supervisors: Callable[[], list[dict]], clock: Callable[[], float] = time.monotonic):
        P = constants()["pin"]
        self._supervisors, self._clock = supervisors, clock
        self.max_failures, self.lockout_s = P["maxFailedAttempts"], P["lockoutSeconds"]
        self.failures, self.locked_until = 0, 0.0
        self._lock = threading.Lock()

    def retry_after(self) -> int:
        return max(0, int(self.locked_until - self._clock() + 0.999))

    def check(self, pin: str) -> tuple[dict | None, int]:
        """Returns (supervisor or None, seconds locked). Verification and counting are atomic."""
        with self._lock:
            if self.locked_until > self._clock():
                return None, self.retry_after()
            found = None
            if well_formed(pin):
                found = next((s for s in self._supervisors()
                              if verify(pin, s["salt"], s["hash"], s["iterations"])), None)
            if found:
                self.failures = 0
                return found, 0
            self.failures += 1
            if self.failures >= self.max_failures:
                self.failures, self.locked_until = 0, self._clock() + self.lockout_s
            return None, self.retry_after()
