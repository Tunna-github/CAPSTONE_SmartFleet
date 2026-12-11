export interface OdometrySegment {
    missionId: number; mapRevision: number; waypointIndex: number;
    fromArUcoId: number; toArUcoId: number; distanceM: number; lengthM: number;
    phase: "MOVING" | "HOLD";
}
export interface PhysicalOdometry {
    sessionId: string; sequence: number; capturedAtUtc: string; segment: OdometrySegment | null;
}

interface TrackingMission {
    missionId: number; mapRevision: number; nextWaypointIndex: number; lastReachedArUcoId: number | null;
    missionStatus: string; held?: boolean; waypoints: { arucoId: number; col: number; row: number }[];
}

export function acceptOdometry(previous: PhysicalOdometry | undefined, next: PhysicalOdometry, revision: number | null) {
    if (!next.sessionId || !Number.isSafeInteger(next.sequence) || next.sequence < 1 ||
        !Number.isFinite(Date.parse(next.capturedAtUtc))) return false;
    const leg = next.segment;
    if (leg !== null && (!leg || leg.mapRevision !== revision || !Number.isSafeInteger(leg.waypointIndex) ||
        !Number.isFinite(leg.distanceM) || leg.distanceM < 0 || !Number.isFinite(leg.lengthM) ||
        leg.lengthM <= 0 || !["MOVING", "HOLD"].includes(leg.phase))) return false;
    return !previous || (previous.sessionId === next.sessionId
        ? next.sequence > previous.sequence
        : Date.parse(next.capturedAtUtc) > Date.parse(previous.capturedAtUtc));
}

export function estimateOdometry(pose: PhysicalOdometry | undefined, mission: TrackingMission | undefined,
    points: { id: number; x: number; y: number }[], currentCheckpoint: number | null | undefined,
    online: boolean, serverNow: number) {
    const leg = pose?.segment;
    if (!leg || !mission || leg.missionId !== mission.missionId || leg.mapRevision !== mission.mapRevision ||
        leg.waypointIndex !== mission.nextWaypointIndex || leg.fromArUcoId !== mission.lastReachedArUcoId ||
        (currentCheckpoint != null && currentCheckpoint !== leg.fromArUcoId) ||
        (!mission.missionStatus.startsWith("NAVIGATING_") && mission.missionStatus !== "PAUSED")) return;
    const from = points.find(p => p.id === leg.fromArUcoId);
    const to = points.find(p => p.id === leg.toArUcoId);
    const waypoints = mission.waypoints;
    if (!from || !to || from === to ||
        (from.x !== to.x && from.y !== to.y) ||
        waypoints?.[leg.waypointIndex - 1]?.arucoId !== from.id ||
        waypoints?.[leg.waypointIndex]?.arucoId !== to.id) return;
    const age = serverNow - Date.parse(pose.capturedAtUtc);
    const fresh = online && age >= -1000 && age < 3000;
    const progress = Math.min(1, leg.distanceM / leg.lengthM);
    const held = mission.held === true || mission.missionStatus === "PAUSED" || leg.phase === "HOLD";
    const label = "Odometry estimate" + (fresh ? "" : " (stale)") +
        " · Last confirmed QR" + from.id + " · Next QR" + to.id +
        " · Segment distance " + leg.distanceM.toFixed(2) + " / " + leg.lengthM.toFixed(2) +
        " m · Estimated progress " + Math.round(progress * 100) + "%" +
        (progress >= 1 ? " · Awaiting checkpoint confirmation" : held ? " · Held" : "");
    return {
        x: from.x + progress * (to.x - from.x), y: from.y + progress * (to.y - from.y),
        checkpoint: from.id, label, fresh,
        animate: fresh && !held,
        key: [pose.sessionId, leg.missionId, leg.mapRevision, leg.waypointIndex].join("/"),
    };
}
