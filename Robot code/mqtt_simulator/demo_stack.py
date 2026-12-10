"""Prepare a separate local SmartFleet stack using the existing BE/FE images."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
PRIVATE = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share")) / "SmartFleet" / "mqtt-script-demo"
ENV_FILE = PRIVATE / "demo.env"
API = "http://127.0.0.1:8096"
MQTT_PORT = 18886
PROJECT = "smartfleet-mqtt-script-demo"
SECRET_NAMES = ("POSTGRES_PASSWORD", "JWT_KEY", "SIMULATION_BRIDGE_KEY", "DEMO_ADMIN_PASSWORD",
                "DEMO_OPERATOR_PASSWORD", "DEMO_MAINTENANCE_PASSWORD")
DEMO_ACCOUNT_PASSWORD = "12345678"  # Loopback-only demonstration accounts.


def write_demo_credentials(handle):
    for name in SECRET_NAMES:
        value = DEMO_ACCOUNT_PASSWORD if name.startswith("DEMO_") else secrets.token_hex(24)
        handle.write(f"{name}={value}\n")


def api(path, data=None, token=None, method=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(API + "/api/v1/" + path, None if data is None else json.dumps(data).encode(),
                      headers, method=method)
    with urlopen(request, timeout=6) as response:
        return json.load(response)


def configure_stations():
    cfg = dict(line.split("=", 1) for line in ENV_FILE.read_text(encoding="utf-8").splitlines() if "=" in line)
    for attempt in range(12):
        try:
            admin = api("auth/login", {"usernameOrEmail": "admin", "password": cfg["DEMO_ADMIN_PASSWORD"]})
            break
        except URLError as exc:
            if attempt == 11 or isinstance(exc, HTTPError) and exc.code not in (502, 503, 504):
                raise
            time.sleep(1)
    operator = api("auth/login", {"usernameOrEmail": "operator", "password": cfg["DEMO_OPERATOR_PASSWORD"]})
    if "Administrator" not in admin["user"]["roles"] or "Warehouse Operator" not in operator["user"]["roles"]:
        raise RuntimeError("Expected private demo Admin and Warehouse Operator accounts.")
    station_roles = {"TRANSFER": (True, True), "PICKUP": (True, False), "DELIVERY": (False, True)}
    token = admin["accessToken"]
    user_id = operator["user"]["userId"]
    assignments = {row["stationId"]: row for row in api("operator-stations", token=token)}
    stations = api("warehouse-catalog", token=token)["stations"]
    for station in stations:
        if not station["usable"] or station.get("arucoId") is None or station["type"] not in station_roles:
            continue
        station_id = station["stationId"]
        existing = assignments.get(station_id, {})
        if existing and existing["userId"] != user_id:
            print(f"QR{station['arucoId']}: existing operator assignment kept.")
            continue
        pickup, delivery = station_roles[station["type"]]
        if existing.get("isActive") and (existing["canPickup"], existing["canDelivery"]) == (pickup, delivery):
            continue
        api(f"operator-stations/{station_id}",
            dict(userId=user_id, isActive=True, canPickup=pickup, canDelivery=delivery,
                 expectedRevision=existing.get("revision", 0),
                 reason="Enable standard handover for the isolated MQTT simulator demo."),
            token, method="PUT")
    mine = api("operator-stations/me", token=operator["accessToken"])
    print("Operator demo verification stations:", ", ".join(f"QR{qr}" for qr in sorted(
        row["arucoId"] for row in mine if row.get("arucoId") is not None)))


def compose(*args):
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("AIVEN_", "COMPOSE_", "DEMO_", "AUTO_DISPATCH_"))
           and key not in SECRET_NAMES and key not in ("DOCKER_HOST", "DOCKER_CONTEXT")}
    return subprocess.run(
        ["docker", "compose", "--project-directory", str(ROOT), "--env-file", str(ENV_FILE),
         "-p", PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(HERE / "compose.demo.yaml"), *args],
        cwd=ROOT, env=env, check=True,
    )


def start():
    PRIVATE.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(ENV_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            write_demo_credentials(handle)
    compose("up", "-d", "--no-build", "mqtt", "backend", "web")
    print("SmartFleet:", API, "| Private demo credentials:", ENV_FILE)
    configure_stations()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("up", "status", "stations"))
    args = parser.parse_args()
    if args.action == "up":
        start()
    elif args.action == "stations":
        configure_stations()
    else:
        compose("ps")
