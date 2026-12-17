"""Run only the synthetic bench tests, with sockets denied before importing pytest."""
import os
from pathlib import Path
import sys


def offline(event, args):
    if event in {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn"}:
        raise PermissionError("external commands denied in offline tests")
    if event.startswith("socket."):
        raise PermissionError("sockets denied in offline tests")
    if event == "open" and isinstance(args[0], (str, bytes)):
        path = os.fsdecode(args[0])
        if path.endswith(".onnx") or path.startswith(("/etc/fwg-kiosk/", "/var/lib/fwg-kiosk/")):
            raise PermissionError("live input denied in offline tests")


if __name__ == "__main__":
    sys.addaudithook(offline)
    sys._bench_offline = True
    os.environ["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    here = Path(__file__).resolve().parent
    sys.path[:0] = [str(here), str(here.parent / "tests"), str(here.parent / "src"),
                    str(here.parents[1] / "face/python/src")]
    import pytest
    sys.exit(pytest.main(["-q", "-p", "no:cacheprovider", "--tb=short", str(here / "test_bench.py")]))
