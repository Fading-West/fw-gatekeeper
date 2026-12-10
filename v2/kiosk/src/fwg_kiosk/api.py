"""Kiosk HTTP client (CONTRACT 6): POST JSON, Bearer device credential, clock header. stdlib only."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Callable

from .config import constants
from .store import wall_ms


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str = "", details=None):
        super().__init__(f"{status} {code}: {message}")
        self.status, self.code, self.message, self.details = status, code, message, details


class Api:
    def __init__(self, server_url: str, token: Callable[[], str], clock_ms: Callable[[], int] = wall_ms):
        K = constants()["kioskProtocol"]
        self.base = server_url.rstrip("/") + K["apiPrefix"]
        self.token, self.clock_ms = token, clock_ms
        self.clock_header, self.timeout = K["clockHeader"], K["httpTimeoutSeconds"]

    def post(self, path: str, body: dict) -> dict:
        req = urllib.request.Request(
            self.base + path, data=json.dumps(body).encode(), method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.token()}",
                     self.clock_header: str(self.clock_ms())})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                err = json.loads(e.read() or b"{}").get("error") or {}
            except (ValueError, AttributeError):
                err = {}
            raise ApiError(e.code, err.get("code", "HTTP_ERROR"), err.get("message", ""), err.get("details")) from None
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
            raise ApiError(0, "NETWORK", str(e)) from None
