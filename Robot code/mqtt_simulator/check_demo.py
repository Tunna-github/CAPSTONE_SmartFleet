"""Exercise the simulator against its private, loopback-only demo stack."""
import time
from urllib.error import HTTPError
from uuid import uuid4

from app import Transport, admin_session, api
from demo_stack import ENV_FILE
from engine import Robot


def check():
    credentials = dict(line.split("=", 1) for line in ENV_FILE.read_text().splitlines())

    def login(name):
        return api("auth/login", {"usernameOrEmail": name, "password": credentials["DEMO_" + name.upper() + "_PASSWORD"]})

    admin = admin_session("admin", credentials["DEMO_ADMIN_PASSWORD"])["accessToken"]
    try:
        admin_session("operator", credentials["DEMO_OPERATOR_PASSWORD"])
    except PermissionError:
        print("PASS: Admin accepted and Operator denied simulator access.", flush=True)
    else:
        raise AssertionError("Operator accepted as simulator admin")
    operator_session = login("operator")
    operator = operator_session["accessToken"]
    maintenance = login("maintenance")["accessToken"]
    if any(row["assignmentStatus"] == "ACTIVE" for row in api("task-interventions", token=operator)):
        raise RuntimeError("Finish active tasks in the private demo stack before testing.")
    transport = Transport()
    robot = Robot("R01", 0, "N", 85, transport.publish, lambda *items: print(*items, flush=True))
    peer = Robot("R02", 4, "E", 85, transport.publish, lambda *items: print(*items, flush=True))
    fleet = {r.code: r for r in (robot, peer)}

    def step():
        transport.updates(fleet)
        for member in fleet.values():
            member.tick(time.monotonic())
        time.sleep(0.1)

    def wait(condition, label, seconds=30):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            step()
            if condition():
                return
        raise AssertionError(f"{label}: simulator={robot.state}, QR{robot.position}")

    catalog = api("warehouse-catalog", token=operator)
    points = {s["arucoId"]: s for s in catalog["stations"] if s["usable"] and s["arucoId"] is not None}
    assignments = {a["stationId"]: a for a in api("operator-stations", token=admin)}
    for qr, pickup in ((0, True), (2, False)):
        station = points[qr]["stationId"]
        current = assignments.get(station, {})
        if not current:
            api(f"operator-stations/{station}",
                dict(userId=operator_session["user"]["userId"], canPickup=pickup,
                     canDelivery=not pickup, isActive=True, expectedRevision=0,
                     reason="Prepare operator access for the isolated MQTT simulator check."),
                admin, method="PUT")
        elif current.get("userId") != operator_session["user"]["userId"]:
            raise RuntimeError("Use the private demo stack without pre-existing station assignments for this check.")

    def create(pickup, delivery):
        package = "MQTT-DEMO-" + uuid4().hex
        task = api("transport-tasks", dict(
            warehouseId=points[pickup]["warehouseId"], pickupStationId=points[pickup]["stationId"],
            deliveryStationId=points[delivery]["stationId"], payloadWeightKg=1, packageCode=package,
            priorityLevel=2, dispatchMode="MANUAL", itemDescription="Isolated MQTT simulator integration check",
        ), operator)
        task_id = task["taskId"]
        candidates = api(f"transport-tasks/{task_id}/available-robots?includeIneligible=true", token=operator)
        selected = next(r for r in candidates if r["robotCode"] == "R01")
        assert selected["isEligible"], selected.get("ineligibilityReason")
        api(f"transport-tasks/{task_id}/assign", {"robotId": selected["robotId"]}, operator)
        wait(lambda: robot.mission is not None, "EXECUTE_TASK")
        return task_id, package

    def mission():
        return api(f"missions/{robot.mission['missionId']}", token=operator)

    def verify(stage, package):
        result = api(f"missions/{robot.mission['missionId']}/verifications",
                     dict(requestId=str(uuid4()), stage=stage, type="QRCODE",
                          scannedPackageCode=package, physicalTransferConfirmed=True), operator)
        assert result["accepted"]

    transport.start()
    try:
        wait(lambda: robot.ready and peer.ready, "READY for both robots")
        task, package = create(0, 2)
        mission_id = robot.mission["missionId"]
        wait(lambda: robot.state == "WAIT_VERIFICATION" and mission()["stationPresenceFresh"], "pickup")
        intervention = f"task-interventions/{task}"
        safety = dict(reason="Pause and resume check for a stopped virtual robot",
                      expectedAssignmentId=robot.mission["assignmentId"], physicalSafetyConfirmed=True)
        api(intervention + "/pause", safety, operator)
        def stop_acknowledged():
            rows = api("task-interventions", token=operator)
            state = next(row for row in rows if row["taskId"] == task)["intervention"] or {}
            return state.get("paused") and state.get("commandAcknowledged")
        wait(stop_acknowledged, "pause stop acknowledgement")
        api(intervention + "/resume", safety, operator)
        wait(lambda: robot.state == "WAIT_VERIFICATION" and mission()["stationPresenceFresh"], "resume")
        robot.ack_fault = "DROP"
        verify("PICKUP", package)
        wait(lambda: robot.state == "WAIT_VERIFICATION" and robot.position == 2
             and mission()["stationPresenceFresh"], "delivery", 45)
        verify("DELIVERY", package)
        wait(lambda: robot.mission is None, "completion")
        assert api(f"missions/{mission_id}", token=operator)["missionStatus"] == "COMPLETED"
        assert peer.position == 4 and peer.mission is None
        print("PASS: independent fleet, mission, pause/resume, ACK retry, intersection and both verifications.", flush=True)

        wait(lambda: robot.ready, "READY for the next task")
        task, _ = create(0, 2)
        mission_id = robot.mission["missionId"]
        assignment_id = robot.mission["assignmentId"]
        robot.progress_fault = "MISSED_CHECKPOINT"
        wait(lambda: robot.state == "RECOVERY_HOLD", "missed checkpoint")
        wait(lambda: mission()["missionStatus"] == "FAILED", "backend mission failure")
        api(f"task-interventions/{task}/recover-requeue",
            dict(reason="Isolated virtual robot: simulated recovery confirmed",
                 expectedAssignmentId=assignment_id, physicalSafetyConfirmed=True,
                 loadRemovedConfirmed=True, loadReturnedToPickupConfirmed=True), maintenance)
        assert api(f"missions/{mission_id}", token=operator)["missionStatus"] == "FAILED"
        crossing = api("navigation/intersections/1", token=operator)
        endpoint = "navigation/intersections/1/recovery"
        if crossing.get("clearanceToken") and crossing.get("heldRobotCode") == robot.code:
            api(endpoint, dict(expectedClearanceToken=crossing["clearanceToken"],
                               reason="Inspect crossing after simulated checkpoint loss"), operator)
            crossing = api("navigation/intersections/1", token=operator)
        if (crossing.get("recovery") or {}).get("robotCode") == robot.code:
            api(endpoint + "/complete", dict(requestId=crossing["recovery"]["requestId"],
                reason="Verified virtual robot stopped off the simulated crossing",
                robotIsolatedOffRoute=True, crossingAndExitsClear=True, loadReturnedToPickup=True), maintenance)
        wait(lambda: robot.mission is None, "recovered assignment stop acknowledgement")
        robot_id = next(r["robotId"] for r in api("robots", token=maintenance) if r["robotCode"] == robot.code)
        recovery = api(f"robots/{robot_id}/recovery", token=maintenance)
        if recovery["removedFromRoute"]:
            api(f"robots/{robot_id}/placement", dict(
                mapRevision=recovery["mapRevision"], arucoId=robot.position,
                reason="Placed the stopped virtual robot on the confirmed free checkpoint.",
                robotPlacedOnRoute=True), maintenance)
        robot.relocalize(robot.position, "S")
        wait(lambda: robot.ready, "fresh READY after recovery")
        assert not any(r["assignmentStatus"] == "ACTIVE" for r in api("task-interventions", token=operator))
        assert api("navigation/intersections/1", token=operator).get("activeRobotCode") != robot.code
        print("PASS: missed checkpoint, recovery stop ACK, approved placement and fresh READY.", flush=True)
    finally:
        transport.stop()


if __name__ == "__main__":
    try:
        check()
    except HTTPError as exc:
        raise SystemExit(f"HTTP {exc.code} {exc.url}: {exc.read().decode()[:800]}")
