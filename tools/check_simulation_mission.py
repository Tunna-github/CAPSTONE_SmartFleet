"""End-to-end demo check: real controller movement + FE07 operator confirmations.

Creates AUTO test tasks for commissioned station pairs in the isolated Compose demo
database (one pair on a fresh seed). Never targets Aiven.
"""
import json
import argparse
import os
import sys
from pathlib import Path
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse
import uuid
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--single', action='store_true')
parser.add_argument('--manual', action='store_true')
parser.add_argument('--robot-code', default='R02', help='Robot selected for MANUAL checks')
parser.add_argument('--pickup-station-id', type=int)
parser.add_argument('--delivery-station-id', type=int)
parser.add_argument('--station-credentials', type=Path, action='append', default=[],
                    help='Private JSON exported when provisioning station operators')
parser.add_argument('--cutover-project', help='Isolated station test project: upgrade catalog codes while stopped at pickup')
args = parser.parse_args()
assert bool(args.pickup_station_id) == bool(args.delivery_station_id), 'Supply both station IDs'

root = Path(__file__).resolve().parents[1]
env = dict(line.split("=", 1) for line in (root / ".env").read_text().splitlines() if "=" in line)
base = os.environ.get("SMARTFLEET_DEMO_URL", "http://127.0.0.1:" + env.get("WEB_PORT", "8080"))
if args.cutover_project:
    assert args.cutover_project.startswith('smartfleet-station-') and urlparse(base).port == 8086
    assert args.manual, 'Cutover checks require a single manual test mission'
token = None

for attempt in range(60):
    try:
        with urllib.request.urlopen(base + "/healthz", timeout=5):
            break
    except urllib.error.URLError:
        if attempt == 59:
            raise
        time.sleep(1)


def call(path, data=None, authorized=True, expected=(200, 201), *, session_token=None):
    headers = {"Content-Type": "application/json"}
    request_token = session_token or token
    if authorized and request_token:
        headers["Authorization"] = "Bearer " + request_token
    request = urllib.request.Request(base + path, data=None if data is None else json.dumps(data).encode(), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            status = response.status
            body = response.read()
    except urllib.error.HTTPError as ex:
        status, body = ex.code, ex.read()
    if status not in expected:
        raise RuntimeError(f"{path}: HTTP {status}: {body.decode()[:500]}")
    return json.loads(body) if body else None


session = call("/api/v1/auth/login", {"usernameOrEmail": "operator", "password": env["DEMO_OPERATOR_PASSWORD"]}, False)
token = session["accessToken"]
assert call("/api/v1/simulation")["mapCompatible"]
call("/api/v1/simulation/session", {}, False, (401,))
call("/api/v1/simulation/bridge/register", {"runId": str(uuid.uuid4()), "worldSha256": "invalid"}, False, (401,))
before=[]
for _ in range(120):
    before=call("/api/v1/simulation/poses")["poses"]
    if len(before)==2 and len(call("/api/v1/demo-routing/robots/positions"))==2:
        break
    time.sleep(1)
assert len(before) == 2, "Both simulated robots must localize within 120 seconds"
existing = call("/api/v1/missions")
assert not any(m["assignmentStatus"] == "ACTIVE" for m in existing), "Finish existing demo tasks before running this check"
tasks = []
catalog = call('/api/v1/warehouse-catalog')
pickups = [s for s in catalog['stations'] if s['usable'] and s['type'] in ('PICKUP','TRANSFER')]
deliveries = [s for s in catalog['stations'] if s['usable'] and s['type'] in ('DELIVERY','TRANSFER')]
# Keep a bounded smoke scenario; transfer points can appear in either list.
preferred_pickup = next((s for s in pickups if s['code']=='P1'), pickups[0] if pickups else None)
preferred_delivery = next((s for s in deliveries if s['code']=='D1' and s['stationId']!=preferred_pickup['stationId']), None) if preferred_pickup else None
if preferred_pickup and not preferred_delivery:
    preferred_delivery = next((s for s in deliveries if s['stationId']!=preferred_pickup['stationId']), None)
routes = [(preferred_pickup,preferred_delivery)] if preferred_pickup and preferred_delivery else []
if args.pickup_station_id:
    routes = [(next(s for s in pickups if s['stationId']==args.pickup_station_id), next(s for s in deliveries if s['stationId']==args.delivery_station_id))]
assert routes, 'Configure active mapped pickup/delivery stations first'
if args.single or args.manual: routes = routes[:1]

def handover_tokens(session_token):
    assignments = call("/api/v1/operator-stations/me", session_token=session_token)
    return {(item["stationId"], stage): session_token for item in assignments
            for stage, permission in (("PICKUP", "canPickup"), ("DELIVERY", "canDelivery"))
            if item[permission]}

verification_tokens = handover_tokens(token)
required = {(station['stationId'], stage) for pickup, delivery in routes
            for station, stage in ((pickup, "PICKUP"), (delivery, "DELIVERY"))}
for path in args.station_credentials:
    exported = json.loads(path.read_text(encoding="utf-8-sig"))
    for account in exported if isinstance(exported, list) else exported["created"]:
        station_id = account["stationId"]
        if not any(station == station_id for station, _ in required - verification_tokens.keys()):
            continue
        station_session = call("/api/v1/auth/login",
            {"usernameOrEmail": account["username"], "password": account["password"]}, False)
        verification_tokens.update(handover_tokens(station_session["accessToken"]))
missing = required - verification_tokens.keys()
if missing:
    pairs = ", ".join(f"{stage} at station {station}" for station, stage in sorted(missing))
    raise SystemExit(f"Missing station operator credentials for {pairs}. Configure station responsibility "
                     "and pass the private account export using --station-credentials before running the mission check.")

task_packages = {}
for pickup, delivery in routes:
    assert pickup['warehouseId']==delivery['warehouseId']
    task = call("/api/v1/transport-tasks", {"warehouseId": pickup['warehouseId'], "pickupStationId": pickup['stationId'], "deliveryStationId": delivery['stationId'],
        "payloadWeightKg": 1, "packageCode": f"TEST-PACKAGE-{uuid.uuid4().hex}", "priorityLevel": 2, "dispatchMode": "MANUAL" if args.manual else "AUTO", "itemDescription": "Compose integration check"})
    task_packages[task['taskId']] = task['packageCode']
    tasks.append(task["taskId"])
    if args.manual:
        available = call(f'/api/v1/transport-tasks/{task["taskId"]}/available-robots?includeIneligible=true')
        selected = next(r for r in available if r['robotCode']==args.robot_code)
        assert selected['isEligible'],selected.get('ineligibilityReason')
        assigned = call(f'/api/v1/transport-tasks/{task["taskId"]}/assign',{'robotId':selected['robotId']})
        print('MANUAL assignment accepted for '+args.robot_code,flush=True)
print("Created demo tasks", tasks, flush=True)
events = []
states = {}
waypoint_cursors = {}
confirmed = set()
wrong_checked = False
cutover_checked = False
poses = []
deadline = time.monotonic() + 600
while time.monotonic() < deadline:
    missions = [m for m in call("/api/v1/missions") if m["taskId"] in tasks]
    poses.extend(call("/api/v1/simulation/poses")["poses"])
    for mission in missions:
        mid = mission["missionId"]
        status = mission["missionStatus"]
        if states.get(mid) != status:
            states[mid] = status
            events.append({"missionId": mid, "robotCode": mission["robotCode"], "status": status})
            print("Mission", mid, mission["robotCode"], status, flush=True)
        cursor = (mission.get('nextWaypointIndex'), mission.get('lastReachedArUcoId'))
        if waypoint_cursors.get(mid) != cursor:
            waypoint_cursors[mid] = cursor
            print('Mission', mid, 'next waypoint', cursor[0], 'last camera QR', cursor[1], flush=True)
        assert status not in ("FAILED", "CANCELLED"), f"Mission failed: {mid}"
        stage = "PICKUP" if status == "AT_PICKUP" else "DELIVERY" if status == "AT_DELIVERY" else None
        if stage and (mid, stage) not in confirmed and mission["stationPresenceFresh"]:
            if args.cutover_project and not cutover_checked:
                assert mission['packageRequired']
                subprocess.run(['docker', 'compose', '-p', args.cutover_project, 'exec', '-T', 'database',
                    'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'smartfleet', '-d', 'smartfleet'],
                    input=(root/'deploy/unify-demo-verification-codes.sql').read_text(),text=True,capture_output=True,check=True,cwd=root)
                updated = call(f'/api/v1/missions/{mid}')
                assert updated['packageRequired']
                assert updated['waypoints'] == mission['waypoints']
                latest = call('/api/v1/warehouse-catalog')
                assert next(s for s in latest['stations'] if s['arucoId']==2)['qrCodePayload']=='QR2'
                assert next(s for s in latest['stations'] if s['arucoId']==7)['qrCodePayload']=='QR7'
                cutover_checked = True
                print('PASS: live catalog cutover; active mission keeps its package verification and route.',flush=True)
            verification = {"requestId": str(uuid.uuid4()), "stage": stage, "type": "QRCODE",
                "scannedPackageCode": task_packages[mission['taskId']],
                "physicalTransferConfirmed": True, "note": None}
            station = mission['pickupStationId'] if stage == 'PICKUP' else mission['deliveryStationId']
            verifier = verification_tokens[(station, stage)]
            if not wrong_checked:
                checkpoint = mission['pickupArUcoId'] if stage == 'PICKUP' else mission['deliveryArUcoId']
                rejected = call(f"/api/v1/missions/{mid}/verifications",
                    {**verification, "scannedPackageCode": f"QR{checkpoint}"}, expected=(422,), session_token=verifier)
                assert not rejected["accepted"]
                wrong_checked = True
                verification["requestId"] = str(uuid.uuid4())
            result = call(f"/api/v1/missions/{mid}/verifications", verification, session_token=verifier)
            assert result["accepted"]
            confirmed.add((mid, stage))
    if len(missions) == len(tasks) and all(m["missionStatus"] == "COMPLETED" for m in missions):
        break
    time.sleep(1)
else:
    raise RuntimeError("Mission timeout: " + str(states))
for code in {m['robotCode'] for m in missions}:
    positions = [(p["x"], p["y"]) for p in poses if p["robotCode"] == code]
    assert positions and max(p[0] for p in positions)-min(p[0] for p in positions) + max(p[1] for p in positions)-min(p[1] for p in positions) > .5, "No measured movement: " + code
assert len(confirmed) == len(tasks)*2
result = {"tasks": tasks, "events": events, "poseSamples": len(poses), "verificationStages": len(confirmed), "wrongQrRejected": wrong_checked,
    "liveCodeCutoverChecked": cutover_checked, "usedFrozenMissionCodes": True,
    "robots": call("/api/v1/robots"), "finalMissions": missions}
output = Path(os.environ.get("SMARTFLEET_EVIDENCE_DIR", root / "test-results/simulation"))
output.mkdir(parents=True, exist_ok=True)
(output / "mission-check.json").write_text(json.dumps(result, indent=2))
print(f"PASS: {len(tasks)} real Webots missions completed; measured movement and {len(confirmed)} verifications persisted.", flush=True)
