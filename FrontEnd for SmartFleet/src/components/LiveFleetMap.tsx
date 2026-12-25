import { useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { useWarehouseMap } from "../context/WarehouseMapContext";
import { getTrafficSnapshot, type TrafficSnapshot } from "../api/modules/navigation";
import type { RobotInfo } from "../api/modules/robots";
import type { RobotPos } from "../data/mockData";
import { WarehouseGrid } from "./WarehouseGrid";
import useRobotPoses from "../hooks/useRobotPoses";
import { estimateOdometry } from "../hooks/physicalOdometry";
import { useTheme } from "../context/ThemeContext";
import useCharging from "../hooks/useCharging";
import DashboardMap, { type DashboardMapOptions } from "./dashboard/DashboardMap";
import "./dashboard/dashboard.css";

interface Mission {
    robotCode: string; missionId: number; taskId: number; mapRevision: number;
    lastReachedArUcoId: number | null; missionStatus: string; assignmentStatus: string; nextWaypointIndex: number;
    held?: boolean;
    waypoints: { arucoId: number; row: number; col: number }[];
}
const darkColors = ["#22d3ee", "#a78bfa", "#fb923c", "#34d399", "#f472b6", "#facc15"];
const lightColors = ["#0e7490", "#7c3aed", "#c2410c", "#047857", "#be185d", "#a16207"];

export default function LiveFleetMap({ robots, selectedRobot, onSelectRobot, showRobotStatus = true, missionSnapshot, compact = false, dashboard, tracking }: { robots: RobotInfo[]; selectedRobot?: string; onSelectRobot?: (code: string) => void; showRobotStatus?: boolean; missionSnapshot?: Mission[]; compact?: boolean; dashboard?: DashboardMapOptions; tracking?: { fleetFresh: boolean; catalog: DashboardMapOptions["catalog"] } }) {
    const { warehouseLayout, links, directedLinks, mapError, mapRevision, reloadMap } = useWarehouseMap();
    const { theme } = useTheme();
    const mapPresentation = dashboard ?? tracking;
    const charging = useCharging();
    const colors = theme === "light" ? lightColors : darkColors;
    const { poses, checkpoints, syncVersion, telemetry, odometry: trackingPoses, connected, serverNow } = useRobotPoses(mapRevision);
    const [snapshotRevision, setSnapshotRevision] = useState<number | null>(null);
    const [positions, setPositions] = useState<Record<string, number>>({});
    const [localizations, setLocalizations] = useState<Record<string, { arucoId: number; receivedAtUtc: string }>>({});
    const [lastCheckpoints, setLastCheckpoints] = useState<Record<string, number>>({});
    const [mapRobots, setMapRobots] = useState<string[] | null>(null);
    const [loadedMissions, setMissions] = useState<Mission[]>([]);
    const externalSnapshot = missionSnapshot !== undefined;
    const onTraffic = dashboard?.onTraffic;
    const missions = missionSnapshot ?? loadedMissions;
    const [localSelected, setLocalSelected] = useState("");
    const selected = selectedRobot ?? localSelected;
    const setSelected = (code: string) => { setLocalSelected(code); onSelectRobot?.(code); };
    const [error, setError] = useState("");
    const [traffic, setTraffic] = useState<TrafficSnapshot | null>(null);
    const [trafficUnavailable, setTrafficUnavailable] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    const [directions, setDirections] = useState(true);
    const drag = useRef<{ x: number; y: number; panX: number; panY: number; sx: number; sy: number } | null>(null);
    const dragged = useRef(false);
    const [panning, setPanning] = useState(false);
    function fitMap() { setZoom(1); setPan({ x: 0, y: 0 }); }
    function changeZoom(amount: number) {
        const next = Math.max(1, Math.min(3, Math.round((zoom + amount) * 100) / 100));
        setZoom(next);
        setPan(p => next === 1 ? { x: 0, y: 0 } : { x: p.x * next / zoom, y: p.y * next / zoom });
    }
    useEffect(() => { setZoom(1); setPan({ x: 0, y: 0 }); }, [mapRevision]);
    useEffect(() => {
        const timer=window.setInterval(()=>void reloadMap().catch(()=>{}),15000);
        return ()=>window.clearInterval(timer);
    },[reloadMap]);
    useEffect(() => {
        const controller = new AbortController();
        let loading = false;
        async function refresh() {
            if (loading) return;
            loading = true;
            const signal = controller.signal;
            try {
                const [routed, last] = await Promise.all([
                    externalSnapshot ? Promise.resolve({ data: [] as Mission[] }) : apiClient.get<Mission[]>("/api/v1/missions", { signal, params: { activeOnly: true } }),
                    apiClient.get<{ mapRevision?: number; robotCodes?: string[];
                        positions?: Record<string, number>; localizations?: typeof localizations }>("/api/v1/demo-routing/robots/last-checkpoints", { signal }),
                ]);
                if (signal.aborted || (last.data.mapRevision != null && last.data.mapRevision !== mapRevision)) return;
                const fallback = last.data.localizations == null
                    ? (await apiClient.get<Record<string, number>>("/api/v1/demo-routing/robots/positions", { signal })).data : {};
                if (signal.aborted) return;
                setSnapshotRevision(mapRevision);
                setPositions(fallback);
                setLocalizations(last.data.localizations ?? {});
                setLastCheckpoints(last.data.positions ?? {});
                setMapRobots(last.data.robotCodes ?? null);
                setMissions(Array.isArray(routed.data) ? routed.data : []);
                setError("");
            } catch {
                if (!signal.aborted) setError("Checkpoint and mission snapshot unavailable.");
            } finally { loading = false; }
        }
        void refresh();
        const timer = window.setInterval(() => void refresh(), connected ? 12000 : 5000);
        return () => { controller.abort(); window.clearInterval(timer); };
    }, [mapRevision, externalSnapshot, syncVersion, connected]);
    useEffect(() => {
        const controller = new AbortController();
        let pending = false;
        async function refreshTraffic() {
            if (pending || controller.signal.aborted) return;
            pending = true;
            try {
                const data = await getTrafficSnapshot(controller.signal);
                if (!Array.isArray(data?.corridors) || !Array.isArray(data?.intersections)) throw new Error("Invalid traffic snapshot");
                if (!controller.signal.aborted) { setTraffic(data); setTrafficUnavailable(false); onTraffic?.(data.mapRevision === mapRevision ? data : null); }
            } catch {
                if (!controller.signal.aborted) { setTraffic(null); setTrafficUnavailable(true); onTraffic?.(null); }
            } finally { pending = false; }
        }
        void refreshTraffic();
        const timer = window.setInterval(() => void refreshTraffic(), 2000);
        return () => { controller.abort(); window.clearInterval(timer); };
    }, [mapRevision, onTraffic]);

    const points = warehouseLayout.flatMap((row, y) => row.flatMap((cell, x) =>
        cell.type === "qr" && cell.arucoId != null ? [{ id: cell.arucoId, x, y }] : []));
    const liveTraffic = traffic?.mapRevision === mapRevision ? traffic : null;
    const segments = (liveTraffic?.corridors ?? []).flatMap(hold => {
        const from = points.find(point => point.id === hold.fromArUcoId);
        const to = points.find(point => point.id === hold.toArUcoId);
        if (!from || !to || from.id === to.id) return [];
        return [{ from, to, label: hold.robotCode + " holds QR" + from.id + " → QR" + to.id }];
    });
    const crossings = (liveTraffic?.intersections ?? []).filter(crossing =>
        crossing.activeRobotCode || crossing.waitingRobotCodes.length || crossing.blockedPendingPhysicalClearance);
    const active = missions.filter(m => m.mapRevision === mapRevision && m.assignmentStatus === "ACTIVE");
    const markers = robots.flatMap<RobotPos & {checkpoint: number | null; positionKind: "live" | "stale" | "checkpoint"}>((robot, index) => {
        const matchingSnapshot = snapshotRevision === mapRevision;
        if (robot.isActive === false || matchingSnapshot && mapRobots && !mapRobots.includes(robot.robotCode)) return [];
        const mission = active.find(m => m.robotCode === robot.robotCode);
        const pose = poses[robot.robotCode];
        const event = checkpoints[robot.robotCode];
        const localized = matchingSnapshot ? localizations[robot.robotCode] : undefined;
        const liveAt = event ? Date.parse(event.acceptedAtUtc) : -Infinity;
        const snapshotAt = localized ? Date.parse(localized.receivedAtUtc) : -Infinity;
        const useEvent = event?.mapRevision === mapRevision && liveAt >= snapshotAt;
        const checkpointAge = serverNow - (useEvent ? liveAt : snapshotAt);
        const liveQr = useEvent
            ? (checkpointAge < 30000 ? event!.arucoId : null)
            : (checkpointAge < 30000 ? localized?.arucoId : matchingSnapshot ? positions[robot.robotCode] : undefined);
        const point = points.find(p => p.id === (liveQr ?? (useEvent ? event?.lastArucoId : undefined) ?? mission?.lastReachedArUcoId ??
            (matchingSnapshot ? lastCheckpoints[robot.robotCode] : undefined)));
        const poseAt = pose ? Date.parse(pose.capturedAtUtc) : -Infinity;
        const fresh = pose?.mapRevision === mapRevision && serverNow - poseAt < 3000;
        const hasPose = pose?.mapRevision === mapRevision &&
            (!point || liveQr == null || (fresh && poseAt >= (useEvent ? liveAt : snapshotAt)));
        const estimate = !hasPose && estimateOdometry(trackingPoses[robot.robotCode], mission, points, liveQr,
            connected && robot.connectionStatus === "ONLINE" && robot.operationalStatus !== "ERROR" &&
            (mapPresentation?.fleetFresh ?? true), serverNow);
        if (estimate) return [{ id: robot.robotCode, x: estimate.x, y: estimate.y, tx: estimate.x, ty: estimate.y,
            heading: undefined, battery: robot.batteryPercent ?? 0, missionId: null,
            mqtt: estimate.fresh ? "ONLINE" as const : "OFFLINE" as const,
            color: estimate.fresh ? colors[index % colors.length] : "#94a3b8",
            positionLabel: estimate.label, checkpoint: estimate.checkpoint,
            positionKind: estimate.fresh ? "live" as const : "stale" as const,
            odometryKey: estimate.key, odometryAnimate: estimate.animate }];
        if (!hasPose && !point) return [];
        const color = fresh && hasPose ? colors[index % colors.length] : hasPose ? "#94a3b8" : "#eab308";
        return [{ id: robot.robotCode, x: hasPose ? pose.x : point!.x, y: hasPose ? pose.y : point!.y,
            tx: hasPose ? pose.x : point!.x, ty: hasPose ? pose.y : point!.y,
            heading: hasPose ? pose.yaw : undefined, battery: robot.batteryPercent ?? 0,
            mqtt: (robot.connectionStatus === "ONLINE" && (hasPose ? fresh : liveQr != null) ? "ONLINE" : "OFFLINE") as "ONLINE" | "OFFLINE",
            missionId: null, color, positionLabel: hasPose ? `${fresh ? "Live" : "Stale"} ${pose.source === "ARUCO_IMU_ODOMETRY" ? "physical pose estimate" : "simulation pose"} · ${new Date(pose.capturedAtUtc).toLocaleTimeString("en-GB")}` : liveQr != null ? "Last camera-confirmed QR" : "Last recorded checkpoint · awaiting fresh camera localization",
            checkpoint: point?.id ?? null, positionKind: hasPose ? (fresh ? "live" as const : "stale" as const) : "checkpoint" as const,
            odometryKey: undefined, odometryAnimate: false }];
    });
    const onLocations = dashboard?.onLocations;
    const locations = onLocations ? JSON.stringify(Object.fromEntries(markers.map(m =>
        [m.id, { checkpoint: m.checkpoint, kind: m.positionKind }]))) : "";
    useEffect(() => {
        if (onLocations && locations) onLocations(JSON.parse(locations));
    }, [onLocations, locations]);
    const routes = active.filter(m => !selected || selected === m.robotCode).map(m => ({ robotId: m.robotCode,
        color: colors[Math.max(0, robots.findIndex(r => r.robotCode === m.robotCode)) % colors.length],
        points: (m.waypoints ?? []).map(w => ({ x: w.col, y: w.row })) }));
    for(const job of charging.jobs.filter(j=>j.state==="RETURNING" && j.mapRevision===mapRevision && (!selected||selected===j.robotCode))) {
        try {
            const path=JSON.parse(job.routeJson??"{}").route?.waypoints as {col:number;row:number}[]|undefined;
            if(path)routes.push({robotId:`charging-${job.robotCode}`,color:"#f59e0b",points:path.map(w=>({x:w.col,y:w.row}))});
        }catch {/* A corrupt route cannot invent a position. */}
    }
    const chosen = robots.find(r => r.robotCode === selected);
    const chosenMarker = markers.find(m => m.id === selected);
    const chosenMission = active.find(m => m.robotCode === selected);
    const heading = poses[selected]?.yaw;
    const odometry = telemetry[selected] && serverNow - Date.parse(telemetry[selected].receivedAt) < 5000
        ? telemetry[selected].encoderDistanceM : undefined;
    const legend = <>
        <p className="px-3 pb-1 text-xs sf-muted">{compact
            ? "Colored markers show live positions. Gray shows a stale position. Yellow shows the last confirmed QR checkpoint. Hover over a checkpoint to see its station name."
            : "Colored: live position · Gray: stale pose · Yellow: last confirmed QR. Physical positions use ArUco/IMU/odometry estimates; Webots positions use simulation measurements."}</p>
        {directedLinks && <p className="px-3 pb-1 text-xs sf-muted">Arrows: one-way lanes · Purple: pickup/delivery bays · Amber: charging · Small dots: transit QR checkpoints</p>}
    </>;
    return <div className={`h-full flex flex-col min-h-0 ${tracking ? "ops-tracking-map" : ""}`}>
        <div className="flex items-center flex-wrap gap-3 px-3 py-2 text-xs">
            <span role={mapError || error ? "alert" : "status"}>{mapError || error || (compact && mapRevision == null ? "Loading warehouse map…" :
                `Map revision ${mapRevision ?? "loading"} · ${markers.length} located robots · ${connected ? (compact ? "Live updates" : "SignalR connected") : (compact ? "Live connection unavailable" : "Snapshot/reconnecting")}`)}</span>
            {(selectedRobot === undefined || dashboard) && <label className="ml-auto">Follow robot <select aria-label="Follow robot" className="ml-2 rounded border bg-[var(--surface-2)] p-1" value={selected} onChange={e => setSelected(e.target.value)}>
                <option value="">All robots</option>{robots.map(r => <option key={r.robotCode} value={r.robotCode}>{r.robotCode}</option>)}
            </select></label>}
        </div>
        {!compact && !mapPresentation && legend}
        {!dashboard && <div className="px-3 pb-2 text-xs space-y-1" aria-label="Traffic permissions and corridor holds">
            <p className="sf-muted">Dashed lines show the planned route. Solid red shows a reserved corridor.</p>
            {tracking && <p className="sf-muted">Select a checkpoint for its station name. Gray markers show offline robots or stale positions.</p>}
            {trafficUnavailable && <p className="sf-muted">Live traffic snapshot unavailable.</p>}
            <div className={tracking ? "max-h-28 overflow-y-auto space-y-1" : "space-y-1"}>
            {segments.length > 0 && <ul className="flex flex-wrap gap-x-4">{segments.map(segment =>
                <li key={segment.label}>{segment.label}</li>)}</ul>}
            {crossings.map(crossing => <p key={crossing.intersectionArUcoId}>
                <strong>QR{crossing.intersectionArUcoId}</strong> · {crossing.blockedPendingPhysicalClearance
                    ? "Blocked for onsite recovery" + (crossing.heldRobotCode ? " · " + crossing.heldRobotCode : "")
                    : crossing.activeRobotCode
                        ? crossing.activeRobotCode + (crossing.activeRobotEntered ? " is inside" : " has permission to enter")
                        : "No entry grant"}
                {crossing.waitingRobotCodes.length > 0 && " · Waiting: " + crossing.waitingRobotCodes.join(", ")}
            </p>)}
            </div>
        </div>}
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-y border-[var(--border-subtle)]" aria-label="Map view controls">
            <div className="inline-flex items-center gap-1">
                <button className="sf-button !px-3 !py-1" aria-label="Zoom out map" disabled={zoom <= 1} onClick={() => changeZoom(-.25)}>−</button>
                <output aria-label="Map zoom" className="w-12 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</output>
                <button className="sf-button !px-3 !py-1" aria-label="Zoom in map" disabled={zoom >= 3} onClick={() => changeZoom(.25)}>+</button>
                <button className="sf-button !px-2 !py-1 text-xs" onClick={fitMap}>Fit map</button>
            </div>
            <label className="inline-flex items-center gap-2 text-xs ml-auto"><input type="checkbox" checked={directions} onChange={e => setDirections(e.target.checked)} />Lane directions</label>
            {zoom > 1 && <span className="text-xs sf-muted">Drag to move the map</span>}
        </div>
        <div className="fleet-map-canvas flex-1 min-h-[280px] overflow-hidden" style={{ cursor: zoom > 1 ? panning ? "grabbing" : "grab" : undefined, touchAction: zoom > 1 ? "none" : "auto" }}
            onPointerDown={event => {
                dragged.current = false;
                if (zoom <= 1 || event.button !== 0) return;
                const matrix = event.currentTarget.querySelector("svg")?.getScreenCTM();
                if (matrix) drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y, sx: matrix.a, sy: matrix.d };
            }}
            onPointerMove={event => {
                const start = drag.current;
                if (!start) return;
                const dx = event.clientX - start.x, dy = event.clientY - start.y;
                if (!dragged.current && Math.hypot(dx, dy) < 4) return;
                dragged.current = true; setPanning(true);
                event.currentTarget.setPointerCapture(event.pointerId);
                setPan({ x: start.panX + dx / start.sx, y: start.panY + dy / start.sy });
            }}
            onPointerUp={event => { drag.current = null; setPanning(false); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
            onPointerCancel={() => { drag.current = null; setPanning(false); }}
            onPointerLeave={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) drag.current = null; }}
            onClickCapture={event => { if (dragged.current) { event.preventDefault(); event.stopPropagation(); dragged.current = false; } }}>
            {(compact || mapPresentation) && mapRevision == null ? <div className="admin-tracking-map-empty sf-muted">
                {mapError ? "Warehouse map unavailable." : "Waiting for the saved warehouse map…"}
            </div> : mapPresentation ? <DashboardMap grid={warehouseLayout} links={links} directed={directedLinks} showDirections={directions}
                scale={zoom} pan={pan} markers={markers} robots={robots} missions={active} routes={routes} traffic={liveTraffic}
                selected={selected} onSelect={setSelected} catalog={mapPresentation.catalog} fleetFresh={mapPresentation.fleetFresh} compactLabels={!!tracking} />
            : <WarehouseGrid robots={markers} grid={warehouseLayout} links={links} focusQrNetwork showStationLabels={!compact}
            directedLinks={directedLinks}
            scale={zoom} panOffset={pan} showDirections={directions}
            missionRoutes={routes} heldSegments={segments} onRobotClick={setSelected} animateRobots={false} />}</div>
        {showRobotStatus && <div className="flex flex-wrap gap-2 p-2 border-t border-[var(--border-subtle)]" aria-label="Live robot status">
            {robots.map((robot,index) => {
                const mission=active.find(m=>m.robotCode===robot.robotCode);
                return <button key={robot.robotCode} onClick={()=>setSelected(robot.robotCode)}
                    aria-pressed={selected === robot.robotCode} className="fleet-robot-card rounded-lg border px-3 py-2 text-left text-xs flex-1 min-w-[180px]">
                    <strong style={{color:colors[index%colors.length]}}>{robot.robotCode}</strong> · {robot.operationalStatus} · {robot.connectionStatus}
                    <span className="block mt-1">Battery {robot.batteryPercent ?? "?"}% · {mission ? `Task #${mission.taskId} · ${mission.missionStatus}` : "No active task"}</span>
                </button>;
            })}
        </div>}
        {chosen && (!compact || heading != null || odometry != null || chosenMarker?.odometryKey && !mapPresentation) &&
            <p className="px-3 py-2 text-xs border-t border-[var(--border-subtle)]">
            {chosen.robotCode}
            {!compact && <> · {chosen.operationalStatus} · {chosen.connectionStatus} · Battery {chosen.batteryPercent ?? "?"}%
                {chosenMission ? ` · Task #${chosenMission.taskId} · ${chosenMission.missionStatus}` : " · No active mission"}</>}
            {heading != null && ` · Heading ${heading.toFixed(1)}°`}
            {odometry != null && ` · Odometry ${odometry.toFixed(2)} m (session)`}
            {!mapPresentation && chosenMarker?.odometryKey && <> · {chosenMarker.positionLabel}</>}</p>}
        {compact && !mapPresentation && <details className="admin-tracking-legend"><summary>Map legend</summary>{legend}</details>}
    </div>;
}
