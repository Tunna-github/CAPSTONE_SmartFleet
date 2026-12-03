import { useEffect, useRef, useState } from "react";
import type { RobotInfo } from "../api/modules/robots";
import type { FleetConnectionStatus, RobotLidarUpdated } from "../hooks/useFleetRealtime";
import { IC, Icon } from "./Icons";
import EnergyPlanningPanel from "./EnergyPlanningPanel";
import "./AdminFleetStatus.css";

export type EditableStatus = "ERROR" | "MAINTENANCE" | "AVAILABLE";
const statusActions: Record<EditableStatus, string> = {
    ERROR: "Report fault",
    MAINTENANCE: "Start repair",
    AVAILABLE: "Return to service",
};
export function statusChangeBlock(robot: RobotInfo) {
    if (!robot.isActive) return "This robot is inactive.";
    if (robot.hasActiveAssignment || robot.operationalStatus === "BUSY") return "This robot has work in progress.";
    if (robot.operationalStatus === "CHARGING") return "This robot is charging.";
    return "";
}

function label(value: string) {
    return value.toLowerCase().replace(/_/g, " ").replace(/^./, start => start.toUpperCase());
}

const batteryFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
const batteryLabel = (value: number | null) => value == null ? "Unknown" : `${batteryFormat.format(value)}%`;
const lidarLabels: Record<RobotLidarUpdated["status"], string> = {
    CLEAR: "Clear",
    DETECTED: "Obstacle detected",
    CRITICAL: "Critical obstacle",
    NO_SCAN_DATA: "No recent reading",
};

function LidarReading({ reading }: { reading: RobotLidarUpdated | undefined }) {
    const status = reading?.status ?? "NO_SCAN_DATA";
    return <span className="admin-fleet-lidar" data-status={status}>
        <span>{lidarLabels[status]}</span>
        {status !== "NO_SCAN_DATA" && reading?.distanceCm != null && <span>{reading.distanceCm.toFixed(1)} cm</span>}
    </span>;
}
const incidentTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh", dateStyle: "medium", timeStyle: "short",
});
const pageSize = 8;

type Props = {
    robots: RobotInfo[];
    hasSnapshot: boolean;
    loading: boolean;
    loadError: string;
    realtimeStatus: FleetConnectionStatus;
    getLidarReading: (robotId: number) => RobotLidarUpdated | undefined;
    pendingAction: string | null;
    error: string;
    message: string;
    onRefresh: () => void;
    onClearFeedback: () => void;
    onStatus: (robot: RobotInfo, target: EditableStatus, reason: string) => Promise<boolean>;
    onResolve: (robot: RobotInfo, incidentId: number, note: string) => Promise<boolean>;
};

function RobotDetails({ robot, lidar, pendingAction, error, message, onStatus, onResolve }: {
    robot: RobotInfo;
    lidar: RobotLidarUpdated | undefined;
} & Pick<Props, "pendingAction" | "error" | "message" | "onStatus" | "onResolve">) {
    const [target, setTarget] = useState<EditableStatus | "">("");
    const [reason, setReason] = useState("");
    const [noteByIncident, setNoteByIncident] = useState<Record<number, string>>({});
    const blocked = statusChangeBlock(robot);
    return <>
        <dl className="admin-fleet-detail-facts">
            <div><dt>Battery</dt><dd>{batteryLabel(robot.batteryPercent)}</dd></div>
            <div><dt>Active assignment</dt><dd>{robot.hasActiveAssignment ? "Yes" : "No"}</dd></div>
            <div><dt>Active maintenance</dt><dd>{robot.hasActiveMaintenance ? "Yes" : "No"}</dd></div>
            <div><dt>Front LiDAR</dt><dd><LidarReading reading={lidar} /></dd></div>
        </dl>
        {message && <p className="sf-notice" role="status">{message}</p>}
        {error && <p className="sf-notice sf-notice-danger" role="alert">{error}</p>}
        <section className="admin-fleet-detail-section">
            <h3>Open incidents <span className="sf-badge">{robot.openIncidents.length}</span></h3>
            {robot.openIncidents.length === 0 && <p className="sf-muted text-sm">No open incidents.</p>}
            {robot.openIncidents.map(incident => {
                const saving = pendingAction === `incident-${incident.incidentId}`;
                const note = noteByIncident[incident.incidentId] ?? "";
                const date = new Date(incident.createdAt);
                return <article className="admin-fleet-incident" key={incident.incidentId}>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 items-center justify-between">
                        <h4 className="font-semibold">{label(incident.incidentType)} · #{incident.incidentId}</h4>
                        <span className="sf-badge sf-badge-amber">{label(incident.severity)}</span>
                    </div>
                    {!Number.isNaN(date.getTime()) && <p className="sf-muted text-xs mt-1">{incidentTime.format(date)} (UTC+07)</p>}
                    {incident.description && <p className="mt-2 text-sm">{incident.description}</p>}
                    <form className="mt-3 grid gap-2 justify-items-start" aria-label={`Resolve incident #${incident.incidentId}`} onSubmit={async event => {
                        event.preventDefault();
                        if (await onResolve(robot, incident.incidentId, note)) {
                            setNoteByIncident(previous => ({ ...previous, [incident.incidentId]: "" }));
                        }
                    }}>
                        <label className="sf-label w-full">Resolution note
                            <textarea className="sf-input mt-1" rows={2} maxLength={1000} value={note}
                                disabled={pendingAction !== null} required
                                onChange={event => setNoteByIncident({ ...noteByIncident, [incident.incidentId]: event.target.value })} />
                        </label>
                        <button className="sf-button" disabled={pendingAction !== null || note.trim().length < 5}>{saving ? "Resolving…" : "Resolve incident"}</button>
                    </form>
                </article>;
            })}
        </section>
        <section className="admin-fleet-detail-section">
            <h3>Change operating status</h3>
            {blocked ? <p className="sf-notice">{blocked} Status changes are unavailable.</p> :
                <form className="grid gap-3 justify-items-start" aria-label="Change operating status" onSubmit={async event => {
                    event.preventDefault();
                    if (target && await onStatus(robot, target, reason)) {
                        setReason("");
                        setTarget("");
                    }
                }}>
                    <label className="sf-label w-full">Action
                        <select className="sf-input mt-1" value={target} disabled={pendingAction !== null} required
                            onChange={event => setTarget(event.target.value as EditableStatus | "")}>
                            <option value="" disabled>Select an action</option>
                            {(Object.keys(statusActions) as EditableStatus[]).map(value =>
                                <option key={value} value={value} disabled={robot.operationalStatus === value}>{statusActions[value]}</option>)}
                        </select>
                    </label>
                    <label className="sf-label w-full">Reason
                        <textarea className="sf-input mt-1" rows={2} maxLength={500} value={reason}
                            required disabled={pendingAction !== null} onChange={event => setReason(event.target.value)} />
                    </label>
                    <button className="sf-button sf-button-primary" disabled={!target || target === robot.operationalStatus || reason.trim().length < 5 || pendingAction !== null}>
                        {pendingAction === `status-${robot.robotId}` ? "Saving…" : target ? statusActions[target] : "Apply status change"}
                    </button>
                </form>}
        </section>
    </>;
}

export default function AdminFleetStatus({ robots, hasSnapshot, loading, loadError, realtimeStatus, getLidarReading,
    pendingAction, error, message, onRefresh, onClearFeedback, onStatus, onResolve }: Props) {
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState("all");
    const [page, setPage] = useState(1);
    const [selectedId, setSelectedId] = useState<number | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const selected = robots.find(robot => robot.robotId === selectedId);
    const connected = realtimeStatus === "CONNECTED";
    const query = search.trim().toLowerCase();
    const rows = robots.filter(robot => {
        if (![robot.robotCode, robot.model].some(field => field?.toLowerCase().includes(query))) return false;
        if (filter === "incidents") return robot.openIncidents.length > 0;
        if (filter === "maintenance") return robot.hasActiveMaintenance || robot.operationalStatus === "MAINTENANCE";
        if (filter === "inactive") return !robot.isActive;
        if (filter === "fault") return robot.operationalStatus === "ERROR";
        return filter === "all" || robot.connectionStatus === filter;
    });
    const lastPage = Math.max(1, Math.ceil(rows.length / pageSize));
    const current = Math.min(page, lastPage);
    const start = (current - 1) * pageSize;
    const visible = rows.slice(start, start + pageSize);
    const metrics = [
        { name: "Registered robots", value: robots.length, icon: IC.robots },
        { name: "Robots online", value: robots.filter(r => r.connectionStatus === "ONLINE").length, icon: IC.wifi },
        { name: "In maintenance", value: robots.filter(r => r.hasActiveMaintenance || r.operationalStatus === "MAINTENANCE").length, icon: IC.settings },
        { name: "Open incidents", value: robots.reduce((total, r) => total + r.openIncidents.length, 0), icon: IC.alert },
    ];
    useEffect(() => {
        if (selectedId !== null && !dialog.current?.open) dialog.current?.showModal();
    }, [selectedId]);

    return <main className="admin-fleet">
        <header className="admin-fleet-header">
            <div>
                <h1>Fleet Status</h1>
                <p className="sf-muted text-sm mt-1">Monitor robot availability and manage maintenance incidents.</p>
            </div>
            <div className="admin-fleet-header-actions">
                <span className="admin-fleet-sync" role="status"><i aria-hidden="true" className={connected ? "status-dot online" : "status-dot"} />
                    {connected ? "Live updates" : realtimeStatus === "DISCONNECTED" ? "Live connection unavailable" : "Connecting to live updates"}
                </span>
                <button className="sf-button" type="button" onClick={onRefresh} disabled={loading || pendingAction !== null}>
                    <span aria-hidden="true"><Icon d={IC.refresh} size={14} /></span>{loading ? "Refreshing…" : "Refresh fleet"}
                </button>
            </div>
        </header>
        {loadError && <p className="sf-notice sf-notice-danger" role="alert">{loadError}{hasSnapshot && " Showing the last fleet snapshot."}</p>}
        {!selected && message && <p className="sf-notice" role="status">{message}</p>}
        {!selected && error && <p className="sf-notice sf-notice-danger" role="alert">{error}</p>}
        <dl aria-label="Fleet overview" className="admin-fleet-metrics">
            {metrics.map(item => <div className="sf-card" key={item.name}>
                <div><dt>{item.name}</dt><dd>{hasSnapshot ? item.value : "—"}</dd></div>
                <span aria-hidden="true" className="admin-fleet-metric-icon"><Icon d={item.icon} size={19} /></span>
            </div>)}
        </dl>
        <section className="sf-card admin-fleet-roster" aria-labelledby="fleet-roster-heading">
            <div className="admin-fleet-roster-header">
                <h2 id="fleet-roster-heading">Robots</h2>
                <div className="admin-fleet-filters">
                    <input type="search" className="sf-input" placeholder="Search by robot or model" aria-label="Search robots" value={search}
                        onChange={event => { setSearch(event.target.value); setPage(1); }} />
                    <select className="sf-input" value={filter} aria-label="Filter fleet" onChange={event => { setFilter(event.target.value); setPage(1); }}>
                        <option value="all">All robots</option><option value="ONLINE">Online</option><option value="OFFLINE">Offline</option>
                        <option value="incidents">Open incidents</option><option value="fault">Faulted</option>
                        <option value="maintenance">In maintenance</option><option value="inactive">Inactive</option>
                    </select>
                </div>
            </div>
            {visible.length > 0 ? <>
                <div className="admin-fleet-table" role="region" aria-label="Robot status table" tabIndex={0}>
                    <table>
                        <thead><tr>{["Robot", "Connection", "Operating status", "Battery", "Front LiDAR", "Incidents"].map(column =>
                            <th scope="col" key={column}>{column}</th>)}</tr></thead>
                        <tbody>{visible.map(robot => <tr key={robot.robotId}>
                            <th scope="row">
                                <button type="button" className="admin-fleet-robot" aria-label={`View ${robot.robotCode} details`}
                                    onClick={() => { onClearFeedback(); setSelectedId(robot.robotId); }}>
                                    <strong>{robot.robotCode}</strong><span>{robot.model || "Unknown model"}</span>
                                </button>
                                <span className="admin-fleet-mobile-state">{label(robot.connectionStatus)} · {robot.isActive ? label(robot.operationalStatus) : "Inactive"}</span>
                            </th>
                            <td><i aria-hidden="true" className={robot.connectionStatus === "ONLINE" ? "status-dot online" : "status-dot"} />{label(robot.connectionStatus)}</td>
                            <td><span className="admin-fleet-status" data-state={robot.isActive ? robot.operationalStatus : "INACTIVE"}>
                                {robot.isActive ? label(robot.operationalStatus) : "Inactive"}</span></td>
                            <td className="tabular-nums">{batteryLabel(robot.batteryPercent)}</td>
                            <td className="admin-fleet-lidar-cell"><LidarReading reading={getLidarReading(robot.robotId)} /></td>
                            <td><span className={robot.openIncidents.length ? "sf-badge sf-badge-amber" : "sf-muted"}>{robot.openIncidents.length}</span></td>
                        </tr>)}</tbody>
                    </table>
                </div>
                <div className="admin-fleet-pagination">
                    <span>{rows.length === 1 ? "1 robot" : `${start + 1}–${start + visible.length} of ${rows.length} robots`}</span>
                    {lastPage > 1 && <nav aria-label="Fleet pages" className="flex gap-2">
                        <button type="button" className="sf-button" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
                        <button type="button" className="sf-button" disabled={current === lastPage} onClick={() => setPage(current + 1)}>Next</button>
                    </nav>}
                </div>
            </> : <p className="admin-fleet-empty sf-muted">
                {!hasSnapshot ? (loading ? "Loading fleet…" : "Fleet data is unavailable.") : robots.length ? "No robots match these filters." : "No registered robots."}
            </p>}
        </section>
        <EnergyPlanningPanel collapsible />
        <dialog ref={dialog} aria-labelledby="fleet-robot-heading" className="admin-fleet-dialog sf-card"
            onClose={() => setSelectedId(null)}
            onCancel={event => { if (pendingAction !== null) event.preventDefault(); }}>
            <div className="admin-fleet-dialog-header">
                <div>
                    <h2 id="fleet-robot-heading">{selected?.robotCode ?? "Robot details"}</h2>
                    {selected && <p className="sf-muted text-sm mt-1">{selected.model} · {label(selected.connectionStatus)} · {selected.isActive ? label(selected.operationalStatus) : "Inactive"}</p>}
                </div>
                <button type="button" className="sf-button" disabled={pendingAction !== null} onClick={() => dialog.current?.close()}>Close</button>
            </div>
            <div className="admin-fleet-dialog-body">
                {loadError && <p className="sf-notice sf-notice-danger" role="status">{loadError}</p>}
                {selected ? <RobotDetails key={selected.robotId} robot={selected} lidar={getLidarReading(selected.robotId)}
                    pendingAction={pendingAction} error={error} message={message} onStatus={onStatus} onResolve={onResolve} /> :
                    <p className="sf-muted">This robot is no longer in the fleet snapshot.</p>}
            </div>
        </dialog>
    </main>;
}
