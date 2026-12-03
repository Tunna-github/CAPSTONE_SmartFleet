"""Validated virtual placement. No physical robot, navigation or mission writes."""
import math

def placements(envelope, manifest):
    if envelope.get("sceneId") != manifest["sceneId"] or envelope.get("worldSha256") != manifest["worldSha256"]:
        raise ValueError("Saved simulation setup belongs to a different commissioned world")
    request = envelope["request"]
    if envelope["mapRevision"] != request["expectedMapRevision"]:
        raise ValueError("Map revision does not match placement request")
    slots = request["robots"]
    codes = {r['code'] for r in manifest['robots']}
    if len(slots) != len(codes) or {s["robotCode"] for s in slots} != codes:
        raise ValueError("Only this world's commissioned simulation identities can be placed")
    anchors = {a["arucoId"]: a for a in manifest["anchors"]}
    bay_start = envelope.get("placementKind") == "MAP2_CHARGING_START"
    if bay_start:
        bays = sorted(qr for qr, a in anchors.items() if a.get("operationalRole") == "CHARGING")
        homes = dict(zip((r["code"] for r in manifest["robots"]), bays))
        if (request.get("expectedMapKey") != "map2" or not manifest.get("directedLinks")
                or len(bays) != len(slots)
                or any(not s["enabled"] or homes[s["robotCode"]] != s["arucoId"]
                       or s["headingDeg"] != 180 for s in slots)):
            raise ValueError("Invalid Map 2 charging positions")
    occupied = set()
    result = {}
    for slot in slots:
        code = slot["robotCode"]
        if slot["headingDeg"] not in (0, 90, -90, 180) or type(slot["enabled"]) is not bool:
            raise ValueError("Invalid heading or enabled flag")
        if not slot["enabled"]:
            result[code] = None
            continue
        anchor = anchors[slot["arucoId"]]
        if (anchor["arucoId"] in occupied or anchor["arucoId"] in manifest["intersections"]
                or (anchor.get("operationalRole") == "CHARGING" and not bay_start)):
            raise ValueError("Duplicate, intersection or charging QR")
        occupied.add(anchor["arucoId"])
        yaw = math.radians(slot["headingDeg"] - manifest["worldToMapYawDeg"])
        # Floor camera is forward of the chassis centre. Real camera READY,
        # not this computed placement, must verify the resulting checkpoint.
        result[code] = (anchor["worldX"] - .075 * math.cos(yaw),
                        anchor["worldY"] - .075 * math.sin(yaw), yaw)
    return result


def apply(supervisor, manifest, envelope):
    wanted = placements(envelope, manifest)
    active = []
    for spec in manifest["robots"]:
        code = spec["code"]
        node = supervisor.getFromDef(spec["defName"])
        if node is None:
            raise RuntimeError("Commissioned simulation node missing")
        position = wanted[code]
        if position is None:
            node.remove()
            continue
        x, y, yaw = position
        translation = node.getField("translation")
        z = translation.getSFVec3f()[2]
        translation.setSFVec3f([x, y, z])
        node.getField("rotation").setSFRotation([0, 0, 1, yaw])
        node.resetPhysics()
        active.append((code, node))
    supervisor.step(int(supervisor.getBasicTimeStep()))
    for _, node in active:
        node.resetPhysics()
        node.restartController()
    return active
