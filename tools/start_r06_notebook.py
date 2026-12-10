"""Compatibility entry point for starting the R06 ROS nodes."""

from pathlib import Path
import subprocess


if __name__ == "__main__":
    launcher = Path.home() / "Public" / "SmartFleet_R06_ROS" / "start-r06.sh"
    raise SystemExit(subprocess.call(["bash", str(launcher)]))
