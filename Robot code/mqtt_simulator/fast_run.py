"""Fast warehouse runs backed by a separate, disposable SmartFleet stack."""
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
from threading import Event
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from demo_stack import HERE, PRIVATE, ROOT, SECRET_NAMES, write_demo_credentials
from engine import Robot


WEB = "http://127.0.0.1:8097"
PORT = 18888
PROJECT = "smartfleet-mqtt-fast-demo"
DIRECTORY = PRIVATE / "fast"
GENERATION = DIRECTORY / "generation"
ENV = DIRECTORY / "demo.env"
MANIFEST = DIRECTORY / "fulfillment-scene" / "warehouse.json"
WAREHOUSE = "Kho phân loại đơn thương mại điện tử"
MAX_ROBOTS = 100
MAX_TASKS = 500
AISLES = 10
BAYS = 10
FIRST_LEFT = 20
FIRST_RIGHT = 120


@contextmanager
def fast_stack_lock():
    with socket.socket() as lock:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            lock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            lock.bind(("127.0.0.1", 18889))
        except OSError as exc:
            raise RuntimeError("Một phiên Fast Simulation khác đang sử dụng stack tải lớn.") from exc
        yield


def robot_bays(number):
    aisle, depth = number % AISLES, number // AISLES
    return FIRST_LEFT + aisle * BAYS + BAYS - 1 - depth, FIRST_RIGHT + aisle * BAYS + BAYS - 1 - depth


def warehouse_layout():
    cells = [[{"type": "wall"} for _ in range(28)] for _ in range(18)]
    anchors, links, intersections = [], [], [1]

    def checkpoint(qr, row, col, role, title, crossing=False):
        anchor = dict(arucoId=qr, row=row, col=col, markerYawDeg=0, markerSizeM=0.04, operationalRole=role)
        anchors.append(anchor)
        cells[row][col] = {key: value for key, value in anchor.items() if key not in ("row", "col")}
        cells[row][col].update(type="qr", label=f"QR{qr}", isIntersection=crossing, displayName=title)
        if crossing and qr != 1:
            intersections.append(qr)

    for aisle in range(AISLES):
        row = aisle + 2
        left, right = FIRST_LEFT + aisle * BAYS, FIRST_RIGHT + aisle * BAYS
        inbound, outbound = 220 + aisle, 230 + aisle
        bridges = {1: 240, 3: 242, 6: 245, 8: 247}
        buffer = bridges.get(aisle)
        bridge = buffer is not None
        for slot in range(BAYS):
            checkpoint(left + slot, row, slot + 1, "TRANSFER", f"Kệ {aisle + 1:02} / {slot + 1:02}")
            checkpoint(right + slot, row, slot + 17, "TRANSFER", f"Đóng gói {aisle + 1:02} / {slot + 1:02}")
            if slot:
                links.extend([[left + slot - 1, left + slot], [right + slot - 1, right + slot]])
        checkpoint(inbound, row, 12, "NAVIGATION", f"Trục lấy hàng {aisle + 1:02}", bridge)
        checkpoint(outbound, row, 15, "NAVIGATION", f"Trục xuất hàng {aisle + 1:02}", bridge)
        links.extend([[left + BAYS - 1, inbound], [outbound, right]])
        if aisle:
            links.append([inbound - 1, inbound])
            links.append([outbound - 1, outbound])
        if bridge:
            checkpoint(buffer, row, 13, "WAITING", "Đệm chờ lấy hàng")
            checkpoint(buffer + 1, row, 14, "WAITING", "Đệm chờ đóng gói")
            links.extend([[inbound, buffer], [buffer, buffer + 1], [buffer + 1, outbound]])
    for qr, row, col, main in ((9, 0, 12, 220), (10, 0, 15, 230),
                              (11, 13, 12, 229), (12, 13, 15, 239)):
        checkpoint(qr, row, col, "CHARGING", f"Trạm sạc {qr - 8}")
        links.append([main, qr])
    # Keep the nine seeded checkpoints mapped in the stock demo warehouse.
    legacy = (0, 2, 3, 4, 5, 6, 7, 8, 1)
    for col, qr in enumerate(legacy, 2):
        checkpoint(qr, 15, col, "NAVIGATION" if qr == 1 else "TRANSFER", f"Trạm kiểm thử QR{qr}", qr == 1)
        if col > 2:
            links.append([legacy[col - 3], qr])
    checkpoint(244, 15, 14, "NAVIGATION", "Nối khu kiểm thử")
    checkpoint(13, 11, 14, "NAVIGATION", "Tiếp cận khu kiểm thử")
    links.extend([[1, 244], [244, 13], [13, 239]])
    by_id = {a["arucoId"]: a for a in anchors}
    for first, second in links:
        a, b = by_id[first], by_id[second]
        if a["row"] == b["row"]:
            for col in range(min(a["col"], b["col"]) + 1, max(a["col"], b["col"])):
                if cells[a["row"]][col]["type"] == "wall":
                    cells[a["row"]][col] = {"type": "floor"}
        else:
            for row in range(min(a["row"], b["row"]) + 1, max(a["row"], b["row"])):
                if cells[row][a["col"]]["type"] == "wall":
                    cells[row][a["col"]] = {"type": "floor"}
    scene_hash = hashlib.sha256(json.dumps([anchors, links], sort_keys=True).encode()).hexdigest()
    manifest = dict(sceneId="smartfleet-fulfillment-warehouse", worldSha256=scene_hash, warehouseId=1, anchors=anchors,
                    corridors=links, directedLinks=False, intersections=intersections,
                    markerDictionary="DICT_4X4_250", robots=[])
    document = dict(rows=18, columns=28, cells=cells,
                    links=[[f"QR{a}", f"QR{b}"] for a, b in links], directedLinks=False,
                    markerDictionary=manifest["markerDictionary"])
    return manifest, document


def write_atomic(path, text):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(text, encoding="utf-8")
    temporary.replace(path)


class Stack:
    def __init__(self, *, rerouting=True):
        self.rerouting = rerouting
        DIRECTORY.mkdir(parents=True, exist_ok=True)
        if not ENV.exists():
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            with os.fdopen(os.open(ENV, flags, 0o600), "w", encoding="utf-8") as handle:
                write_demo_credentials(handle)
        if not GENERATION.exists():
            write_atomic(GENERATION, uuid4().hex[:12])
        MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        manifest = json.dumps(warehouse_layout()[0], separators=(",", ":"))
        if not MANIFEST.exists() or MANIFEST.read_text(encoding="utf-8") != manifest:
            write_atomic(MANIFEST, manifest)
        self.credentials = dict(row.split("=", 1) for row in ENV.read_text(encoding="utf-8").splitlines())

    def compose(self, *args):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("COMPOSE_", "AIVEN_", "FAST_", "DEMO_", "AUTO_DISPATCH_"))
               and k not in (*SECRET_NAMES, "DOCKER_HOST", "DOCKER_CONTEXT")}
        env["FAST_SCENE_DIR"] = str(MANIFEST.parent)
        env["FAST_REROUTING"] = str(self.rerouting).lower()
        env["FAST_SCENE_HASH"] = json.loads(MANIFEST.read_text(encoding="utf-8"))["worldSha256"]
        env["FAST_VOLUME_PREFIX"] = PROJECT + "-" + GENERATION.read_text(encoding="utf-8").strip()
        result = subprocess.run(
            ["docker", "compose", "--project-directory", str(ROOT), "--env-file", str(ENV), "-p", PROJECT,
             "-f", str(ROOT / "compose.yaml"), "-f", str(HERE / "compose.demo.yaml"),
             "-f", str(HERE / "compose.fast.yaml"), *args],
            cwd=ROOT, env=env, capture_output=True, text=True, timeout=160,
        )
        if result.returncode:
            raise RuntimeError((result.stderr or result.stdout).strip()[-1000:])

    def start(self):
        self.compose("up", "-d", "--no-build", "mqtt", "backend", "web")

    def reset(self):
        self.compose("down")
        archive = GENERATION.read_text(encoding="utf-8").strip()
        write_atomic(GENERATION, uuid4().hex[:12])
        self.start()
        return PROJECT + "-" + archive

    def api(self, path, data=None, token=None, method=None, *, bridge=False):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        if bridge:
            headers["X-Simulation-Key"] = self.credentials["SIMULATION_BRIDGE_KEY"]
        request = Request(f"{WEB}/api/v1/{path}", None if data is None else json.dumps(data).encode(),
                          headers, method=method)
        try:
            with urlopen(request, timeout=12) as response:
                return json.load(response)
        except HTTPError as exc:
            reason = exc.read().decode(errors="replace")[:450]
            raise RuntimeError(f"{exc.code} {path}: {reason}") from exc

    def login(self, role):
        return self.api("auth/login", {"usernameOrEmail": role,
                        "password": self.credentials[f"DEMO_{role.upper()}_PASSWORD"]})


@dataclass
class Job:
    task_id: int
    package: str
    code: str
    wave: int = 0
    reported: bool = False
    next_check: float = 0
    assigned: bool = False
    retry_at: float = 0


class FastRun:
    def __init__(self, stack, count, tasks, emit, stop=None, *, keep_alive=False):
        if not 1 <= count <= MAX_ROBOTS or not 1 <= tasks <= MAX_TASKS:
            raise ValueError("Chọn 1–100 robot và 1–500 task.")
        self.stack, self.api = stack, stack.api
        self.count, self.total, self.emit = count, tasks, emit
        self.stop = stop or Event()
        self.keep_alive = keep_alive
        self.codes = [f"FAST{i + 1:03}" for i in range(count)]
        self.markers = {a["arucoId"]: a for a in warehouse_layout()[0]["anchors"]}
        self.stations, self.registry, self.robots, self.jobs = {}, {}, {}, {}
        self.assigned_counts = dict.fromkeys(self.codes, 0)
        self.bays = {code: robot_bays(index) for index, code in enumerate(self.codes)}
        self.aisles = [[code for index, code in enumerate(self.codes) if index % AISLES == aisle]
                       for aisle in range(AISLES)]
        self.verified = set()
        self.completed = self.failed = 0
        self.finished_at = None
        self.revision = None
        self.pose_run = str(uuid4())
        self.pose_seq = 0
        self.next_pose = {}
        self.started = time.monotonic()

    def prepare(self):
        self.emit("log", "Đang bật stack riêng cổng 8097 và chuẩn bị bản đồ kho.")
        self.stack.start()
        for attempt in range(20):
            try:
                self.admin = self.stack.login("admin")["accessToken"]
                break
            except (RuntimeError, URLError):
                if attempt == 19:
                    raise
                time.sleep(1)
        operator = self.stack.login("operator")
        self.operator, op_id = operator["accessToken"], operator["user"]["userId"]
        if any(item["assignmentStatus"] == "ACTIVE" for item in self.api("task-interventions", token=self.admin)):
            raise RuntimeError("Phiên trước còn task đang mở. Dùng Reset dữ liệu Fast Simulation để bắt đầu phiên mới.")
        current = self.api("navigation/map", token=self.admin)
        template = warehouse_layout()[1]
        status = self.api("simulation", token=self.admin)
        if not status["mapCompatible"]:
            if sum(c["type"] == "qr" for row in current["cells"] for c in row) > 9:
                raise RuntimeError("Phiên Fast còn bản đồ cũ. Bấm Reset database demo để lưu phiên cũ và nạp kho mới.")
            current = self.api("navigation/map", dict(template, revision=current["revision"]), self.admin, "PUT")
        self.revision = current["revision"]
        registered_scene = self.api("simulation/bridge/register",
                                    dict(runId=self.pose_run, worldSha256=warehouse_layout()[0]["worldSha256"]),
                                    bridge=True)
        if registered_scene["mapRevision"] != self.revision:
            raise RuntimeError("Map revision changed before starting the pose bridge.")
        stations = {s["arucoId"]: s["stationId"] for s in self.api("warehouse-catalog", token=self.admin)["stations"]
                    if s["usable"]}
        permissions = {s["stationId"]: s for s in self.api("operator-stations", token=self.admin)}
        for number, qr in enumerate(sorted(qr for pair in self.bays.values() for qr in pair), 1):
            if self.stop.is_set():
                return
            marker = self.markers[qr]
            station = stations.get(qr)
            if not station:
                station = self.api("warehouse-catalog/stations", dict(
                    zoneId=1, code=f"FAST-{qr:03}", name=self.title_for(qr), type="TRANSFER",
                    coordX=marker["col"] * 0.5, coordY=marker["row"] * 0.5, coordZ=0, yawAngle=0,
                    qrCodePayload=f"FAST-QR{qr}", arucoId=qr, isActive=True, capacity=1, revision=0,
                ), self.admin)["id"]
            assignment = permissions.get(station, {})
            if not (assignment.get("isActive") and assignment.get("userId") == op_id and
                    assignment.get("canPickup") and assignment.get("canDelivery")):
                self.api(f"operator-stations/{station}", dict(
                    userId=op_id, isActive=True, canPickup=True, canDelivery=True,
                    expectedRevision=assignment.get("revision", 0), reason="Prepare isolated warehouse load demo",
                ), self.admin, "PUT")
            self.stations[qr] = station
            if number % 40 == 0:
                self.emit("log", f"Đã chuẩn bị {number}/{2 * self.count} trạm.")
        registered = {robot["robotCode"]: robot["robotId"]
                      for robot in self.api("robot-registry", token=self.admin)["robots"]}
        for code in self.codes:
            if self.stop.is_set():
                return
            self.registry[code] = registered.get(code) or self.api("robot-registry", dict(
                robotCode=code, warehouseId=1, robotType="SIMULATION", model="Fast warehouse cart",
                controlSoftware="SmartFleet MQTT simulator", mqttClientIdentifier=f"smartfleet-load-{code}",
                maxPayloadWeightKg=10, isActive=True, registryRevision=0,
            ), self.admin)["robotId"]

    def create(self, robot):
        left, right = self.bays[robot.code]
        destination = right if robot.position == left else left
        package = "LOAD-" + uuid4().hex[:16]
        body = dict(
            warehouseId=1, pickupStationId=self.stations[robot.position], deliveryStationId=self.stations[destination],
            payloadWeightKg=1, packageCode=package, priorityLevel=2, dispatchMode="MANUAL",
            itemDescription="Fast Simulation warehouse order",
        )
        for attempt in range(5):
            try:
                task = self.api("transport-tasks", body, self.operator)
                break
            except (RuntimeError, TimeoutError, URLError) as exc:
                if isinstance(exc, RuntimeError) and not str(exc).startswith(("409", "500", "502", "503", "504")):
                    raise
                # Match the unique package before retrying a possibly committed write.
                task = next((row for row in self.api("transport-tasks", token=self.operator)
                             if row.get("packageCode") == package), None)
                if task:
                    break
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
        job = Job(task["taskId"], package, robot.code, wave=self.assigned_counts[robot.code])
        self.jobs[job.task_id] = job

    def assign(self, job, now):
        job.retry_at = now + 1.5
        try:
            self.api(f"transport-tasks/{job.task_id}/assign", {"robotId": self.registry[job.code]}, self.operator)
        except RuntimeError as exc:
            message = str(exc)
            if message.startswith("409") and "No free QR route" in message:
                # Keep this task queued while the backend sees an occupied route.
                return
            if not message.startswith(("409", "500", "502", "503", "504")):
                raise
            active = self.api("task-interventions", token=self.operator)
            if not any(row["taskId"] == job.task_id and row["robotCode"] == job.code
                       and row["assignmentStatus"] == "ACTIVE" for row in active):
                if message.startswith("409") and "likely due to a transient failure" not in message:
                    raise
                return
        job.assigned = True
        self.assigned_counts[job.code] += 1

    def title_for(self, qr):
        offset = qr - (FIRST_LEFT if qr < FIRST_RIGHT else FIRST_RIGHT)
        zone = "Lấy hàng" if qr < FIRST_RIGHT else "Đóng gói"
        aisle, slot = divmod(offset, BAYS)
        return f"{zone} · Lối {aisle + 1:02} / Ô {slot + 1:02}"

    def dispatch_candidates(self):
        active = {job.code for job in self.jobs.values() if not job.reported}
        generation = min(self.assigned_counts.values())
        if any(not job.reported and job.wave < generation for job in self.jobs.values()):
            return
        for aisle in self.aisles:
            if not aisle or active.intersection(aisle):
                continue
            rounds = min(self.assigned_counts[code] for code in aisle)
            if rounds != generation:
                continue
            ordered = aisle if rounds % 2 == 0 else reversed(aisle)
            next_robot = next(code for code in ordered if self.assigned_counts[code] == rounds)
            robot = self.robots[next_robot]
            if robot.ready and robot.state == "IDLE":
                yield robot

    def inspect(self, now):
        checks = 0
        for job in self.jobs.values():
            if job.reported or not job.assigned:
                continue
            robot = self.robots[job.code]
            if robot.last_completed_task == job.task_id:
                # The backend commits the mission before it sends this application ACK.
                job.reported = True
                self.completed += 1
                continue
            if (checks >= 4 or now < job.next_check or not robot.mission or
                    robot.mission["taskId"] != job.task_id or
                    robot.state not in ("WAIT_VERIFICATION", "RECOVERY_HOLD")):
                continue
            mid = robot.mission["missionId"]
            job.next_check = now + 0.75
            checks += 1
            mission = self.api(f"missions/{mid}", token=self.operator)
            state, mid = mission["missionStatus"], mission["missionId"]
            if state in ("COMPLETED", "FAILED", "ABORTED"):
                job.reported = True
                if state == "COMPLETED":
                    self.completed += 1
                else:
                    self.failed += 1
                    self.emit("log", f"Task {job.task_id}: {state}")
            elif state in ("AT_PICKUP", "AT_DELIVERY") and mission["stationPresenceFresh"]:
                stage = "PICKUP" if state == "AT_PICKUP" else "DELIVERY"
                if (mid, stage) in self.verified:
                    continue
                body = dict(requestId=str(uuid4()), stage=stage, type="QRCODE", scannedPackageCode=job.package,
                            physicalTransferConfirmed=True, note="Automated handover in isolated Fast Simulation")
                try:
                    result = self.api(f"missions/{mid}/verifications", body, self.operator)
                except RuntimeError as exc:
                    if not str(exc).startswith(("409", "422", "500", "502", "503", "504")):
                        raise
                else:
                    if result.get("accepted"):
                        self.verified.add((mid, stage))

    def segment_seconds(self, start, end):
        a, b = self.markers[start], self.markers[end]
        return max(0.48, 0.4 * (abs(a["row"] - b["row"]) + abs(a["col"] - b["col"])))

    def snapshot(self, bus=None):
        now = time.monotonic()
        wall = datetime.now(timezone.utc).isoformat()
        readings = []
        for robot in self.robots.values():
            origin = self.markers[robot.position]
            x, y = origin["col"], origin["row"]
            yaw = robot.heading
            if robot.state in ("TRAVELLING", "WAIT_PERMISSION", "PAUSED") and robot.mission and robot.segment_elapsed > 0:
                destination = self.markers[robot.mission["waypoints"][robot.index]["arucoId"]]
                ratio = min(1, robot.segment_elapsed / robot.travel_seconds)
                x += (destination["col"] - x) * ratio
                y += (destination["row"] - y) * ratio
                yaw = -90 if destination["col"] > origin["col"] else (
                    90 if destination["col"] < origin["col"] else (180 if destination["row"] > origin["row"] else 0))
            route = tuple((point["col"], point["row"]) for point in robot.mission["waypoints"]) if robot.mission else ()
            readings.append((robot.code, robot.state, x, y, yaw, route))
            if bus and robot.connected and robot.map and now >= self.next_pose.get(robot.code, 0):
                self.pose_seq += 1
                bus.publish(robot.code, "pose", dict(robotCode=robot.code, runId=self.pose_run,
                    sequence=self.pose_seq, mapRevision=self.revision, source="SIMULATION_GROUND_TRUTH",
                    frame="GRID_COL_ROW", x=round(x, 3), y=round(y, 3), yaw=yaw, capturedAtUtc=wall))
                self.next_pose[robot.code] = now + (0.12 if robot.state == "TRAVELLING" else 1.25)
        self.emit("snapshot", (readings, len(self.jobs), self.completed, self.failed, self.total,
                               round((self.finished_at or now) - self.started, 1)))

    def run(self):
        from app import Transport
        self.prepare()
        if self.stop.is_set():
            return
        bus = Transport(self.codes, PORT, "smartfleet-fast-warehouse")
        for index, code in enumerate(self.codes):
            robot = Robot(code, self.bays[code][0], "E", 85, bus.publish, lambda *_: None,
                          fast=True, travel_duration=self.segment_seconds)
            self.robots[code] = robot
        self.started = time.monotonic()
        for index, robot in enumerate(self.robots.values()):
            robot.next_heartbeat = self.started + index * 0.017
            robot.next_lidar = self.started + index * 0.013
            robot.next_action = self.started + index * 0.017
            self.next_pose[robot.code] = self.started + index * 0.013
        self.emit("log", f"Đang kết nối {len(self.robots)} robot với backend thật.")
        bus.start()
        try:
            last_inspect = self.started
            while not self.stop.is_set() and self.completed + self.failed < self.total:
                now = time.monotonic()
                # Shared corridors can serialize several otherwise independent missions.
                if now - self.started > 180 + self.total * 6:
                    raise RuntimeError("Fast Simulation quá thời gian. Kiểm tra task còn mở trong SmartFleet.")
                bus.updates(self.robots)
                for robot in self.robots.values():
                    robot.tick(now)
                if now - last_inspect >= 0.15:
                    if self.jobs:
                        self.inspect(now)
                        waiting = [job for job in self.jobs.values() if not job.assigned and job.retry_at <= now]
                        for job in waiting[:2]:
                            robot = self.robots[job.code]
                            if robot.ready and robot.state == "IDLE":
                                self.assign(job, now)
                    last_inspect = now
                if len(self.jobs) < self.total:
                    robot = min(self.dispatch_candidates(), key=lambda r: (self.assigned_counts[r.code], r.code),
                                default=None)
                    if robot:
                        self.create(robot)
                self.snapshot(bus)
                self.stop.wait(0.045)
            self.finished_at = time.monotonic()
            self.snapshot(bus)
            if not self.stop.is_set():
                ending = (f"{self.failed} task lỗi. Kiểm tra trạng thái và recovery trên SmartFleet."
                          if self.failed else "Robot đã đỗ tại trạm giao cuối theo chế độ sạc thủ công.")
                self.emit("log", f"Đã hoàn tất {self.completed}/{self.total} task. {ending}")
                if self.keep_alive:
                    self.emit("parked", None)
                    while not self.stop.wait(0.2):
                        bus.updates(self.robots)
                        now = time.monotonic()
                        for robot in self.robots.values():
                            robot.tick(now)
                        self.snapshot(bus)
        finally:
            bus.stop()
