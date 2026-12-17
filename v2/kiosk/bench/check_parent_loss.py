"""Linux-only subprocess integration. Run under bench-offline.py with seccomp."""
import ctypes
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile

if os.environ.get("FWG_OFFLINE_TEST") != "seccomp-v2" or not sys.flags.isolated:
    sys.exit("isolated tests only")

# Adopt the synthetic grandchild only inside this disposable test process.
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    sys.exit("subreaper unavailable")
worker = Path(__file__).with_name("worker.py")
with tempfile.TemporaryDirectory() as cache:
    # Keep the input pipe open here, so an EOF cannot make the test pass.
    read_fd, write_fd = os.pipe()
    report_fd, send_fd = os.pipe()
    parent = os.fork()
    if parent == 0:
        os.close(report_fd)
        env = dict(os.environ, FWG_PARENT_PID=str(os.getpid()), FWG_FIXTURE_CHILD="offline-v2",
                   OPENBLAS_NUM_THREADS="1")
        child = subprocess.Popen([sys.executable, "-I", "-B", str(worker)],
                                 cwd=cache, env=env, stdin=read_fd, stdout=subprocess.PIPE)
        if select.select([child.stdout], [], [], 6)[0]:
            raw = child.stdout.readline(4096)
            if raw and json.loads(raw)["kind"] == "ready":
                os.write(send_fd, str(child.pid).encode())
        os._exit(0)
    os.close(read_fd)
    os.close(send_fd)
    signal.alarm(12)
    try:
        ready = os.read(report_fd, 32)
        assert ready and os.waitpid(parent, 0)[1] == 0
        pid, status = os.waitpid(int(ready), 0)
        assert os.waitstatus_to_exitcode(status) == -signal.SIGKILL
        assert not (Path(cache) / "kiosk.db").exists()
        print("PASS parent loss killed the waiting synthetic worker with stdin held open")
    finally:
        os.close(write_fd)
        os.close(report_fd)
        signal.alarm(0)
