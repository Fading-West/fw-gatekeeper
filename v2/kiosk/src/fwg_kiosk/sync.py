"""Sync thread (CONTRACT 8): heartbeat -> supervisors -> roster -> punches -> attempts, every 30 s."""

from __future__ import annotations

import logging
import random
import threading
from typing import Callable

from .api import Api, ApiError
from .config import constants
from .store import Store

log = logging.getLogger("fwg_kiosk.sync")


class Backoff:
    """5 s doubling to 5 min, jitter +-20% (CONTRACT 6)."""

    def __init__(self, rand: Callable[[], float] = random.random):
        self.n, self.rand = 0, rand

    def next(self) -> float:
        base = min(5.0 * 2 ** min(self.n, 10), 300.0)  # capped: 2.0 ** 1024 overflows a float
        self.n += 1
        return base * (0.8 + 0.4 * self.rand())

    def reset(self) -> None:
        self.n = 0


class Sync:
    def __init__(self, store: Store, api: Api, *, health: Callable[[], dict], ntp_synced: Callable[[], bool],
                 on_roster: Callable[[], None], on_settings: Callable[[dict], None], interval: float | None = None,
                 on_supervisors: Callable[[], None] = lambda: None):
        self.store, self.api = store, api
        self.health, self.ntp_synced, self.on_roster, self.on_settings = health, ntp_synced, on_roster, on_settings
        self.on_supervisors = on_supervisors
        self.interval = interval or constants()["kioskProtocol"]["syncIntervalSeconds"]
        self.backoff = Backoff()
        self.status = {"online": False, "authorized": True, "lastOkAt": None, "error": None,
                       "clockStatus": None, "clockOffsetMs": None}
        self._stop = threading.Event()
        self._wake = threading.Event()

    # ------------------------------------------------------------------ one cycle
    def cycle(self) -> bool:
        """Returns True when everything ran. A failure stops the rest of this cycle."""
        try:
            health = self.health()
            hb = self.api.post("/heartbeat", {"ntpSynced": self.ntp_synced(), "health": health})
            k = hb["kiosk"]
            settings = {"kioskId": k["id"], "name": k["name"], "direction": k["direction"],
                        "livenessRequired": k["livenessRequired"], "matchThreshold": k["matchThreshold"],
                        "minMargin": k["minMargin"], "timezone": hb["factory"]["timezone"],
                        "modelVersion": hb["modelVersion"]}
            if settings != self.store.meta("settings"):
                self.store.set_meta("settings", settings)
                self.on_settings(settings)
            self.status.update(clockStatus=hb.get("clockStatus"), clockOffsetMs=hb.get("clockOffsetMs"))
            if hb.get("supervisorsDigest") != self.store.meta("supervisors_digest"):
                res = self.api.post("/supervisors", {})
                self.store.replace_supervisors(res["supervisors"], res["digest"], res.get("sealingKey"))
                self.on_supervisors()
            applied = hb.get("rosterAppliedSequence")
            local = self.store.meta("roster_sequence")
            # A restored cache or one from before revision tracking needs an authoritative refresh.
            behind = applied is not None and (local is None or local < applied)
            if behind or not self.store.meta("roster_applied") or applied is None or hb["rosterSequence"] > applied:
                try:
                    self.sync_roster(force_full=behind)
                except ApiError as e:
                    if e.status != 409:
                        raise
                    # The roster kept changing mid-receipt (bulk edit, import): upload punches anyway, retry next cycle.
                    log.warning("roster still changing (%s); retrying next cycle", e.code)
            self.upload("outbox_punches", "/punches", "punches")
            queued = self.store.counts()["queuedPunches"]
            if health.get("queuedPunches") and not queued:
                # The heartbeat above counted punches that are now uploaded; without a fresh one the
                # dashboard shows "punches waiting to upload" until the next cycle after every scan.
                self.api.post("/heartbeat", {"ntpSynced": self.ntp_synced(), "health": self.health()})
            # The server links an attempt's punchKey only if that punch is already there. A manual punch
            # waiting for a retry has no attempt, so it never holds attempts back.
            if not self.store.due_punches():
                self.upload("outbox_attempts", "/attempts", "attempts")
            self.store.prune()
        except ApiError as e:
            log.warning("sync stopped: %s", e)
            self.status.update(online=e.status not in (0,) and e.status < 500, error=e.code,
                               authorized=e.status != 401)
            return e.status == 401  # 401: try again next cycle, not with backoff
        except Exception:
            log.exception("sync stopped")
            self.status.update(error="SYNC_FAILED")
            return False
        self.status.update(online=True, authorized=True, error=None, lastOkAt=self.store.clock_ms())
        return True

    def sync_roster(self, *, force_full: bool = False) -> None:
        """Pages -> one SQLite transaction -> reload matcher -> ack. A 409 restarts from cursor null once."""
        for attempt in range(2):
            try:
                # No local roster yet (new or wiped data dir): the server's applied sequence is not ours.
                first = {"cursor": None} if self.store.meta("roster_applied") and not force_full else {"cursor": None, "full": True}
                page = self.api.post("/roster", first)
                receipt, mode, workers = page["receipt"], page["mode"], list(page["workers"])
                if type(receipt.get("sequence")) is not int or not receipt.get("id"):
                    raise ValueError("invalid roster receipt")
                if first.get("full") and mode != "full":
                    raise ValueError("expected a full roster")
                cursors = set()
                while not page["done"]:
                    if not page["cursor"] or page["cursor"] in cursors:
                        raise ValueError("invalid roster continuation")
                    cursors.add(page["cursor"])
                    page = self.api.post("/roster", {"cursor": page["cursor"], "receiptId": receipt["id"]})
                    if page["receipt"] != receipt or page["mode"] != mode:
                        raise ValueError("roster receipt changed during pagination")
                    workers += page["workers"]
                self.store.apply_roster(mode, workers, receipt["sequence"])
                self.on_roster()
                self.api.post("/roster/ack", {"receiptId": receipt["id"]})
                return
            except ApiError as e:
                if e.status != 409 or attempt:
                    raise
                log.info("roster receipt replaced (%s); restarting", e.code)

    def upload(self, table: str, path: str, field: str) -> None:
        batch = constants()["kioskProtocol"]["maxBatch"]
        while rows := self.store.pending(table, batch, wait_for_punches=(table == "outbox_attempts")):
            results = self.api.post(path, {field: rows}).get("results") or []
            sent = {r["key"] for r in rows}
            self.store.apply_results(table, [r for r in results if r.get("key") in sent])
            if len(rows) < batch or len({r.get("key") for r in results} & sent) < len(rows):
                return  # rows without a result stay pending until the next cycle

    # ------------------------------------------------------------------ thread
    def wake(self) -> None:
        self._wake.set()

    def run(self) -> None:
        while not self._stop.is_set():
            ok = self.cycle()
            delay = self.interval if ok else self.backoff.next()
            if ok:
                self.backoff.reset()
            self._wake.wait(delay)
            self._wake.clear()

    def start(self) -> threading.Thread:
        t = threading.Thread(target=self.run, name="fwg-sync", daemon=True)
        t.start()
        return t

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
