"""Automated five-workflow SmartFleet demo on the isolated MQTT simulator stack (port 8096).

Runs two virtual robots (R01 at QR0 heading North, R02 at QR4 heading East) and drives the
backend through the public API, like the web UI:

  WF1  Operator creates AUTO transport tasks; they enter the queue
  WF2  AUTO dispatch selects a robot for each task
  WF3  Missions run checkpoint by checkpoint, with intersection permission
  WF4  Operator verifies the package QR at pickup and delivery
  WF5  One robot loses its connection while carrying cargo; the backend detects it,
       Maintenance recovers the task, AUTO dispatch re-assigns it to the other robot,
       and the faulted robot is returned to service

Start the stack first:  python demo_stack.py up
Do not run app.py at the same time: both would control R01/R02.
"""
import argparse
import json
import time
from urllib.error import HTTPError, URLError
from uuid import uuid4

from app import Transport
from demo_stack import API, ENV_FILE, api
from engine import HEADINGS, Robot

START = {"R01": (0, "N"), "R02": (4, "E")}


def log(step, message):
    print(f"[{time.strftime('%H:%M:%S')}] {step:<5} {message}", flush=True)


def banner(title):
    print("\n" + "=" * 72 + f"\n  {title}\n" + "=" * 72, flush=True)


class Scenario:
    def __init__(self, args):
        self.args = args
        if not ENV_FILE.exists():
            raise SystemExit("Demo stack is not set up. Run: python demo_stack.py up")
        creds = dict(line.split("=", 1) for line in ENV_FILE.read_text(encoding="utf-8").splitlines() if "=" in line)
        self.passwords = {role: creds["DEMO_" + role.upper() + "_PASSWORD"] for role in ("operator", "maintenance")}
        self.tokens = {}
        self.transport = Transport(client_id="smartfleet-demo-scenario")
        self.fleet = {code: Robot(code, qr, heading, 85, self.transport.publish, self.robot_log)
                      for code, (qr, heading) in START.items()}
        self.offline = set()
        self.packages = {}
        self.verified = set()
        self.states = {}

    # ---------- plumbing ----------
    def robot_log(self, code, message):
        if self.args.verbose:
            print(f"           {code} {message}", flush=True)

    def token(self, role):
        if role not in self.tokens:
            self.tokens[role] = api("auth/login", {"usernameOrEmail": role, "password": self.passwords[role]})["accessToken"]
        return self.tokens[role]

    def call(self, path, data=None, role="operator", method=None):
        try:
            return api(path, data, self.token(role), method)
        except HTTPError as exc:
            if exc.code == 401 and role in self.tokens:
                del self.tokens[role]
                return api(path, data, self.token(role), method)
            raise

    def pump(self):
        """Deliver MQTT traffic to connected robots only, then advance each robot."""
        inbox = self.transport.inbox
        while not inbox.empty():
            kind, value = inbox.get_nowait()
            if kind == "connection":
                for robot in self.fleet.values():
                    if robot.code not in self.offline:
                        robot.set_connection(value)
                continue
            _, _, code, topic = value.topic.split("/")
            robot = self.fleet.get(code)
            if robot and code not in self.offline and not value.retain:
                try:
                    robot.receive(time.monotonic(), topic, json.loads(value.payload))
                except (KeyError, TypeError, ValueError, IndexError) as exc:
                    robot.fail("Invalid backend message: " + str(exc))
        now = time.monotonic()
        for robot in self.fleet.values():
            robot.tick(now)

    def wait(self, condition, label, seconds=120, verify=True):
        deadline = time.monotonic() + seconds
        last_poll = 0.0
        while time.monotonic() < deadline:
            self.pump()
            if time.monotonic() - last_poll >= 1.0:
                last_poll = time.monotonic()
                self.track(verify)
                if condition():
                    return
            time.sleep(0.1)
        raise SystemExit(f"Timed out waiting for {label}. Robots: "
                         + ", ".join(f"{r.code}={r.state}@QR{r.position}" for r in self.fleet.values()))

    def pause(self, label):
        if self.args.step:
            input(f"\n>>> Nhấn Enter để tiếp tục: {label} ")

    # ---------- queries ----------
    def missions(self):
        return [m for m in self.call("missions") if m["taskId"] in self.packages]

    def latest(self, task_id):
        rows = [m for m in self.missions() if m["taskId"] == task_id]
        return max(rows, key=lambda m: m["missionId"]) if rows else None

    def robot_row(self, code):
        return next(r for r in self.call("robots") if r["robotCode"] == code)

    def track(self, verify=True):
        """Log mission state changes and verify packages that are waiting at a station."""
        for m in self.missions():
            if self.states.get(m["missionId"]) != m["missionStatus"]:
                self.states[m["missionId"]] = m["missionStatus"]
                reason = f" — {m['failureReason']}" if m.get("failureReason") else ""
                log("WF3", f"Task {m['taskId']} · mission {m['missionId']} · {m['robotCode']}: {m['missionStatus']}{reason}")
            stage = {"AT_PICKUP": "PICKUP", "AT_DELIVERY": "DELIVERY"}.get(m["missionStatus"])
            if not verify or self.args.manual_verify or not stage or (m["missionId"], stage) in self.verified \
                    or not m.get("stationPresenceFresh"):
                continue
            qr = m.get("pickupArUcoId") if stage == "PICKUP" else m.get("deliveryArUcoId")
            result = self.call(f"missions/{m['missionId']}/verifications", dict(
                requestId=str(uuid4()), stage=stage, type="QRCODE", scannedPackageCode=self.packages[m["taskId"]],
                physicalTransferConfirmed=True, note="Demo scenario scan"))
            if result.get("accepted"):
                self.verified.add((m["missionId"], stage))
                log("WF4", f"{m['robotCode']} tại QR{qr}: quét mã kiện {self.packages[m['taskId']]} → {stage} verified")

    # ---------- workflow steps ----------
    def station(self, qr):
        stations = {s["arucoId"]: s for s in self.call("warehouse-catalog")["stations"]
                    if s["usable"] and s.get("arucoId") is not None}
        if qr not in stations:
            raise SystemExit(f"QR{qr} is not a usable station. Usable: {sorted(stations)}")
        return stations[qr]

    def create_task(self, pickup, delivery, priority):
        p, d = self.station(pickup), self.station(delivery)
        package = f"PKG-{time.strftime('%H%M%S')}-{uuid4().hex[:4].upper()}"
        task = self.call("transport-tasks", dict(
            warehouseId=p["warehouseId"], pickupStationId=p["stationId"], deliveryStationId=d["stationId"],
            payloadWeightKg=self.args.weight, packageCode=package, priorityLevel=priority, dispatchMode="AUTO",
            itemDescription=f"Demo package QR{pickup} → QR{delivery}"))
        self.packages[task["taskId"]] = package
        log("WF1", f"Task {task['taskId']}: QR{pickup} → QR{delivery}, {self.args.weight} kg, "
                   f"priority {priority}, AUTO, package {package}")
        return task["taskId"]

    def wait_assigned(self, task_ids):
        self.wait(lambda: all(self.latest(t) for t in task_ids), "AUTO dispatch", 90)
        for t in task_ids:
            log("WF2", f"AUTO dispatch: task {t} → {self.latest(t)['robotCode']}")

    def wait_completed(self, task_ids, seconds=300):
        self.wait(lambda: all((self.latest(t) or {}).get("missionStatus") == "COMPLETED" for t in task_ids),
                  "mission completion", seconds)

    def return_to_service(self, code, note):
        row = self.robot_row(code)
        if row["operationalStatus"] == "AVAILABLE":
            return
        robot_id = row["robotId"]
        view = self.call(f"robots/{robot_id}/recovery", role="maintenance")
        for incident in view.get("incidents") or []:
            self.call(f"robots/{robot_id}/incidents/{incident['incidentId']}/resolve",
                      {"resolutionNote": note}, role="maintenance")
        deadline = time.monotonic() + 60
        while True:
            try:
                self.call(f"robots/{robot_id}/operational-status",
                          {"operationalStatus": "AVAILABLE", "reason": note}, role="maintenance", method="PATCH")
                log("WF5", f"Maintenance: {code} → AVAILABLE")
                return
            except HTTPError as exc:
                detail = exc.read().decode(errors="replace")[:200]
                if time.monotonic() > deadline:
                    raise SystemExit(f"{code} cannot return to service: HTTP {exc.code} {detail}")
                self.idle(3)

    def idle(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.pump()
            time.sleep(0.1)

    def recover(self, code, task_id, mission):
        """Maintenance recovery of the faulted robot, mirroring the web Recovery dialog."""
        self.call(f"task-interventions/{task_id}/recover-requeue", dict(
            reason=f"Demo: {code} lost MQTT; robot stopped, cargo returned to pickup",
            expectedAssignmentId=mission["assignmentId"], physicalSafetyConfirmed=True,
            loadRemovedConfirmed=True, loadReturnedToPickupConfirmed=True), role="maintenance")
        log("WF5", f"Maintenance: recover & requeue task {task_id} (hàng được đưa về trạm pickup)")
        self.clear_crossings(code)

    def clear_crossings(self, code):
        for crossing in self.call("navigation/intersections"):
            qr = crossing.get("intersectionArUcoId", crossing.get("arucoId"))
            if crossing.get("clearanceToken") and crossing.get("heldRobotCode") == code and \
                    not (crossing.get("recovery") or {}).get("robotCode"):
                self.call(f"navigation/intersections/{qr}/recovery", dict(
                    expectedClearanceToken=crossing["clearanceToken"],
                    reason=f"Inspect crossing after {code} lost connection"))
                crossing = self.call(f"navigation/intersections/{qr}")
                log("WF5", f"Operator: stop & request recovery tại giao lộ QR{qr}")
            if (crossing.get("recovery") or {}).get("robotCode") == code:
                self.call(f"navigation/intersections/{qr}/recovery/complete", dict(
                    requestId=crossing["recovery"]["requestId"],
                    reason=f"Verified {code} stopped off the crossing", robotIsolatedOffRoute=True,
                    crossingAndExitsClear=True, loadReturnedToPickup=True), role="maintenance")
                log("WF5", f"Maintenance: mở lại giao lộ QR{qr}")

    def reset_task(self, row):
        """Clear a leftover task from an interrupted run: request cancel, recover, cancel."""
        task_id, assignment_id = row["taskId"], row["assignmentId"]
        reason = "Demo reset: clear a task left by an interrupted demo run"
        for path, role, body in (
                ("request-cancel", "operator", dict(reason=reason, expectedAssignmentId=assignment_id)),
                ("recover-requeue", "maintenance", dict(reason=reason, expectedAssignmentId=assignment_id,
                                                        physicalSafetyConfirmed=True, loadRemovedConfirmed=True,
                                                        loadReturnedToPickupConfirmed=True)),
                ("cancel", "operator", dict(reason=reason))):
            try:
                self.call(f"task-interventions/{task_id}/{path}", body, role=role)
            except HTTPError as exc:
                if path != "request-cancel":
                    raise SystemExit(f"Reset of task {task_id} failed at {path}: HTTP {exc.code} "
                                     f"{exc.read().decode(errors='replace')[:300]}")
        self.clear_crossings(row["robotCode"])
        log("RESET", f"Task {task_id} cancelled after recovery")

    # ---------- main ----------
    def preflight(self):
        try:
            active = [r for r in self.call("task-interventions") if r["assignmentStatus"] == "ACTIVE"]
        except URLError:
            raise SystemExit(f"SmartFleet demo is not reachable at {API}. Run: python demo_stack.py up")
        if active and not self.args.reset:
            raise SystemExit("Active tasks exist on port 8096. Re-run with --reset to recover and cancel them.")
        self.transport.start()
        for row in active:
            self.reset_task(row)
        log("SETUP", "Robot ảo kết nối MQTT: R01 tại QR0 (Bắc), R02 tại QR4 (Đông)")
        self.wait(lambda: all(r.ready for r in self.fleet.values()), "READY for R01 and R02", 60)
        log("SETUP", "R01, R02 READY")
        for code in self.fleet:
            self.return_to_service(code, "Demo start: robot inspected and ready")

    def run(self):
        a = self.args
        banner(f"SmartFleet demo · {API} · đăng nhập web bằng operator để theo dõi")
        self.preflight()

        banner("WF1–WF4 · Tạo task, AUTO dispatch, thực thi mission, xác nhận giao nhận")
        self.pause("tạo task")
        tasks = [self.create_task(p, d, a.priority) for p, d in a.route]
        self.wait_assigned(tasks)
        if a.manual_verify:
            log("WF4", "Operator quét QR kiện hàng trên web tại mỗi trạm (--manual-verify)")
        self.wait_completed(tasks, a.timeout)
        log("DONE", f"{len(tasks)} task COMPLETED")
        if a.no_fault:
            return

        banner("WF5 · Robot mất tín hiệu khi đang chở hàng → phát hiện → phục hồi → giao lại")
        self.pause("tạo task cho kịch bản lỗi")
        self.wait(lambda: all(r.ready for r in self.fleet.values()), "READY", 60)
        pickup, delivery = a.fault_route
        task = self.create_task(pickup, delivery, a.priority)
        self.wait_assigned([task])
        mission = self.latest(task)
        code = mission["robotCode"]
        other = next(c for c in self.fleet if c != code)
        robot = self.fleet[code]
        # Fault after the first checkpoint past pickup, so the robot is mid-route with cargo.
        self.wait(lambda: (self.latest(task) or {}).get("missionStatus") == "NAVIGATING_TO_DELIVERY"
                  and robot.position != pickup and robot.state in ("TRAVELLING", "WAIT_PERMISSION"),
                  f"{code} carrying cargo", a.timeout)
        self.pause(f"ngắt kết nối {code}")
        self.offline.add(code)
        robot.set_connection(False)
        log("WF5", f"{code} MẤT KẾT NỐI MQTT khi đang chở hàng, sau checkpoint QR{robot.position}; motor dừng")
        log("WF5", "Backend chờ hết thời gian heartbeat (~45 s) rồi đánh dấu lỗi...")
        self.wait(lambda: (self.latest(task) or {}).get("missionStatus") == "FAILED", "backend failure", 150)
        row = self.robot_row(code)
        log("WF5", f"Phát hiện sự cố: {code} {row['connectionStatus']}/{row['operationalStatus']}; "
                   "cảnh báo gửi Operator/Maintenance")
        self.pause("Maintenance phục hồi")
        self.idle(a.alert_seconds)
        self.offline.discard(code)
        self.fleet[code].set_connection(True)
        log("WF5", f"{code} có kết nối lại nhưng giữ RECOVERY_HOLD; chờ Maintenance")
        if a.manual_recovery:
            log("WF5", f"Maintenance mở Recovery cho {code} trên web và hoàn tất (--manual-recovery)")
            self.wait(lambda: (self.latest(task) or {}).get("assignmentStatus") != "ACTIVE", "manual recovery", 600)
        else:
            self.recover(code, task, mission)
        self.wait(lambda: robot.mission is None, f"{code} recovery stop acknowledgement", 60)
        robot_id = self.robot_row(code)["robotId"]
        recovery_path = f"robots/{robot_id}/recovery"
        recovery = self.call(recovery_path, role="maintenance")
        if recovery["removedFromRoute"]:
            if a.manual_recovery:
                log("WF5", f"Maintenance cần ghi nhận đặt {code} trở lại tại QR{a.park}")
                self.wait(lambda: self.call(recovery_path, role="maintenance")["pendingPlacementArUcoId"] == a.park,
                          f"{code} approved placement", 600)
            else:
                self.call(f"robots/{robot_id}/placement", dict(
                    mapRevision=recovery["mapRevision"], arucoId=a.park,
                    reason="Demo: placed the stopped robot at its verified parking checkpoint.",
                    robotPlacedOnRoute=True), role="maintenance")
        robot.relocalize(a.park, next(h for h, deg in HEADINGS.items() if deg == robot.heading))
        log("WF5", f"Maintenance đưa {code} ra khỏi tuyến, đỗ tại QR{a.park}")
        log("WF5", f"Task {task} quay lại hàng đợi; AUTO dispatch chờ khoảng giữ ~30 s rồi chọn robot thay thế")
        self.wait(lambda: (self.latest(task) or {}).get("missionId") != mission["missionId"], "re-dispatch", 240)
        log("WF5", f"RE-DISPATCH: task {task} → {self.latest(task)['robotCode']} "
                   f"(mission {self.latest(task)['missionId']})")
        self.wait_completed([task], a.timeout)
        log("DONE", f"Task {task} hoàn tất bởi {other} sau khi giao lại")
        self.wait(lambda: robot.ready, f"{code} READY", 60)
        if not a.manual_recovery:
            self.return_to_service(code, "Demo: connection restored, robot inspected")
        banner("Kết thúc demo · xem Dashboard / History / Alerts trên web")


def route(text):
    try:
        a, b = (int(part.strip().upper().removeprefix("QR")) for part in text.split(":"))
        return a, b
    except ValueError:
        raise argparse.ArgumentTypeError("Use QRa:QRb, for example QR0:QR2") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--route", type=route, action="append",
                        help="Happy-path task pickup:delivery, repeatable (default: QR0:QR2 and QR4:QR6)")
    parser.add_argument("--fault-route", type=route, default=(0, 2), help="WF5 task route (default QR0:QR2)")
    parser.add_argument("--park", type=lambda s: int(s.upper().removeprefix("QR")), default=5,
                        help="Marker where Maintenance parks the faulted robot, off the route (default QR5)")
    parser.add_argument("--priority", type=int, default=2)
    parser.add_argument("--weight", type=float, default=5.0)
    parser.add_argument("--no-fault", action="store_true", help="Only WF1–WF4")
    parser.add_argument("--reset", action="store_true", help="Recover and cancel tasks left by an interrupted run")
    parser.add_argument("--manual-verify", action="store_true", help="Operator scans QR in the web UI")
    parser.add_argument("--manual-recovery", action="store_true", help="Maintenance recovers in the web UI")
    parser.add_argument("--step", action="store_true", help="Wait for Enter before each step (presenter mode)")
    parser.add_argument("--alert-seconds", type=int, default=10, help="Time to show the alert before recovery")
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--verbose", action="store_true", help="Print every MQTT event of the robots")
    args = parser.parse_args()
    args.route = args.route or [(0, 2), (4, 6)]
    scenario = Scenario(args)
    try:
        scenario.run()
    except KeyboardInterrupt:
        print("\nĐã dừng. Hoàn tất recovery trên web nếu còn task đang chạy.")
    except HTTPError as exc:
        raise SystemExit(f"HTTP {exc.code} {exc.url}: {exc.read().decode(errors='replace')[:600]}")
    finally:
        try:
            scenario.transport.stop()
        except Exception:
            pass


if __name__ == "__main__":
    main()
