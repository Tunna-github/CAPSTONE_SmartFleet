import { useCallback, useEffect, useState } from "react";
import ChargingPanel from "../components/ChargingPanel";
import SharedMapNotice from "../components/SharedMapNotice";
import SimulationDemoPanel from "../components/SimulationDemoPanel";
import { Link } from "react-router-dom";
import { apiClient } from "../api/client";
import { getRobots, type RobotInfo } from "../api/modules/robots";
import { useCatalog } from "../api/modules/catalog";
import LiveFleetMap from "../components/LiveFleetMap";
import MissionOperationsPanel, { needsTransfer } from "../components/MissionOperationsPanel";
import useMissionWorkspace from "../hooks/useMissionWorkspace";
import { useAuth } from "../context/AuthContext";
import { useWarehouseMap } from "../context/WarehouseMapContext";
import AdminTrackingFleet from "../components/AdminTrackingFleet";
import "./AdminTracking.css";

export default function SimulationPage({ visible = true }: { visible?: boolean }) {
    const { role } = useAuth();
    const admin = role === "admin";
    const { catalog, reload: reloadCatalog } = useCatalog(visible);
    const { reloadMap } = useWarehouseMap();
    const [status, setStatus] = useState<{ enabled: boolean; mapCompatible: boolean; sceneId: string } | null>(null);
    const [robots, setRobots] = useState<RobotInfo[]>([]);
    const [fleetLoaded, setFleetLoaded] = useState(false);
    const [fleetError, setFleetError] = useState("");
    const [selectedRobot, setSelectedRobot] = useState("");
    const { missions, fresh, error: missionError, reload } = useMissionWorkspace(visible);
    const refreshMap = useCallback(() => {
        void reloadMap().catch(() => { /* The map shows its own error. */ });
        void reloadCatalog();
        void reload();
    }, [reloadMap, reloadCatalog, reload]);
    useEffect(() => {
        if (visible && status?.sceneId) refreshMap();
    }, [visible, status?.sceneId, refreshMap]);

    const active = missions.filter(m => m.assignmentStatus === "ACTIVE");
    const awaiting = active.filter(needsTransfer).length;
    const online = robots.filter(robot => robot.connectionStatus === "ONLINE").length;
    useEffect(() => {
        if (!visible) return;
        let disposed = false, loading = false;
        const refresh = async () => {
            if (loading) return;
            loading = true;
            await Promise.allSettled([
                apiClient.get("/api/v1/simulation").then(scene => {
                    if (!disposed) setStatus(scene.data);
                }).catch(() => { if (!disposed) setStatus(null); }),
                getRobots().then(fleet => {
                    if (!Array.isArray(fleet)) throw new Error("Invalid fleet response.");
                    if (!disposed) { setRobots(fleet); setFleetLoaded(true); setFleetError(""); }
                }).catch(() => { if (!disposed) setFleetError("Robot status could not be refreshed. Any values shown are from the last successful update."); }),
            ]);
            loading = false;
        };
        void refresh(); const timer = window.setInterval(() => void refresh(), 10000);
        return () => { disposed = true; window.clearInterval(timer); };
    }, [visible]);
    return <main className={admin ? "tracking-page admin-tracking" : "tracking-page"}>
        <header className="tracking-header">
            <div>
                <h1>Live tracking &amp; handover</h1>
                <p className="sf-muted text-sm mt-1">Follow robot routes, crossing permissions and delivery progress.</p>
            </div>
            <Link className="sf-button shrink-0" to="/simulation" target="_blank" rel="noopener noreferrer">Open tracking in new tab ↗</Link>
        </header>
        {admin ? <dl className="admin-tracking-summary" aria-label="Fleet overview">
            <div className="sf-card"><dt>Robots online</dt><dd>{fleetLoaded && !fleetError ? <>{online} <span>/ {robots.length} registered</span></> : "—"}</dd></div>
            <div className="sf-card"><dt>Active missions</dt><dd>{fresh ? active.length : "—"}</dd></div>
            <div className="sf-card" data-pending={fresh && awaiting > 0}><dt>Awaiting handover</dt><dd>{fresh ? awaiting : "—"}</dd></div>
        </dl> : <div className="tracking-summary" aria-label="Fleet overview">
            <span><i className={`status-dot ${fleetLoaded && !fleetError ? "online" : ""}`} /><strong>{fleetLoaded && !fleetError ? `${online} / ${robots.length}` : "—"}</strong> robots online</span>
            <span><strong>{fresh ? active.length : "—"}</strong> active missions</span>
            <span className={awaiting && fresh ? "transfer-required" : ""}><strong>{fresh ? awaiting : "—"}</strong> transfers awaiting confirmation</span>
        </div>}
        {status?.enabled && !status.mapCompatible && <p role="alert" className="sf-notice sf-notice-danger">Saved map and simulation geometry differ. Dispatch is blocked until they are recommissioned.</p>}
        {!admin && fleetError && <p role="alert" className="sf-notice sf-notice-danger">{fleetError}</p>}
        <div className="tracking-workspace">
            <section className="tracking-stage sf-card" aria-label="Fleet tracking">
                <div className="tracking-toolbar">
                    <h2>Fleet map 2D</h2>
                    <Link className="tracking-traffic-link" to="/dashboard/navigation">Intersection traffic</Link>
                    <label className="tracking-robot-filter sf-label">Robot
                        <select className="sf-input" aria-label="Tracking robot" value={selectedRobot} onChange={e => setSelectedRobot(e.target.value)}>
                            <option value="">All robots</option>
                            {robots.map(r => <option key={r.robotCode} value={r.robotCode}>{r.robotCode}</option>)}
                        </select>
                    </label>
                </div>
                {visible && <div className="tracking-viewport">
                    <LiveFleetMap robots={robots} selectedRobot={selectedRobot} onSelectRobot={setSelectedRobot}
                        showRobotStatus={false} missionSnapshot={missions} compact={admin}
                        tracking={{ catalog, fleetFresh: fleetLoaded && !fleetError }} />
                </div>}
                {!admin && <div className="tracking-fleet-strip" aria-label="Live robot status">
                    {robots.length === 0 && <p className="sf-muted text-xs p-2">No registered robots reported.</p>}
                    {robots.map(robot => {
                        const mission = active.find(m => m.robotCode === robot.robotCode);
                        return <button key={robot.robotCode} className="fleet-robot-card" aria-pressed={selectedRobot === robot.robotCode} onClick={() => setSelectedRobot(selectedRobot === robot.robotCode ? "" : robot.robotCode)}>
                            <div className="flex items-center justify-between gap-2"><strong>{robot.robotCode}</strong><span className="sf-muted text-[10px]"><i className={`status-dot ${!fleetError && robot.connectionStatus === "ONLINE" ? "online" : ""}`} />{fleetError ? "STALE" : robot.connectionStatus}</span></div>
                            <div className="flex justify-between gap-2 mt-1 text-xs"><span className="sf-muted">{robot.operationalStatus}</span><span>Battery {robot.batteryPercent ?? "?"}%</span></div>
                            <div className="robot-battery-track" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, robot.batteryPercent ?? 0))}%`, background: robot.batteryPercent != null && robot.batteryPercent < 20 ? "#d97706" : "var(--primary)" }} /></div>
                            <span className="sf-muted text-[10px] block">{mission ? `Task #${mission.taskId} · ${mission.missionStatus.replace(/_/g, " ")}` : "No active mission"}</span>
                        </button>;
                    })}
                </div>}
            </section>
            <div className={admin ? "min-w-0" : "min-w-0 overflow-auto"}><MissionOperationsPanel missions={missions} selectedRobot={selectedRobot} onSelectRobot={setSelectedRobot} fresh={fresh} error={missionError} onSaved={reload} visible={visible} catalog={catalog} />{!admin && <ChargingPanel visible={visible}/>}</div>
        </div>
        {admin && <>
            <AdminTrackingFleet robots={robots} missions={active} fleetLoaded={fleetLoaded} fleetError={fleetError} fresh={fresh}
                selectedRobot={selectedRobot} onSelectRobot={setSelectedRobot} />
            <ChargingPanel visible={visible}/>
            <SharedMapNotice visible={visible} sceneId={status?.sceneId} onMapChanged={refreshMap} />
            <SimulationDemoPanel visible={visible} onApplied={refreshMap} />
        </>}
    </main>;
}
