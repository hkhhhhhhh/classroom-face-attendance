"""Run real loopback requests in one disposable workspace, with a Node wx.request adapter."""
import os
from pathlib import Path
import subprocess
import sys

WEB = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WEB))
from mobile import dev_servers


if __name__ == "__main__":
    with dev_servers(18765, 18766):
        result = subprocess.run(["node", "--test", "tests/miniprogram-business.test.cjs"],
                                cwd=WEB.parent, timeout=35,
                                env={**os.environ, "ATTENDANCE_TEST_LOCAL": "1"})
        sys.exit(result.returncode)
