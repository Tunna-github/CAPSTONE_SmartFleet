#!/usr/bin/env bash
set -euo pipefail

base="$HOME/Public/SmartFleet_R06_ROS"
if [[ "$(id -un)" != jetson || ! -r "$base/start-ros.sh" || ! -r "$base/ros-env.sh" ]]; then
    printf 'Run on R06 as jetson with its installed ROS launcher in %s.\n' "$base" >&2
    exit 1
fi

exec 9>"$base/.start-r06.lock"
if ! flock -n 9; then
    printf 'R06 ROS startup is already running.\n' >&2
    exit 1
fi

if ! bash "$base/start-ros.sh" 9>&-; then
    printf 'ROS startup failed. Check %s/roscore.log and the node logs.\n' "$base" >&2
    exit 1
fi

# Legacy ROS setup scripts may read environment variables that are unset.
set +u
source "$base/ros-env.sh"
set -u
for item in '/odom_raw:jetracer' '/imu:jetracer' '/csi_cam_0/image_raw:csi_camera' '/scan:lidar'; do
    topic="${item%:*}"
    log="${item#*:}"
    if ! timeout 15 rostopic echo -n 1 "$topic/header" >/dev/null; then
        printf 'No ROS data from %s. Check %s/%s.log. Wait for fresh data before running the notebook.\n' "$topic" "$base" "$log" >&2
        exit 1
    fi
    printf 'ROS data OK: %s\n' "$topic"
done

printf 'R06 ROS ready. Run the startup cell manually in SmartFleet_Physical_Demo.ipynb.\n'
