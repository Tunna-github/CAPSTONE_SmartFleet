import MissionEnergyPanel from "./MissionEnergyPanel";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useCatalog, type Catalog } from "../api/modules/catalog";
import MissionVerificationPanel from "./MissionVerificationPanel";
import type { TrackingMission } from "../hooks/useMissionWorkspace";

export function needsTransfer(m: TrackingMission) {
    return m.assignmentStatus === "ACTIVE" && (
        m.missionStatus === "AT_PICKUP" && !m.pickupVerified ||
        m.missionStatus === "AT_DELIVERY" && !m.deliveryVerified);
}

const missionLabels: Record<string, string> = {
    INITIALIZING: "Waiting for robot to start",
    NAVIGATING_TO_PICKUP: "Traveling to pickup",
    AT_PICKUP: "Stopped at pickup",
    NAVIGATING_TO_DELIVERY: "Traveling to delivery",
    AT_DELIVERY: "Stopped at delivery",
    FAILED: "Mission failed",
};

export default function MissionOperationsPanel({ missions, selectedRobot, onSelectRobot, fresh, error, onSaved, visible, catalog: suppliedCatalog }: {
    missions: TrackingMission[]; selectedRobot: string; onSelectRobot: (code: string) => void;
    fresh: boolean; error: string; onSaved: () => Promise<void>; visible: boolean; catalog?: Catalog | null;
}) {
    const { user, role } = useAuth();
    const admin = role === "admin";
    const { catalog: localCatalog } = useCatalog(visible && suppliedCatalog === undefined);
    const catalog = suppliedCatalog === undefined ? localCatalog : suppliedCatalog;
    const canVerify = user?.roles.includes("Warehouse Operator") ?? false;
    const canConfirm = (mission: TrackingMission) => canVerify && needsTransfer(mission) &&
        (mission.missionStatus === "AT_PICKUP" ? mission.canVerifyPickup === true : mission.canVerifyDelivery === true);
    const active = missions.filter(m => m.assignmentStatus === "ACTIVE")
        .sort((a, b) => Number(canConfirm(b)) - Number(canConfirm(a)) ||
            Number(needsTransfer(b)) - Number(needsTransfer(a)) || b.missionId - a.missionId);
    const current = selectedRobot ? active.find(m => m.robotCode === selectedRobot) : active[0];
    const nextCheckpoint = current?.waypoints?.[current.nextWaypointIndex];
    const station = (id: number, type: string, stationId?: number | null, warehouseId?: number) => {
        const s = catalog?.stations.find(s => (stationId != null ? s.stationId === stationId : s.arucoId === id &&
            (warehouseId == null || s.warehouseId === warehouseId)) && (s.type === type || s.type === "TRANSFER"));
        return s?.name ?? `Transfer point QR${id}`;
    };
    const verificationPoint = (id: number, stationId?: number | null, warehouseId?: number) => {
        const s = catalog?.stations.find(s => stationId != null ? s.stationId === stationId : s.arucoId === id && (warehouseId == null || s.warehouseId === warehouseId));
        return s ? { name: s.name } : undefined;
    };
    return <aside className="operations-panel sf-card" id={admin ? "tracking-handover" : undefined} tabIndex={admin ? -1 : undefined} aria-label="Mission operations">
        <div className="operations-panel-heading">
            <div>{!admin && <p className="sf-eyebrow">{canVerify ? "OPERATOR WORKSPACE" : "FLEET MONITORING"}</p>}<h2>Mission &amp; handover</h2>{current && <p className="text-xs sf-muted mt-1">{current.robotCode} · Task #{current.taskId} · Mission M{current.missionId}</p>}</div>
            {!admin && <span className="sf-count">{active.length}</span>}
        </div>
        <div className="operations-panel-body">
            {!admin && !current && <p className="sf-muted text-xs mb-4">Track the robot, check the goods, then confirm the transfer here.</p>}
            {error && <p role="alert" className="sf-notice sf-notice-danger">{error}</p>}
            {!fresh && <p role="status" className="sf-notice mb-3">{admin ? (current ? "Showing the last mission update." : error ? "Mission data is unavailable. Retrying automatically." : "Waiting for current mission data…") : "Refreshing mission state. Transfer confirmation is locked until a current snapshot is available."}</p>}
            {!admin && active.length > 1 && <label className="sf-label mb-4">Active mission
                <select className="sf-input mt-1" aria-label="Active mission" value={current?.robotCode ?? ""} onChange={e => onSelectRobot(e.target.value)}>
                    {!current && <option value="">Select a robot</option>}
                    {active.map(m => <option key={m.missionId} value={m.robotCode}>{m.robotCode} · Task #{m.taskId}{canConfirm(m) ? " · Confirm transfer" : needsTransfer(m) ? " · Waiting for station operator" : ""}</option>)}
                </select>
            </label>}
            {current ? <section key={current.missionId}>
                <div className="flex flex-wrap items-center gap-2 justify-between mb-1">
                    <h3 className="sf-muted text-xs font-medium">{missionLabels[current.missionStatus] ?? current.missionStatus.replace(/_/g, " ")}</h3>
                    {needsTransfer(current) && <span className="sf-badge sf-badge-amber">{canConfirm(current) ? "Action required" : "Awaiting confirmation"}</span>}
                </div>
                {!!current.routeVersion && <p className="mt-2 text-xs font-medium text-[var(--primary)]">Route updates · {current.routeVersion}</p>}
                {nextCheckpoint && <p className="mt-1 text-xs sf-muted">Next planned checkpoint · QR{nextCheckpoint.arucoId}</p>}
                <details className="mission-route-details mt-3" open={admin || !needsTransfer(current)}>
                <summary className="text-xs sf-muted">QR{current.pickupArUcoId} → QR{current.deliveryArUcoId} <span className="float-right">Route details</span></summary>
                <div className="handover-route">
                    <div><span className="route-dot"/><div><p className="sf-eyebrow">PICKUP · QR{current.pickupArUcoId}</p><strong>{station(current.pickupArUcoId, "PICKUP", current.pickupStationId, current.warehouseId)}</strong></div><span className="sf-muted text-xs">{current.pickupVerified ? "Verified" : "Unconfirmed"}</span></div>
                    <div><span className="route-dot route-dot-delivery"/><div><p className="sf-eyebrow">DELIVERY · QR{current.deliveryArUcoId}</p><strong>{station(current.deliveryArUcoId, "DELIVERY", current.deliveryStationId, current.warehouseId)}</strong></div><span className="sf-muted text-xs">{current.deliveryVerified ? "Verified" : "Unconfirmed"}</span></div>
                </div>
                <div className="mt-4 mb-3"><div className="flex justify-between sf-muted text-xs mb-2"><span>Camera-confirmed checkpoints</span><span>{Math.min(current.nextWaypointIndex, current.waypoints?.length ?? 0)} / {current.waypoints?.length ?? 0}</span></div>
                    <div className="flex gap-1" aria-label="Route progress">{current.waypoints?.map((w, i) => <span key={i} title={`QR${w.arucoId} · ${i < current.nextWaypointIndex ? "Reached" : "Upcoming"}`} className={`route-segment ${i < current.nextWaypointIndex ? "reached" : ""}`} />)}</div></div>
                </details>
                {current.held && <p role="status" className="sf-notice">Safety hold active. Resolve the robot state before continuing.</p>}
                {current.failureReason && <p className="sf-notice sf-notice-danger">{current.failureReason}</p>}
                <MissionEnergyPanel missionId={current.missionId} />
                <MissionVerificationPanel mission={{ ...current, stationPresenceFresh: current.stationPresenceFresh && fresh }} canVerify={canVerify} onSaved={onSaved} visible={visible} compact pickupPoint={verificationPoint(current.pickupArUcoId, current.pickupStationId, current.warehouseId)} deliveryPoint={verificationPoint(current.deliveryArUcoId, current.deliveryStationId, current.warehouseId)} />
                {!needsTransfer(current) && (!admin || current.missionStatus === "FAILED") && <div className="sf-empty mt-4"><strong>{current.missionStatus === "FAILED" ? "Recovery required" : "Following mission progress"}</strong><p>{current.missionStatus === "FAILED" ? "The assignment remains held until authorized recovery. Use robot safety controls." : "The confirmation form appears when the robot reaches pickup or delivery."}</p></div>}
            </section> : (fresh || !admin) && <div className="sf-empty">{!admin && <span className="sf-empty-icon" aria-hidden="true">↗</span>}
                <h3>{selectedRobot ? `${selectedRobot} has no active mission` : admin ? "No active missions" : "Ready for the next mission"}</h3>
                {!admin && <>
                    <p>{canVerify ? "Create and assign a transport task. Its route and handover steps will appear here." : "Assigned missions and transfer progress appear here. Warehouse Operators confirm goods transfers."}</p>
                    {canVerify && <Link className="sf-button sf-button-primary mt-4 inline-flex" to="/dashboard/tasks">Go to tasks</Link>}
                </>}
            </div>}
        </div>
        {role !== "maintenance" && <Link className="operations-panel-footer" to={role === "admin" ? "/admin/qr-missions" : "/dashboard/qr-missions"}>View mission &amp; verification history <span>↗</span></Link>}
    </aside>;
}
