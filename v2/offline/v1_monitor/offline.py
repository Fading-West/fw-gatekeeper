"""Linux-only local verification. Use existing dependencies. No shell, .env or network."""
import ctypes as c
import errno
import os
from pathlib import Path
import unittest
import socket
import sys

if not sys.flags.isolated or not sys.dont_write_bytecode:
    sys.exit("Require python3 -I -B")
root = Path(__file__).resolve().parent
os.chdir(root)
sys.path.insert(0, str(root))
# Restrict only this process and descendants. libseccomp sets no_new_privs.
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    sys.exit("seccomp unavailable")
for name in ("socket", "socketpair", "connect", "bind", "listen", "accept", "accept4", "io_uring_setup"):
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
print("Socket creation denied (IPv4, IPv6, Unix). Socketpairs denied. Anonymous pipes only.", flush=True)
if sys.argv[1:] == ["camera"]:
    sys.path.insert(0, str(root.parents[2] / "pi-kiosk"))
    suite = unittest.defaultTestLoader.loadTestsFromNames(["test_t3_camera_generation", "test_t3_camera_recovery"])
else:
    suite = unittest.defaultTestLoader.loadTestsFromName("test_monitor")
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() and result.testsRun else 1)
