"""Read-only evidence adapters. No path discovery, HTTP client or service control."""
import ctypes as c
import math
import sqlite3
import time

from observer import Hold, now, require

# One statement, one SQLite snapshot. Do not return or log any queue contents.
EMPTY = """
SELECT NOT EXISTS(SELECT 1 FROM attendance_log WHERE synced IS NOT 1),
       NOT EXISTS(SELECT 1 FROM attendance_rejections WHERE released_at IS NULL),
       NOT EXISTS(SELECT 1 FROM recognition_attempts WHERE synced IS NOT 1),
       NOT EXISTS(SELECT 1 FROM recognition_rejections WHERE released_at IS NULL)
"""


def queues(db):
    # Dedicated, newly opened connection per read. Never inherit an old snapshot.
    try:
        require(not db.in_transaction, "transaction")
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA busy_timeout=0")
        require(db.execute("PRAGMA query_only").fetchone() == (1,), "query_only")
        require(db.execute(EMPTY).fetchone() == (1, 1, 1, 1), "pending or quarantined")
    except sqlite3.Error as exc:
        raise Hold("queue unavailable") from exc
    finally:
        db.close()


class Timex(c.Structure):
    # Linux LP64 struct timex through status, plus unused tail space.
    _fields_ = [("modes", c.c_uint), ("offset", c.c_long), ("freq", c.c_long),
                ("maxerror", c.c_long), ("esterror", c.c_long), ("status", c.c_int),
                ("tail", c.c_byte * 256)]


def kernel_clock(read=None):
    require(c.sizeof(c.c_long) == 8 and Timex.status.offset == 40, "clock ABI")
    if read is None:
        read = c.CDLL(None).adjtimex
    tx = Timex()  # modes=0 is a query. maxerror and esterror are microseconds.
    require(read(c.byref(tx)) == 0 and tx.status & (0x40 | 0x1000) == 0, "clock unsynchronized")
    require(0 <= tx.esterror <= 100000 and 0 <= tx.maxerror <= 100000, "clock uncertainty")
    return (max(tx.maxerror, tx.esterror) + 999) // 1000


def acquire(state, open_db, health, clock, boot=now, mono=time.monotonic, wall=time.time):
    """Call only with independent providers. Stamp acquisition start, never cache receipt."""
    stamps = state["sampled"]
    stamps["queues"] = boot()
    queues(open_db())
    stamps["clock"] = boot()
    state.update(ntp=True, ntp_error_ms=clock(), wall=int(wall() * 1000))
    stamps["health"] = boot()
    h = health()
    # Conservative origin before the monotonic read. Round elapsed age up.
    origin = boot()
    m = mono()
    state.update(monotonic=int(m * 1000), ui_status=h["status"], health_pid=h["pid"],
                 generation=h["supervisor_boot_nonce"], camera_generation=h["camera_generation"],
                 known_workers=h["known_workers"], camera_ok=h["camera_ok"], model_ok=h["model_ok"],
                 policy_ok=h["policy_ok"], degraded=h["degraded_reason"], sync_online=h["sync_online"],
                 sync_auth_ok=h["sync_auth_ok"], auth_faults=h["sync_auth_faults"])
    require(type(h["detection_generation"]) is int and
            h["detection_generation"] == h["camera_generation"], "old detection")
    for key in ("queued_logs", "retryable_logs", "rejected_logs", "queued_attempts", "rejected_attempts"):
        state[key] = h[key]  # Contradictions with fresh SQL veto even if health is cached.
    for key, source in (("frame", "last_camera_frame"), ("detection", "last_detection")):
        ts = h[source]
        require(type(ts) in (float, int) and math.isfinite(ts) and 0 < ts <= m, source)
        state[key] = origin - math.ceil((m - ts) * 1000)
    return state
