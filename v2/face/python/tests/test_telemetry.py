"""ONNX Runtime reports usage to Microsoft unless it is told not to before it loads (CONTRACT.md 7.7)."""
import os
import subprocess
import sys

import pytest

# Stands in for the library and prints the setting the real one would find. Nothing here loads the real one.
STAND_IN = 'import os\nprint("telemetry off:", os.environ.get("ORT_DISABLE_TELEMETRY"))\n'


@pytest.mark.parametrize("inherited", [{}, {"ORT_DISABLE_TELEMETRY": "0"}])
def test_telemetry_is_off_before_onnxruntime_loads(tmp_path, inherited):
    (tmp_path / "onnxruntime.py").write_text(STAND_IN)
    env = {k: v for k, v in os.environ.items() if k != "ORT_DISABLE_TELEMETRY"} | inherited
    code = "import sys; sys.path.insert(0, sys.argv[1]); import fwg_face"
    r = subprocess.run([sys.executable, "-c", code, str(tmp_path)], env=env, capture_output=True, text=True)
    assert (r.returncode, r.stdout) == (0, "telemetry off: 1\n"), r.stderr
