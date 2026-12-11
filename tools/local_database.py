"""Import a full PostgreSQL snapshot into a new Docker volume, or encrypt it for Git."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import time
import uuid
from urllib.error import URLError
from urllib.request import urlopen

from aiven_support import ROOT, pg_command, private_dir, read_env, update_env

IMAGE = "postgres:18.6-alpine"
WEB_PORT = "8080"
TRACKED = ROOT / "Database/snapshots/smartfleet.sql.gpg"
DUMP_ARGS = ["--format=plain", "--no-owner", "--no-privileges", "--no-tablespaces"]
IDLE_SQL = r"""SELECT NOT EXISTS (SELECT 1 FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE')
    AND NOT EXISTS (SELECT 1 FROM "Missions" WHERE "MissionStatus" NOT IN ('COMPLETED','FAILED','ABORTED'))
    AND EXISTS (SELECT 1 FROM "MapSwitchControl" WHERE "Id"=1 AND "ActiveRequestId" IS NULL);"""
PROFILE_SQL = r"""SELECT json_build_object('key',p."Key",'warehouse',m."WarehouseID",
    'charging',p."ChargingEnabled") FROM "MapDeploymentProfiles" p
    JOIN "MapConfigurations" m ON m."MapID"=p."MapID" WHERE p."IsSelected" AND m."IsActive";"""
COUNTS_SQL = r"""SELECT format('SELECT json_build_array(%L,count(*)) FROM %I.%I;',
    tablename, schemaname, tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename
    \gexec"""


def run(*args, data=None, env=None, quiet=False):
    result = subprocess.run(args, cwd=ROOT, input=data, capture_output=True, env=env)
    if result.returncode:
        if quiet:
            report = snapshot_folder() / ("snapshot-error-" + uuid.uuid4().hex[:12] + ".log")
            report.write_bytes(result.stderr)
            raise RuntimeError(f"Snapshot operation failed. Existing database retained. Private error log: {report}")
        raise RuntimeError(result.stderr.decode(errors="replace").strip())
    return result.stdout.decode(errors="replace").strip()


def snapshot_folder():
    folder = private_dir().parent / "database-snapshots"
    folder.mkdir(exist_ok=True)
    return folder


def team_key(create=False):
    location = Path(os.environ.get("SMARTFLEET_SNAPSHOT_KEY_FILE", snapshot_folder() / "team-key"))
    if not location.exists():
        if not create:
            raise RuntimeError("Ask the team for the snapshot key and set SMARTFLEET_SNAPSHOT_KEY_FILE to its private location.")
        location.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(location, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as key:
            key.write(secrets.token_urlsafe(48) + "\n")
        print("Created private team snapshot key at", location)
    return location


def gpg_program():
    gpg = shutil.which("gpg")
    if gpg:
        return gpg
    git = shutil.which("git")
    if git:
        bundled = Path(git).resolve().parent.parent / "usr/bin/gpg.exe"
        if bundled.is_file():
            return str(bundled)
    raise RuntimeError("Install GnuPG or Git for Windows to use encrypted snapshots.")


def transform(source, dest, operation, key):
    dest.parent.mkdir(parents=True, exist_ok=True)
    temp = dest.with_name(dest.name + "." + uuid.uuid4().hex + ".partial")
    command = [gpg_program(), "--batch", "--yes", "--no-symkey-cache", "--pinentry-mode", "loopback",
               "--passphrase-file", str(key), "--output", str(temp)]
    command += ["--symmetric", "--cipher-algo", "AES256"] if operation == "encrypt" else ["--decrypt"]
    try:
        run(*command, str(source), quiet=True)
        temp.replace(dest)
    finally:
        temp.unlink(missing_ok=True)


def dump_local():
    if pg_command("psql", ["-XAt", "-v", "ON_ERROR_STOP=1"], IDLE_SQL.encode(), source="local") != "t":
        raise RuntimeError("Finish or recover active work before publishing a fleet snapshot.")
    target = snapshot_folder() / ("smartfleet-local-" + time.strftime("%Y%m%d-%H%M%S") + ".sql")
    partial = target.with_suffix(".sql.partial")
    try:
        with partial.open("wb") as output:
            pg_command("pg_dump", DUMP_ARGS, output=output, source="local")
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)
    return target


def dump_counts(data):
    counts = {}
    current = None
    for line in data.splitlines():
        if current is not None:
            if line == rb"\.":
                current = None
            else:
                counts[current] += 1
            continue
        match = re.match(rb'^COPY public\.(?:"([^"]+)"|([a-z_][a-z_0-9]*)) \(', line)
        if match:
            current = (match[1] or match[2]).decode()
            counts[current] = 0
    if current is not None or not counts or b"PostgreSQL database dump complete" not in data:
        raise RuntimeError("An intact plain PostgreSQL schema-and-data dump is required.")
    return counts


def portable_sql(data):
    # Aiven's per-column catalog marker is not a PostgreSQL column option on Docker.
    # Match the exact DDL emitted by pg_dump and leave COPY data untouched.
    in_copy = False
    lines = []
    for line in data.splitlines(keepends=True):
        if in_copy:
            in_copy = line.rstrip(b"\r\n") != rb"\."
        elif line.startswith(b"COPY "):
            in_copy = True
        elif re.fullmatch(rb"ALTER TABLE ONLY public\..+ ALTER COLUMN .+ SET \(pg_attver=\d+\);\r?\n?", line):
            continue
        lines.append(line)
    return b"".join(lines)


def restore_into_volume(path, volume, cfg):
    data = portable_sql(path.read_bytes())
    expected = dump_counts(data)
    container = "smartfleet-import-" + uuid.uuid4().hex[:12]
    run("docker", "volume", "create", volume)
    env = os.environ.copy()
    env["POSTGRES_PASSWORD"] = cfg["POSTGRES_PASSWORD"]
    run("docker", "run", "-d", "--network", "none", "--name", container,
        "--mount", f"type=volume,source={volume},target=/var/lib/postgresql",
        "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_USER=smartfleet", "-e", "POSTGRES_DB=smartfleet", IMAGE, env=env)
    try:
        for _ in range(30):
            ready = subprocess.run(["docker", "exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "smartfleet"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if ready.returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("Temporary PostgreSQL did not become ready.")
        psql = ["docker", "exec", "-i", container, "psql", "-XAt", "-U", "smartfleet", "-d", "smartfleet",
                "-v", "ON_ERROR_STOP=1"]
        run(*psql, "--single-transaction", "--file=-", data=data, quiet=True)
        found = dict(json.loads(line) for line in run(*psql, data=COUNTS_SQL.encode()).splitlines())
        if found != expected:
            raise RuntimeError("Restored table counts differ from the snapshot.")
        if run(*psql, data=IDLE_SQL.encode()) != "t":
            raise RuntimeError("The snapshot has unfinished operations. Recover them on the source before using it.")
        profile = json.loads(run(*psql, data=PROFILE_SQL.encode()))
    finally:
        run("docker", "rm", "-f", container)
    print(f"Verified {len(found)} tables and {sum(found.values())} rows in the new Docker volume.")
    return profile


def activate_local(volume, profile, cfg, *, start=False):
    key = profile["key"]
    if key not in ("map1", "map2"):
        raise RuntimeError("Snapshot must contain a selected Map 1 or Map 2 profile.")
    same_map = cfg.get("AIVEN_MAP_KEY") == key
    values = {}
    for kind in ("BACKEND", "SIMULATOR"):
        retained = f"AIVEN_{key.upper()}_{kind}_VOLUME"
        current = f"AIVEN_{kind}_VOLUME"
        name = cfg.get(current) if same_map else cfg.get(retained)
        if name:
            run("docker", "volume", "inspect", name)
        else:
            name = f"{volume}-{key}-{kind.lower()}-state"
            run("docker", "volume", "create", name)
        values.update({retained: name, current: name})
    split = cfg.get("COMPOSE_PATH_SEPARATOR", os.pathsep)
    existing = cfg.get("COMPOSE_FILE", "compose.yaml").split(split)
    overlays = [p for p in existing if p not in ("compose.aiven.yaml", "compose.local.yaml", "compose.mqtt-hotspot.yaml")]
    if "compose.hybrid.yaml" not in overlays:
        for file in ("compose.charging.yaml", "compose.physical-line.yaml", "compose.hybrid.yaml"):
            if file not in overlays:
                overlays.append(file)
    overlays.append("compose.local.yaml")
    if start:
        values["WEB_PORT"] = WEB_PORT
    update_env(dict(values, COMPOSE_FILE=os.pathsep.join(overlays), COMPOSE_PATH_SEPARATOR=os.pathsep,
        LOCAL_DATABASE_VOLUME=volume, MAP_SWITCH_HOST_ID=cfg.get("MAP_SWITCH_HOST_ID") or str(uuid.uuid4()),
        LOCAL_MQTT_WORKERS="false", LOCAL_AUTO_DISPATCH="false", AIVEN_MAP_KEY=key,
        AIVEN_WAREHOUSE_ID=str(profile["warehouse"]), AIVEN_CHARGING_ENABLED=str(profile["charging"]).lower(),
        AIVEN_MANIFEST="config/dual-lane-manifest.json" if key == "map2" else "config/scene-manifest.json",
        AIVEN_WORLD="worlds/smartfleet-dual-lane.wbt" if key == "map2" else "worlds/smartfleet.wbt"),
        remove=("AIVEN_HOST", "AIVEN_PORT", "AIVEN_USER", "AIVEN_PASSWORD", "AIVEN_DATABASE",
                "AIVEN_CA_FILE", "AIVEN_CONNECTION_STRING"))


def backend_to_stop(start):
    active = ("--status", "running", "--status", "paused", "--status", "restarting")
    if run("docker", "compose", "ps", *active, "-q", "webots"):
        raise RuntimeError("Stop Webots after its current work finishes before importing a database.")
    backend = run("docker", "compose", "ps", *active, "-q", "backend")
    if not backend:
        return False
    if not start:
        raise RuntimeError("Stop the backend before importing, or use --start for an idle local backend with MQTT workers disabled.")
    # Import can automatically restart a viewing-only local backend. A host
    # connected to physical controllers needs an explicit safe shutdown.
    config = read_env()
    files = config.get("COMPOSE_FILE", "").split(config.get("COMPOSE_PATH_SEPARATOR", os.pathsep))
    if "compose.local.yaml" in files and "compose.aiven.yaml" not in files and (
        run("docker", "inspect", "--format", "{{.State.Status}}", backend) == "running"
    ):
        env = json.loads(run("docker", "inspect", "--format", "{{json .Config.Env}}", backend))
        if "Mqtt__EnableWorkers=false" in env and "AutoDispatch__EnableOnCreate=false" in env:
            idle = pg_command("psql", ["-XAt", "-v", "ON_ERROR_STOP=1"], IDLE_SQL.encode(), source="local")
            if idle == "t":
                return True
    raise RuntimeError("Finish or recover existing work and safely stop the current backend before importing.")


def start_local():
    env = {**os.environ, "WEB_PORT": WEB_PORT}
    print(f"Starting SmartFleet on http://localhost:{WEB_PORT} ...", flush=True)
    run("docker", "compose", "up", "-d", "--build", "--wait", "--wait-timeout", "90",
        "database", "mqtt", "backend", "web", env=env)
    for _ in range(10):
        try:
            with urlopen(f"http://127.0.0.1:{WEB_PORT}/healthz", timeout=3) as reply:
                if reply.status == 200:
                    print(f"SmartFleet is ready at http://localhost:{WEB_PORT}. Sign in with an account from the SQL snapshot.")
                    return
        except (URLError, TimeoutError):
            time.sleep(1)
    raise RuntimeError(f"The database was imported, but the web health check failed on port {WEB_PORT}. Check docker compose ps and logs.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    imp = sub.add_parser("import", help="Restore into a new volume and select local Compose")
    imp.add_argument("snapshot", nargs="?", type=Path, default=TRACKED)
    imp.add_argument("--start", action="store_true", help=f"Start SmartFleet on port {WEB_PORT} after restore")
    exp = sub.add_parser("export", help="Export the current local database privately")
    export_mode = exp.add_mutually_exclusive_group()
    export_mode.add_argument("--git", action="store_true", help="Also update the encrypted file for Git")
    export_mode.add_argument("--publish", action="store_true",
        help="Commit only the encrypted snapshot and push the current branch to its configured upstream")
    enc = sub.add_parser("encrypt", help="Encrypt an existing full SQL export for Git")
    enc.add_argument("snapshot", type=Path)
    enc.add_argument("--create-key", action="store_true")
    args = parser.parse_args()
    if args.action == "encrypt":
        dump_counts(args.snapshot.read_bytes())
        transform(args.snapshot.resolve(), TRACKED, "encrypt", team_key(args.create_key))
        print("Encrypted Git snapshot:", TRACKED)
        return
    if args.action == "export":
        if args.publish:
            branch = run("git", "symbolic-ref", "--short", "HEAD")
            remote = run("git", "config", "--get", f"branch.{branch}.remote")
            upstream_ref = run("git", "config", "--get", f"branch.{branch}.merge")
            if remote == "." or not upstream_ref.startswith("refs/heads/"):
                raise RuntimeError("Configure a remote branch upstream first.")
        key = team_key() if args.git or args.publish else None
        path = dump_local()
        print("Private SQL:", path)
        if key:
            transform(path, TRACKED, "encrypt", key)
            print("Encrypted Git snapshot:", TRACKED)
        if args.publish:
            tracked = TRACKED.relative_to(ROOT).as_posix()
            run("git", "add", "--", tracked)
            run("git", "commit", "--only", "-m", "Update encrypted local database snapshot", "--", tracked)
            run("git", "push", remote, f"HEAD:{upstream_ref}")
            print("Pushed the current branch and its encrypted database snapshot.")
        return
    path = args.snapshot.resolve()
    if not path.is_file():
        raise RuntimeError(f"Snapshot file not found: {path}")
    if not (ROOT / ".env").exists():
        run(os.sys.executable, str(ROOT / "tools/setup_demo.py"))
    cfg = read_env()
    backend_to_stop(args.start)
    target = f"smartfleet-local-db-{uuid.uuid4().hex[:12]}"
    private = path.suffix == ".gpg"
    if private:
        plain = snapshot_folder() / (target + ".sql.partial")
        transform(path, plain, "decrypt", team_key())
        path = plain
    try:
        profile = restore_into_volume(path, target, cfg)
        if backend_to_stop(args.start):
            run("docker", "compose", "stop", "backend")
        activate_local(target, profile, cfg, start=args.start)
    finally:
        if private:
            path.unlink(missing_ok=True)
    print(f"Selected local Docker PostgreSQL volume {target}. Previous volumes retained.")
    if args.start:
        start_local()


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError) as error:
        raise SystemExit(str(error)) from None
