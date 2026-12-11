"""Prepare a separate local SmartFleet stack using the existing BE/FE images."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
# Kept in the user's home folder: a %LOCALAPPDATA% copy written by a sandboxed
# tool can be invisible to the user's own shell and to Docker.
PRIVATE = Path.home() / ".smartfleet" / "mqtt-script-demo"
LEGACY_PRIVATE = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share")) / "SmartFleet" / "mqtt-script-demo"
ENV_FILE = PRIVATE / "demo.env"
API = "http://127.0.0.1:8096"
MQTT_PORT = 18886
PROJECT = "smartfleet-mqtt-script-demo"
SECRET_NAMES = ("POSTGRES_PASSWORD", "JWT_KEY", "SIMULATION_BRIDGE_KEY", "DEMO_ADMIN_PASSWORD",
                "DEMO_OPERATOR_PASSWORD", "DEMO_MAINTENANCE_PASSWORD")
DEMO_ACCOUNT_PASSWORD = "12345678"  # Loopback-only demonstration accounts.
# One psql -c string runs as a single transaction.
MAP2_ROBOTS_SQL = """
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM "Robots" WHERE upper("RobotCode") IN ('R04','R05') AND "RobotType"<>'SIMULATION')
 THEN RAISE EXCEPTION 'R04/R05 already belong to a different registered device'; END IF;
END $$;
INSERT INTO "Robots"("WarehouseID","RobotCode","RobotType","Model","ControlSoftware","MqttClientIdentifier",
 "ConnectionStatus","OperationalStatus","BatteryPercent","MaxPayloadWeightKg","TotalOperatingMinutes",
 "IsActive","CreatedAt","RegistryRevision")
SELECT r."WarehouseID",v.code,'SIMULATION',r."Model",r."ControlSoftware",'smartfleet-'||v.code,
 'OFFLINE','AVAILABLE',NULL,r."MaxPayloadWeightKg",0,true,now(),1
FROM (VALUES ('R04'),('R05')) v(code) JOIN "Robots" r ON r."RobotCode"='R01' AND r."RobotType"='SIMULATION'
WHERE NOT EXISTS(SELECT 1 FROM "Robots" x WHERE lower(x."RobotCode")=lower(v.code));
"""


def migrate_private_files():
    """Copy files from the old %LOCALAPPDATA% location without overwriting newer ones."""
    if not LEGACY_PRIVATE.is_dir():
        return
    for source in LEGACY_PRIVATE.rglob("*"):
        target = PRIVATE / source.relative_to(LEGACY_PRIVATE)
        if source.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        elif not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)


migrate_private_files()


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


def configure_stations(per_station=False):
    cfg = dict(line.split("=", 1) for line in ENV_FILE.read_text(encoding="utf-8").splitlines() if "=" in line)
    # A freshly recreated backend accepts connections through nginx before it
    # can answer, so the first logins can be reset (RemoteDisconnected) or 502.
    for attempt in range(90):
        try:
            admin = api("auth/login", {"usernameOrEmail": "admin", "password": cfg["DEMO_ADMIN_PASSWORD"]})
            break
        except (URLError, ConnectionError, TimeoutError) as exc:
            if attempt == 89 or isinstance(exc, HTTPError) and exc.code not in (502, 503, 504):
                raise
            time.sleep(1)
    operator = api("auth/login", {"usernameOrEmail": "operator", "password": cfg["DEMO_OPERATOR_PASSWORD"]})
    if "Administrator" not in admin["user"]["roles"] or "Warehouse Operator" not in operator["user"]["roles"]:
        raise RuntimeError("Expected private demo Admin and Warehouse Operator accounts.")
    station_roles = {"TRANSFER": (True, True), "PICKUP": (True, False), "DELIVERY": (False, True)}
    token = admin["accessToken"]
    shared_id = operator["user"]["userId"]
    users = {u["username"].lower(): u["userId"] for u in api("users", token=token)}

    def station_operator(qr):
        # Map 2 gives every station its own operator, named the way the backend's
        # provisioning names them (operatorQR<id>map<n>), on the demo password.
        name = f"operatorQR{qr}map2"
        if name.lower() not in users:
            created = api("users", dict(username=name, email=name + "@smartfleet.invalid",
                                        password=DEMO_ACCOUNT_PASSWORD, fullName=f"Operator QR{qr} (Map 2)",
                                        roles=["Warehouse Operator"]), token, method="POST")
            users[name.lower()] = created["userId"]
            print(f"Created {name}")
        return users[name.lower()]

    owners = {}
    assignments = {row["stationId"]: row for row in api("operator-stations", token=token)}
    stations = api("warehouse-catalog", token=token)["stations"]
    for station in stations:
        if not station["usable"] or station.get("arucoId") is None or station["type"] not in station_roles:
            continue
        station_id = station["stationId"]
        existing = assignments.get(station_id, {})
        user_id = station_operator(station["arucoId"]) if per_station else shared_id
        if existing and existing["userId"] not in (user_id, shared_id):
            print(f"QR{station['arucoId']}: existing operator assignment kept.")
            continue
        owners[station["arucoId"]] = user_id
        pickup, delivery = station_roles[station["type"]]
        if (existing.get("userId") == user_id and existing.get("isActive") and
                (existing["canPickup"], existing["canDelivery"]) == (pickup, delivery)):
            continue
        api(f"operator-stations/{station_id}",
            dict(userId=user_id, isActive=True, canPickup=pickup, canDelivery=delivery,
                 expectedRevision=existing.get("revision", 0),
                 reason="Enable standard handover for the isolated MQTT simulator demo."),
            token, method="PUT")
    if per_station:
        names = {v: k for k, v in users.items()}
        print("Station operators:", ", ".join(f"QR{qr}={names[uid]}" for qr, uid in sorted(owners.items())))
        return
    mine = api("operator-stations/me", token=operator["accessToken"])
    print("Operator demo verification stations:", ", ".join(f"QR{qr}" for qr in sorted(
        row["arucoId"] for row in mine if row.get("arucoId") is not None)))


# Each map keeps its own PostgreSQL volume, so switching never rewrites the other map's data.
MAPS = {
    "map1": {"name": "Map 1 · 2 robot · MQTT app.py", "key": "database", "volume": PROJECT + "_database"},
    "map2": {"name": "Map 2 · 4 robot · Webots 3D", "key": "database-map2", "volume": PROJECT + "_database-map2"},
}
ACTIVE_FILE = PRIVATE / "active-map"
BACKUPS = PRIVATE / "backups"
MANAGER_PORT = 18895
# Mirrors the backend map-switch gate: no running work may be interrupted.
BUSY_SQL = """SELECT CASE
 WHEN EXISTS(SELECT 1 FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE')
  THEN 'A task assignment is still ACTIVE. Finish or recover it first.'
 WHEN EXISTS(SELECT 1 FROM "Missions" WHERE "MissionStatus" NOT IN ('COMPLETED','FAILED','ABORTED'))
  THEN 'A mission is still running. Finish or recover it first.'
 WHEN to_regclass('public."ChargingJobs"') IS NOT NULL AND EXISTS(SELECT 1 FROM "ChargingJobs"
  WHERE "State" NOT IN ('READY','PAUSED','COMPLETED'))
  THEN 'A robot is still returning to charge. Wait until it is docked.'
 ELSE '' END"""


def active_map():
    value = ACTIVE_FILE.read_text(encoding="utf-8").strip() if ACTIVE_FILE.exists() else "map1"
    return value if value in MAPS else "map1"


def compose(*args, map_key=None, capture=False):
    map_key = map_key or active_map()
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("AIVEN_", "COMPOSE_", "DEMO_", "AUTO_DISPATCH_"))
           and key not in SECRET_NAMES and key not in ("DOCKER_HOST", "DOCKER_CONTEXT")}
    env["DEMO_DATABASE_KEY"] = MAPS[map_key]["key"]
    files = [ROOT / "compose.yaml", HERE / "compose.demo.yaml"]
    if map_key == "map2":
        files += [ROOT / "compose.charging.yaml", HERE / "compose.demo-webots.yaml"]
    files.append(HERE / "compose.demo-map.yaml")
    command = ["docker", "compose", "--project-directory", str(ROOT), "--env-file", str(ENV_FILE), "-p", PROJECT]
    for file in files:
        command += ["-f", str(file)]
    return subprocess.run([*command, *args], cwd=ROOT, env=env, check=not capture,
                          capture_output=capture, text=capture, encoding="utf-8" if capture else None)


def psql(sql, map_key=None):
    result = compose("exec", "-T", "database", "psql", "-XAt", "-U", "smartfleet", "-d", "smartfleet",
                     "-c", sql, map_key=map_key, capture=True)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Database query failed")
    return result.stdout.strip()


def map2_commissioned(map_key=None):
    """True when the selected database was converted to the Map 2 dual-lane layout."""
    # Check the table first: a missing relation fails even behind a false AND.
    return (psql("SELECT to_regclass('public.smartfleet_demo_bootstrap') IS NOT NULL", map_key) == "t"
            and psql("SELECT EXISTS(SELECT 1 FROM smartfleet_demo_bootstrap WHERE version=6)", map_key) == "t")


def containers(service, all_states=False):
    result = subprocess.run(["docker", "ps", *(["-a"] if all_states else []), "-q",
                             "--filter", f"label=com.docker.compose.project={PROJECT}",
                             "--filter", f"label=com.docker.compose.service={service}"],
                            capture_output=True, text=True)
    return result.stdout.split()


def running(service):
    return bool(containers(service))


def stop_service(service):
    # By label: a profile-disabled service (Webots on Map 1) is not addressable through compose.
    ids = containers(service)
    if ids:
        subprocess.run(["docker", "stop", "-t", "20", *ids], capture_output=True, check=True)


def ensure_credentials():
    PRIVATE.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(ENV_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            write_demo_credentials(handle)


def ensure_images(map_key):
    def missing(image):
        return subprocess.run(["docker", "image", "inspect", image], capture_output=True).returncode != 0
    if missing("smartfleet-web-demo"):
        print("Building the 8096 web image with the map switch; this takes a few minutes ...", flush=True)
        subprocess.run(["docker", "build", "-f", "deploy/frontend.Dockerfile", "-t", "smartfleet-web-demo", "."],
                       cwd=ROOT, check=True)
    if map_key == "map2" and missing("smartfleet-webots"):
        print("Building the Webots image once; this takes several minutes ...", flush=True)
        compose("build", "webots", map_key="map2")


def stop_current(log):
    """Back up the running map's database and stop its controllers. Raises if work would be interrupted."""
    current = active_map()
    if not running("database"):
        return
    reason = psql(BUSY_SQL, current) if running("backend") or running("webots") else ""
    if reason:
        raise RuntimeError(reason)
    log("BACKING_UP", f"Backing up the {current} database")
    BACKUPS.mkdir(parents=True, exist_ok=True)
    target = BACKUPS / f"{current}-{time.strftime('%Y%m%d-%H%M%S')}.sql"
    partial = target.with_suffix(".partial")
    with partial.open("wb") as output:
        subprocess.run(["docker", "exec", containers("database")[0], "pg_dump", "-U", "smartfleet",
                        "-d", "smartfleet", "--no-owner", "--no-privileges"], stdout=output, check=True)
    partial.replace(target)
    log("STOPPING", "Stopping the robots and backend of " + current)
    for service in ("webots", "backend"):
        stop_service(service)


def start_map(map_key, log):
    ensure_credentials()
    ensure_images(map_key)
    log("STARTING", "Starting the database of " + map_key)
    compose("up", "-d", "--no-build", "--wait", "database", "mqtt", map_key=map_key)
    # Never run migrations or start controllers against the other map's data.
    mounted = subprocess.run(["docker", "inspect", "-f", "{{range .Mounts}}{{.Name}} {{end}}",
                              containers("database")[0]], capture_output=True, text=True, check=True).stdout.split()
    if MAPS[map_key]["volume"] not in mounted:
        raise RuntimeError(f"The database container uses {mounted}, not {MAPS[map_key]['volume']}. Nothing was changed.")
    if map_key == "map1":
        if map2_commissioned("map1"):
            raise RuntimeError("The Map 1 database volume already contains Map 2. Restore a Map 1 backup first.")
        stop_service("webots")
        compose("up", "-d", "--no-build", "backend", "web", map_key="map1")
    else:
        # db-init commissions the dual-lane map once; later runs leave it unchanged.
        compose("run", "--rm", "--no-deps", "db-init", map_key="map2")
        compose("exec", "-T", "database", "psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "smartfleet",
                "-d", "smartfleet", "-c", MAP2_ROBOTS_SQL, map_key="map2")
        compose("up", "-d", "--no-build", "--no-deps", "backend", "web", "webots", map_key="map2")
    ACTIVE_FILE.write_text(map_key, encoding="utf-8")
    log("CONFIGURING", "Assigning handover stations")
    configure_stations(per_station=map_key == "map2")
    log("SUCCEEDED", MAPS[map_key]["name"] + " is ready")


def switch_map(target, log=lambda state, message: print(message, flush=True)):
    if target != active_map():
        stop_current(log)
    start_map(target, log)
    print("SmartFleet:", API, "|", MAPS[target]["name"], "| Private demo credentials:", ENV_FILE)
    if target == "map2":
        print("Do not run app.py while Webots is running: it uses the same R01/R02 identities.")


def serve_manager():
    """Host process behind the Admin map buttons. The backend has no Docker access."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    lock = threading.Lock()
    status = {"state": "IDLE", "message": "", "busy": False, "updatedAt": time.time()}

    def log(state, message):
        status.update(state=state, message=message, updatedAt=time.time())
        print(f"[{state}] {message}", flush=True)

    def worker(target):
        try:
            switch_map(target, log)
        except (RuntimeError, OSError, subprocess.CalledProcessError, URLError) as exc:
            log("FAILED", f"Switch to {target} stopped: {exc}")
        finally:
            status["busy"] = False
            lock.release()

    class Handler(BaseHTTPRequestHandler):
        def reply(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path != "/demo-map/status":
                return self.reply(404, {"message": "Not found"})
            self.reply(200, {"demo": True, "activeKey": active_map(), **status,
                             "maps": [{"key": key, "name": value["name"]} for key, value in MAPS.items()]})

        def do_POST(self):
            if self.path != "/demo-map/switch":
                return self.reply(404, {"message": "Not found"})
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0)) or 2))
                target = body.get("target")
            except (ValueError, AttributeError):
                return self.reply(400, {"message": "Invalid request"})
            if target not in MAPS:
                return self.reply(400, {"message": "Unknown map"})
            check = Request(API + "/api/v1/access-test/admin",
                            headers={"Authorization": self.headers.get("Authorization", "")})
            try:
                urlopen(check, timeout=6).close()
            except (HTTPError, URLError):
                return self.reply(403, {"message": "Only an Administrator can change the demo map."})
            if target == active_map() and status["state"] != "FAILED":
                return self.reply(200, {"message": "Map already active"})
            if not lock.acquire(blocking=False):
                return self.reply(409, {"message": "A map change is already running."})
            status["busy"] = True
            log("REQUESTED", f"Switching to {MAPS[target]['name']}")
            threading.Thread(target=worker, args=(target,), daemon=True).start()
            self.reply(202, {"message": "Map change started"})

        def log_message(self, *_):
            pass

    switch_map(active_map())
    print(f"Map manager ready on port {MANAGER_PORT}. Keep this window open; press Ctrl+C to stop it.", flush=True)
    # Docker Desktop forwards host.docker.internal to the host loopback, so the
    # manager is not exposed on the LAN.
    ThreadingHTTPServer(("127.0.0.1", MANAGER_PORT), Handler).serve_forever()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("up", "webots", "manager", "status", "stations"))
    args = parser.parse_args()
    try:
        if args.action == "up":
            switch_map("map1")
        elif args.action == "webots":
            switch_map("map2")
        elif args.action == "manager":
            serve_manager()
        elif args.action == "stations":
            configure_stations(per_station=active_map() == "map2")
        else:
            print("Active map:", MAPS[active_map()]["name"])
            compose("ps")
    except (RuntimeError, subprocess.CalledProcessError) as exc:
        raise SystemExit(str(exc)) from None
