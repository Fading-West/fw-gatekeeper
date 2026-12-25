"""Linux-only local verification. Use existing dependencies. No shell, .env or network."""
import ctypes as c
import errno
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

root = Path(__file__).resolve().parent.parent
os.chdir(root)
if any(root.glob(".env*local*")) or (root / ".env").exists() or (root / ".env.test").exists():
    sys.exit("Require a clean, isolated test worktree without dotenv files")
node = shutil.which("node")
if not node:
    sys.exit("Existing Node required")
env = {"PATH": str(Path(node).parent) + ":/usr/bin:/bin", "HOME": "/nonexistent",
       "CI": "1", "TZ": "UTC", "NO_COLOR": "1", "UV_USE_IO_URING": "0"}
# Restrict only this process and descendants. libseccomp sets no_new_privs.
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    sys.exit("seccomp unavailable")
for name in ("socket", "connect", "bind", "listen", "accept", "accept4", "io_uring_setup"):
    nr = lib.seccomp_syscall_resolve_name(name.encode())
    if nr < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, nr, 0):
        sys.exit("Cannot deny " + name)
if lib.seccomp_load(ctx):
    sys.exit("Cannot enforce socket denial")
lib.seccomp_release(ctx)
for family in (socket.AF_INET, socket.AF_INET6, socket.AF_UNIX):
    try:
        socket.socket(family)
    except PermissionError:
        continue
    sys.exit("Socket guard failed")
print("Socket creation denied (IPv4, IPv6, Unix). Local IPC socketpairs allowed.", flush=True)
suites = sys.argv[1:] or ["types", "lint", "domain", "test"]
if any(suite in ("client", "worker", "test") for suite in suites):
    env["FWG_OFFLINE_TEST"] = "seccomp-v2"
    for k in ("KIOSK_DEV_PYTHON", "FWG_NEGATIVE_PNG"):
        value = os.environ.get(k, "")
        if not Path(value).is_absolute() or not Path(value).is_file():
            sys.exit("Existing offline test input required: " + k)
        env[k] = value
commands = {
    "client": [["vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1", "--testTimeout=20000", "convex/benchClient.test.ts"]],
    "types": [["typescript/bin/tsc", "-p", p, "--noEmit"] for p in ("convex/tsconfig.json", "tsconfig.json")],
    "lint": [["eslint/bin/eslint.js", "convex/bench.ts", "convex/bench.test.ts", "convex/bench.hold.test.ts", "convex/http.ts",
              "convex/benchClient.test.ts", "convex/bench.helpers.ts", "scripts/bench-client.ts", "scripts/bench-monitor.ts", "convex/crons.ts",
              "convex/schema.ts", "convex/kiosks.ts", "convex/kioskApi.ts", "domain/digest.ts"]],
    "test": [["vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=2", "--project=convex", "--testTimeout=20000", "--silent"]],
    "domain": [["vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1", "domain/domain.test.ts"]],
    "bench": [["vitest/vitest.mjs", "run", "--pool=threads", "--maxWorkers=1", "convex/bench.test.ts", "convex/bench.hold.test.ts"]],
}
for suite in suites:
    if suite == "worker":
        subprocess.run([env["KIOSK_DEV_PYTHON"], "-I", "-B", "kiosk/bench/check_parent_loss.py"], env=env, check=True)
        subprocess.run([env["KIOSK_DEV_PYTHON"], "-I", "-B", "kiosk/bench/check_offline.py"], env=env, check=True)
        continue
    for script, *args in commands[suite]:
        print(script, *args, flush=True)
        subprocess.run([node, "node_modules/" + script, *args], env=env, check=True)
