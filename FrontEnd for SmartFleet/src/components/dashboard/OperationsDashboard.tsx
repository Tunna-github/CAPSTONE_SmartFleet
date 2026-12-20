import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAnalytics, vietnamDay } from "../../api/modules/analytics";
import { useCatalog } from "../../api/modules/catalog";
import type { TrafficSnapshot } from "../../api/modules/navigation";
import { getRobots, type RobotInfo } from "../../api/modules/robots";
import { apiClient } from "../../api/client";
import { useData } from "../../context/DataContext";
import { useWarehouseMap } from "../../context/WarehouseMapContext";
import useMissionWorkspace, { type TrackingMission } from "../../hooks/useMissionWorkspace";
import LiveFleetMap from "../LiveFleetMap";
import MissionEnergyPanel from "../MissionEnergyPanel";
import { needsTransfer } from "../MissionOperationsPanel";
import type { DashboardLocation } from "./DashboardMap";
import "./dashboard.css";

type Mission = TrackingMission & { statusHistory?: { newStatus: string; reason?: string; changedAt: string }[] };
const qr = (id: number | null | undefined) => id == null ? "—" : `QR${id}`;
const label = (value?: string | null) => value?.toLowerCase().replace(/_/g, " ").replace(/^./, c => c.toUpperCase()) || "Unknown";
const timestamp = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit",
}) : "Time unavailable";
const battery = (value: number | null | undefined) => value == null ? "—" : `${Math.round(value)}%`;
const severe = (value?: string | null) => ["HIGH", "CRITICAL", "FATAL", "ERROR"].includes(value?.toUpperCase() ?? "");
const emptyRobots: RobotInfo[] = [];

function Panel({ id, title, link, action, children }: { id: string; title: string; link?: string; action?: string; children: ReactNode }) {
    return <section className="ops-panel" aria-labelledby={id}>
        <header><h2 id={id}>{title}</h2>{link && <Link to={link}>{action} <span aria-hidden="true">↗</span></Link>}</header>
        {children}
    </section>;
}

function useFleetSnapshot() {
    const [robots, setRobots] = useState<RobotInfo[] | null>(null);
    const [fleetError, setError] = useState(false);
    useEffect(() => {
        let stopped = false, timer = 0;
        async function refresh() {
            try {
                const fleet = await getRobots();
                if (!Array.isArray(fleet)) throw new Error("Invalid fleet snapshot");
                if (!stopped) { setRobots(fleet); setError(false); }
            } catch {
                if (!stopped) setError(true);
            } finally {
                if (!stopped) timer = window.setTimeout(refresh, 5000);
            }
        }
        timer = window.setTimeout(refresh, 0);
        return () => { stopped = true; window.clearTimeout(timer); };
    }, []);
    return { robots, fleetError };
}

function useRecentCompletions() {
    const [completed, setCompleted] = useState<Mission[] | null>(null);
    const [historyError, setError] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        let timer = 0;
        async function refresh() {
            try {
                const { data } = await apiClient.get<Mission[]>("/api/v1/missions", { signal: controller.signal });
                if (!Array.isArray(data)) throw new Error("Invalid mission history");
                if (!controller.signal.aborted) {
                    setCompleted(data.filter(m => m.missionStatus === "COMPLETED"));
                    setError(false);
                }
            } catch {
                if (!controller.signal.aborted) setError(true);
            } finally {
                if (!controller.signal.aborted) timer = window.setTimeout(refresh, 30000);
            }
        }
        timer = window.setTimeout(refresh, 0);
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, []);
    return { completed, historyError };
}

export default function OperationsDashboard({ admin }: { admin: boolean }) {
    const { robots, fleetError } = useFleetSnapshot();
    const { missions, fresh, error } = useMissionWorkspace(true);
    const { catalog } = useCatalog();
    const { completed, historyError } = useRecentCompletions();
    const { tasks, tasksError, logs, refreshTasks } = useData();
    const day = vietnamDay();
    const { report, error: reportError } = useAnalytics(`from=${day}&to=${day}`);
    const [trafficSnapshot, setTraffic] = useState<TrafficSnapshot | null | undefined>(undefined);
    const { mapRevision, warehouseLayout } = useWarehouseMap();
    const displayNames = useMemo(() => new Map(warehouseLayout.flatMap(row => row
        .filter(c => c.type === "qr" && c.arucoId != null && c.displayName?.trim())
        .map(c => [c.arucoId, c.displayName!]))), [warehouseLayout]);
    const traffic = trafficSnapshot?.mapRevision === mapRevision ? trafficSnapshot : null;
    const [locations, setLocations] = useState<Record<string, DashboardLocation>>({});
    const [selected, setSelected] = useState("");
    const [search, setSearch] = useState("");
    useEffect(() => {
        if (admin) return;
        let disposed = false, timer = 0;
        async function refresh() {
            try { await refreshTasks(); } catch { /* The task context exposes the error. */ }
            if (!disposed) timer = window.setTimeout(refresh, 15000);
        }
        // The application context loads the initial operator task snapshot.
        timer = window.setTimeout(refresh, 15000);
        return () => { disposed = true; window.clearTimeout(timer); };
    }, [admin, refreshTasks]);

    const fleet = robots ?? emptyRobots;
    const fleetFresh = robots != null && !fleetError;
    const active = missions.filter(m => m.assignmentStatus === "ACTIVE");
    const transfers = active.filter(needsTransfer);
    const incidents = fleet.flatMap(r => (r.openIncidents ?? []).map(i => ({ ...i, code: r.robotCode })))
        .sort((a, b) => Number(severe(b.severity)) - Number(severe(a.severity)) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const waiting = new Set(traffic?.intersections.flatMap(i => i.waitingRobotCodes));
    const trafficPath = admin ? "/admin/navigation" : "/dashboard/navigation";
    const historyPath = admin ? "/admin/qr-missions" : "/dashboard/qr-missions";
    const analyticsPath = admin ? "/admin/analytics" : "/dashboard/analytics";
    const station = (m: TrackingMission, pickup: boolean) => {
        const id = pickup ? m.pickupArUcoId : m.deliveryArUcoId;
        const stationId = pickup ? m.pickupStationId : m.deliveryStationId;
        const match = catalog?.stations.find(s => stationId != null ? s.stationId === stationId :
            s.arucoId === id && s.warehouseId === (m.warehouseId ?? catalog.navigationWarehouseId));
        const name = match?.name ?? (m.mapRevision === mapRevision ? displayNames.get(id) : undefined);
        return name ? `${name} · ${qr(id)}` : qr(id);
    };
    const taskFor = (id: number) => !tasksError && !admin ? tasks.find(task => String(task.taskId) === String(id)) : undefined;
    const waitingReason = (m: TrackingMission) => m.held ? "Safety hold" : m.failureReason ||
        (waiting.has(m.robotCode) ? "Waiting for traffic permission" : needsTransfer(m) && !m.stationPresenceFresh ? "Awaiting fresh station presence" : null);
    const onDuty = fleet.filter(r => r.connectionStatus === "ONLINE");
    const filteredFleet = fleet.filter(r => [r.robotCode, r.model].some(v => v?.toLowerCase().includes(search.trim().toLowerCase())));
    const liveReport = reportError ? null : report;
    const metrics = [
        ["Robots online", fleetFresh ? `${onDuty.length} / ${fleet.length}` : null],
        ["Available robots", fleetFresh ? onDuty.filter(r => r.isActive && r.operationalStatus === "AVAILABLE" && !r.hasActiveAssignment && !r.hasActiveMaintenance).length : null],
        ["Executing robots", fleetFresh && fresh ? new Set(active.filter(m => onDuty.some(r => r.robotCode === m.robotCode)).map(m => m.robotCode)).size : null],
        ["Tasks in progress", liveReport?.tasks.liveExecuting], ["Queued tasks", liveReport?.tasks.liveQueue],
        ["Waiting for traffic", traffic ? waiting.size : null], ["Pending handovers", fresh ? transfers.length : null],
        ["Open incidents", fleetFresh ? incidents.length : null],
    ] as const;
    const events = [
        ...[...active, ...(completed ?? [])].flatMap((m: Mission) => [
            ...(m.statusHistory ?? []).map(event => ({ at: event.changedAt, text: label(event.newStatus), ref: `${m.robotCode} · Task #${m.taskId} · Mission #${m.missionId}` })),
            ...(m.verifications ?? []).filter(v => (v as { isVerified?: boolean }).isVerified !== false).map(v => ({ at: v.verifiedAt, text: `${label(v.verificationStage)} confirmed`, ref: `${m.robotCode} · Mission #${m.missionId}` })),
        ]),
        ...(traffic?.intersections ?? []).flatMap(i => (i.history ?? []).map(event => ({
            at: event.recordedAtUtc, text: `${{ GRANT: "Permission granted", ENTER: "Intersection entered", EXIT: "Intersection exited" }[event.event]} · ${qr(i.intersectionArUcoId)}`, ref: event.robotCode,
        }))),
        ...(!admin && !tasksError ? tasks.flatMap(task => task.assignedAt ? [{
            at: task.assignedAt, text: "Task assigned", ref: task.id,
        }] : []) : []),
        ...incidents.map(i => ({ at: i.createdAt, text: label(i.incidentType), ref: i.code })),
    ].filter(event => Number.isFinite(Date.parse(event.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 12);

    return <main className="ops-dashboard">
        <header className="ops-heading">
            <div><h1>{admin ? "Admin Dashboard" : "Fleet Dashboard"}</h1><p>Warehouse operations</p></div>
            <Link to="/simulation" className="sf-button sf-button-primary">Live tracking &amp; handover <span aria-hidden="true">↗</span></Link>
        </header>
        <dl className="ops-kpis" aria-label="Operational summary">{metrics.map(([name, value]) => <div key={name} data-attention={typeof value === "number" && value > 0 && ["Open incidents", "Pending handovers", "Waiting for traffic"].includes(name)}>
            <dt>{name}</dt><dd title={value == null ? "Data unavailable" : undefined}>{value ?? "—"}</dd>
        </div>)}</dl>
        {reportError && <p role="status" className="ops-muted">Task counts unavailable. <Link to={analyticsPath}>View analytics</Link></p>}
        <div className="ops-main">
            <Panel id="ops-map" title="Warehouse live map">
                <div className="ops-map-shell"><LiveFleetMap robots={fleet} selectedRobot={selected} onSelectRobot={setSelected}
                    compact showRobotStatus={false} missionSnapshot={fresh ? missions : []}
                    dashboard={{ catalog, fleetFresh, onTraffic: setTraffic, onLocations: setLocations }} /></div>
                <div className="ops-map-key"><span>Dashed line <b>Planned route</b></span><span>Red line <b>Reserved corridor</b></span><span>Green dot <b>Online</b></span><span>Gray <b>Offline or stale</b></span><span>Dashed ring <b>Checkpoint only</b></span></div>
            </Panel>
            <div className="ops-side">
                <Panel id="ops-missions" title="Active missions" link={historyPath} action="Mission history">
                    {!fresh && <p className="ops-empty" role="status">{error ? "Mission updates unavailable. Any details shown are from the last refresh." : "Waiting for a fresh mission snapshot…"}</p>}
                    {fresh && !active.length && <p className="ops-empty">No active missions.</p>}
                    <ul className="ops-list">{active.map(m => {
                        const next = m.waypoints?.[m.nextWaypointIndex], robot = fleet.find(r => r.robotCode === m.robotCode);
                        const task = taskFor(m.taskId), reason = waitingReason(m);
                        return <li key={m.missionId}>
                            <div className="ops-line"><button className="ops-select" aria-pressed={selected === m.robotCode} onClick={() => setSelected(selected === m.robotCode ? "" : m.robotCode)}>{m.robotCode}</button>
                                <Link to={`/missions/${m.missionId}`}>{task?.id ?? `Task #${m.taskId}`} · Mission #{m.missionId}</Link>
                                <span className="ops-tag" data-tone={reason || needsTransfer(m) ? "warning" : "info"}>{label(m.missionStatus)}</span></div>
                            <p className="ops-station-route">{station(m, true)} <span aria-label="to">→</span> {station(m, false)}</p>
                            <p className="ops-muted">Last {qr(m.lastReachedArUcoId)} · Next {qr(next?.arucoId)} · Battery {fleetFresh ? battery(robot?.batteryPercent) : "—"}{task?.dispatchMode && ` · ${task.dispatchMode}`}</p>
                            {reason && <p className="ops-warning">{reason}</p>}
                            {m.packageRequired && <p className="ops-muted">Package {task?.packageCode || "verification required"}</p>}
                            {m.missionId === (active.find(item => item.robotCode === selected) ?? active[0])?.missionId &&
                                <MissionEnergyPanel key={m.missionId} missionId={m.missionId} />}
                        </li>;
                    })}</ul>
                </Panel>
                <Panel id="ops-traffic" title="Intersection traffic" link={trafficPath} action="Traffic details">
                    {!traffic && <p className="ops-empty" role="status">{trafficSnapshot === null ? "Live traffic snapshot unavailable." : "Waiting for a traffic snapshot."}</p>}
                    {traffic && !traffic.intersections.length && <p className="ops-empty">No intersections on this map.</p>}
                    <ul className="ops-list">{traffic?.intersections.map(i => <li key={i.intersectionArUcoId}>
                        <div className="ops-line"><strong>{qr(i.intersectionArUcoId)}</strong>
                            <span className="ops-tag" data-tone={i.blockedPendingPhysicalClearance ? "danger" : i.waitingRobotCodes.length ? "warning" : "info"}>
                                {i.blockedPendingPhysicalClearance ? "Physical clearance required" : i.activeRobotCode ?
                                    i.activeRobotEntered ? `${i.activeRobotCode} inside` : `${i.activeRobotCode} has permission` : "No entry grant"}
                            </span></div>
                        {i.heldRobotCode && <p>Held robot {i.heldRobotCode}</p>}
                        {i.recovery?.reason && <p>{i.recovery.reason}</p>}
                        {!!i.waitingRobotCodes.length && <p className="ops-warning">Waiting queue · {i.waitingRobotCodes.join(" → ")}</p>}
                        {!!i.approachingRobots?.length && <p className="ops-muted">Approaching · {i.approachingRobots.map(r => `${r.robotCode} (${qr(r.currentArUcoId)} → ${qr(r.nextArUcoId)})`).join(", ")}</p>}
                    </li>)}</ul>
                </Panel>
                <Panel id="ops-handover" title="Pending handover" link="/simulation" action="Open handover">
                    {!fresh && <p className="ops-empty">Handover status unavailable.</p>}
                    {fresh && !transfers.length && <p className="ops-empty">No pickup or delivery awaiting confirmation.</p>}
                    {fresh && <ul className="ops-list">{transfers.map(m => {
                        const pickup = m.missionStatus === "AT_PICKUP", mayVerify = pickup ? m.canVerifyPickup : m.canVerifyDelivery;
                        return <li key={m.missionId}><div className="ops-line"><strong>{m.robotCode}</strong><span>Task #{m.taskId}</span>
                            <span className="ops-tag" data-tone="warning">{pickup ? "Pickup" : "Delivery"}</span></div>
                            <p>{station(m, pickup)}</p><p className="ops-muted">{m.held ? "Safety hold" : !m.stationPresenceFresh ? "Waiting for fresh camera presence" :
                                mayVerify ? "Confirm in handover workspace" : "Awaiting the assigned station operator"}</p>
                            {m.packageRequired && <p className="ops-muted">Package {taskFor(m.taskId)?.packageCode || "verification required"}</p>}
                        </li>;
                    })}</ul>}
                </Panel>
            </div>
        </div>
        <div className="ops-lower">
            <Panel id="ops-fleet" title="Robot directory" link="/dashboard/robots" action="Fleet Status">
                <div className="ops-search"><input type="search" aria-label="Search by robot or model" placeholder="Search by robot or model" value={search} onChange={e => setSearch(e.target.value)}/></div>
                {fleetError && <p role="status" className="ops-empty">Fleet update failed. {robots ? "Showing the last available snapshot." : "Retrying automatically."}</p>}
                {robots == null && !fleetError && <p className="ops-empty">Loading fleet…</p>}
                {robots != null && <div className="ops-table-wrap"><table aria-labelledby="ops-fleet"><thead><tr>{["Robot", "Connection", "Operation", "Battery", "Task / stage", "Last known location", "Traffic"].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
                    <tbody>{filteredFleet.map(r => {
                        const m = active.find(mission => mission.robotCode === r.robotCode), location = locations[r.robotCode];
                        const crossing = traffic?.intersections.find(i => i.activeRobotCode === r.robotCode || i.waitingRobotCodes.includes(r.robotCode) || i.approachingRobots?.some(a => a.robotCode === r.robotCode));
                        return <tr key={r.robotId}><th scope="row"><button className="ops-select" aria-pressed={selected === r.robotCode} onClick={() => setSelected(selected === r.robotCode ? "" : r.robotCode)}>{r.robotCode}</button>
                            <small>{r.model}</small></th><td><span className="ops-tag" data-tone={fleetFresh && r.connectionStatus === "ONLINE" ? "positive" : "neutral"}>{fleetFresh ? label(r.connectionStatus) : "Stale"}</span></td>
                            <td>{!r.isActive && r.isActive !== undefined ? "Inactive" : label(r.operationalStatus)}</td><td>{battery(r.batteryPercent)}</td>
                            <td>{m ? <>{`#${m.taskId}`}<small>{label(m.missionStatus)}{!fresh && " · last update"}</small></> : fresh ? "—" : "Unknown"}</td>
                            <td>{location ? <>{location.checkpoint == null ? "Position reported" : qr(location.checkpoint)}<small>{location.kind === "stale" ? "Stale pose" : location.kind === "live" ? "Pose on map" : "Last checkpoint"}</small></> : qr(m?.lastReachedArUcoId)}</td>
                            <td>{crossing ? `${qr(crossing.intersectionArUcoId)} · ${waiting.has(r.robotCode) ? "Waiting" : crossing.activeRobotCode === r.robotCode ? crossing.activeRobotEntered ? "Inside" : "Granted" : "Approaching"}` : "—"}</td></tr>;
                    })}</tbody></table>
                    {fleet.length === 0 && <p className="ops-empty">No registered robots.</p>}
                    {fleet.length > 0 && filteredFleet.length === 0 && <p className="ops-empty">No robots match your search.</p>}
                </div>}
            </Panel>
            <Panel id="ops-incidents" title="Open robot incidents" link="/dashboard/robots" action="Incident details">
                {!fleetFresh && <p className="ops-empty">Incident counts unavailable.</p>}
                {fleetFresh && !incidents.length && <p className="ops-empty">No unresolved incidents.</p>}
                {!!incidents.length && <details className="ops-expander" open={incidents.some(i => severe(i.severity))}>
                    <summary>{incidents.length} open · {incidents.filter(i => severe(i.severity)).length} high severity</summary>
                    <ul className="ops-list">{incidents.map(i => <li key={i.incidentId}><div className="ops-line"><strong>{i.code} · {label(i.incidentType)}</strong>
                        <span className="ops-tag" data-tone={severe(i.severity) ? "danger" : "warning"}>{label(i.severity)}</span></div>
                        {i.description && <p>{i.description}</p>}<p className="ops-muted">{timestamp(i.createdAt)}</p></li>)}</ul>
                </details>}
            </Panel>
            <Panel id="ops-events" title="Recent operational events" link={historyPath} action="Mission history">
                <p className="ops-empty">{liveReport?.tasks.completedInPeriod ?? "—"} tasks completed today · UTC+07
                    {historyError && " · Mission history unavailable"}</p>
                {events.length ? <ol className="ops-list">{events.map((event, index) => <li key={`${event.at}-${event.ref}-${index}`}><div className="ops-line"><strong>{event.text}</strong>
                    <time dateTime={event.at} className="ops-muted">{timestamp(event.at)}</time></div><p className="ops-muted">{event.ref}</p></li>)}</ol> :
                    <p className="ops-empty">{completed == null && !historyError ? "Loading recent events…" : "No recent events reported."}</p>}
                {!admin && !!logs.length && <details className="ops-expander"><summary>Actions in this session</summary><ul className="ops-list">{logs.map((log, index) =>
                    <li key={`${log.id}-${index}`}>{log.time} · {log.robot} · {log.message}</li>)}</ul></details>}
            </Panel>
        </div>
    </main>;
}
