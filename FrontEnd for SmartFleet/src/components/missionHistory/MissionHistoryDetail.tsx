import type { Catalog } from "../../api/modules/catalog";
import type { Task } from "../../data/mockData";
import MissionVerificationPanel, { type VerificationMission } from "../MissionVerificationPanel";
import MissionEnergyPanel from "../MissionEnergyPanel";

type Waypoint = { arucoId: number; row: number; col: number; stage: string };
type StatusEvent = { newStatus: string; previousStatus?: string | null; source: string; changedBy?: number; reason?: string; changedAt: string };
export interface HistoryMission extends VerificationMission {
    taskId: number;
    robotCode: string;
    mapRevision?: number;
    startArUcoId: number;
    pickupArUcoId: number;
    deliveryArUcoId: number;
    pickupWaypointIndex?: number;
    nextWaypointIndex: number;
    lastReachedArUcoId: number | null;
    waypoints: Waypoint[];
    dispatchScore?: number | null;
    assignmentReason?: string | null;
    dispatchCandidates?: { robotCode: string; eligible: boolean; selected: boolean; score: number | null;
        distanceScore: number | null; batteryScore: number | null; timeScore: number | null; reason: string }[];
    routeVersion?: number;
    statusHistory?: StatusEvent[];
}

const localTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Ho_Chi_Minh" });
const localDay = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Asia/Ho_Chi_Minh" });
export const displayTime = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? localTime.format(new Date(value)) : "—";
export const dayOf = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? localDay.format(new Date(value)) : null;
export const qr = (id: number | null | undefined) => id == null ? "—" : `QR${id}`;
export const human = (value: string | null | undefined) => value ? value.toLowerCase().replace(/_/g, " ").replace(/^./, c => c.toUpperCase()) : "—";
const chronological = (a: string, b: string) => (Date.parse(a) || 0) - (Date.parse(b) || 0);
const ordered = (m: HistoryMission) => [...(m.statusHistory ?? [])].sort((a, b) => chronological(a.changedAt, b.changedAt));

export function missionTimes(m: HistoryMission) {
    const history = ordered(m);
    const started = history.find(h => h.newStatus === "NAVIGATING_TO_PICKUP")?.changedAt;
    const completed = history.find(h => h.newStatus === "COMPLETED")?.changedAt;
    const latest = history[history.length - 1];
    const finished = completed ?? (["FAILED", "ABORTED", "CANCELLED", "CANCELED"].includes(m.missionStatus) &&
        latest?.newStatus === m.missionStatus ? latest.changedAt : undefined);
    const elapsed = started && finished ? (Date.parse(finished) - Date.parse(started)) / 1000 : NaN;
    const minutes = Math.floor(elapsed / 60);
    const duration = Number.isFinite(elapsed) && elapsed >= 0
        ? `${minutes >= 60 ? `${Math.floor(minutes / 60)}h ` : ""}${minutes % 60}m ${Math.floor(elapsed % 60)}s` : "—";
    return { recorded: started ?? history[0]?.changedAt, started, completed, duration, latest };
}

export function missionStation(m: HistoryMission, pickup: boolean, catalog: Catalog | null) {
    const checkpoint = pickup ? m.pickupArUcoId : m.deliveryArUcoId;
    const stationId = pickup ? m.pickupStationId : m.deliveryStationId;
    const station = catalog?.stations.find(s => stationId != null ? s.stationId === stationId :
        s.arucoId === checkpoint && s.warehouseId === m.warehouseId);
    return { checkpoint, name: station?.name, caption: station ? `${station.name} · ${qr(checkpoint)}` : qr(checkpoint) };
}

export function MissionStatus({ status, active }: { status: string; active?: boolean }) {
    const tone = status === "COMPLETED" ? "success" : status === "FAILED" || status === "ABORTED" ? "danger" :
        status === "CANCELLED" || status === "CANCELED" ? "muted" : active ? "active" : "muted";
    return <span className="mh-status" data-tone={tone} title={status}>{human(status)}</span>;
}

export default function MissionHistoryDetail({ mission: m, task, catalog, canVerify, onSaved }: {
    mission: HistoryMission; task?: Task; catalog: Catalog | null; canVerify: boolean; onSaved: () => Promise<void>;
}) {
    const pickup = missionStation(m, true, catalog), delivery = missionStation(m, false, catalog);
    const { started, completed, duration, latest } = missionTimes(m);
    const terminalFailure = ["FAILED", "ABORTED", "CANCELLED", "CANCELED"].includes(m.missionStatus);
    const recordedReason = m.failureReason || (terminalFailure && latest?.newStatus === m.missionStatus ? latest.reason : null);
    const verification = (m.verifications ?? []).filter(v => (v as { isVerified?: boolean }).isVerified !== false);
    const audit = [
        ...verification.map(v => ({ key: `verified-${v.verificationStage}-${v.verifiedAt}`, at: v.verifiedAt, stage: v.verificationStage,
            method: v.verificationType, user: v.verifiedBy, result: "VERIFIED", accepted: true, note: v.note })),
        ...(m.attempts ?? []).filter(attempt => !attempt.accepted).map(a => ({ key: `attempt-${a.id}`, at: a.createdAt, stage: a.stage,
            method: a.type, user: a.userId, result: a.result, accepted: false, note: a.note })),
    ].sort((a, b) => chronological(a.at, b.at));
    const timeline = [
        ...ordered(m).map((h, i) => ({ key: `status-${i}`, at: h.changedAt, title: human(h.newStatus), detail: h.reason, actor: [human(h.source), h.changedBy ? `user #${h.changedBy}` : null].filter(Boolean).join(" · ") })),
        ...verification.map(v => ({ key: `verification-${v.verificationStage}-${v.verifiedAt}`, at: v.verifiedAt, title: `${human(v.verificationStage)} verified`, detail: v.note, actor: `User #${v.verifiedBy}` })),
    ].sort((a, b) => chronological(a.at, b.at));
    const waypoints = m.waypoints ?? [];
    const next = m.nextWaypointIndex;
    const last = next != null && next > 0 && waypoints[next - 1]?.arucoId === m.lastReachedArUcoId ? next - 1 : -1;
    const overview = [
        ["Task", task?.id ?? `#${m.taskId}`], ["Robot", m.robotCode], ["Assignment mode", task?.dispatchMode ?? "—"],
        ["Package code", task?.packageCode ?? (m.packageRequired ? "Required · code unavailable" : "—")],
        ["Pickup", pickup.caption], ["Delivery", delivery.caption], ["Started", displayTime(started)],
        ["Completed", displayTime(completed)], ["Duration", duration], ["Last confirmed", qr(m.lastReachedArUcoId)],
        ["Last status change", displayTime(latest?.changedAt)],
    ];

    return <div className="mh-detail-content">
        <section className="mh-card" aria-label="Mission overview">
            <div className="mh-section-heading"><h3>Mission overview</h3><MissionStatus status={m.missionStatus} active={m.assignmentStatus === "ACTIVE"}/></div>
            {recordedReason && <p className="mh-reason" data-tone={terminalFailure ? "danger" : "muted"}>{recordedReason}</p>}
            <dl className="mh-overview">{overview.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
            {m.assignmentReason && <p>{m.dispatchScore != null && <strong>Dispatch score {m.dispatchScore.toFixed(3)} · </strong>}
                {m.assignmentReason}</p>}
            {!!m.dispatchCandidates?.length && <details>
                <summary>Robot selection details</summary>
                <ul>{m.dispatchCandidates.map(candidate => <li key={candidate.robotCode}>
                    <strong>{candidate.robotCode}</strong> · {candidate.selected ? "Selected" : candidate.eligible ? "Eligible" : "Excluded"}
                    {candidate.score != null && ` · Score ${candidate.score.toFixed(3)}`}
                    {candidate.distanceScore != null && ` · Distance ${candidate.distanceScore.toFixed(3)}`}
                    {candidate.batteryScore != null && ` · Battery ${candidate.batteryScore.toFixed(3)}`}
                    {candidate.timeScore != null && ` · ETA ${candidate.timeScore.toFixed(3)}`}
                    <p>{candidate.reason}</p>
                </li>)}</ul>
            </details>}
            <MissionEnergyPanel key={m.missionId} missionId={m.missionId} history />
        </section>
        <section className="mh-card" aria-label="Recorded route">
            <div className="mh-section-heading"><h3>Recorded route</h3><span className="mh-muted">Map revision {m.mapRevision ?? "—"} · {Math.min(next ?? 0, waypoints.length)}/{waypoints.length} reached</span></div>
            {!!m.routeVersion && <p className="mh-muted">Route replacements {m.routeVersion}</p>}
            {waypoints.length ? <ol className="mh-waypoints">{waypoints.map((w, i) => <li key={i} data-progress={i < next ? "reached" : i === next && m.assignmentStatus === "ACTIVE" ? "next" : "pending"}
                data-leg={m.pickupWaypointIndex == null ? undefined : i <= m.pickupWaypointIndex ? "pickup" : "delivery"}>
                <span className="mh-waypoint-number">{i + 1}</span><strong>{qr(w.arucoId)}</strong>
                <span>{human(w.stage)}</span><span>{i === last ? "Last confirmed" : i < next ? "Reached" : i === next && m.assignmentStatus === "ACTIVE" ? "Next" : "Pending"}</span>
            </li>)}</ol> : <p className="mh-muted">No recorded waypoints.</p>}
        </section>
        <section className="mh-card" aria-label="Execution timeline">
            <div className="mh-section-heading"><h3>Execution timeline</h3><span className="mh-muted">UTC+07</span></div>
            {timeline.length ? <ol className="mh-timeline">{timeline.map(event => <li key={event.key}><div>
                <strong>{event.title}</strong><time dateTime={event.at}>{displayTime(event.at)}</time></div>
                <p>{event.actor}{event.detail && ` · ${event.detail}`}</p></li>)}</ol> : <p className="mh-muted">No timestamped execution events recorded.</p>}
        </section>
        <section className="mh-card" aria-label="Verification and audit">
            <div className="mh-section-heading"><h3>Verification and audit</h3><span className="mh-muted">{audit.filter(a => !a.accepted).length} rejected attempts</span></div>
            <p className="mh-audit-summary">Pickup <strong>{m.pickupVerified ? "Verified" : "Not verified"}</strong> · Delivery <strong>{m.deliveryVerified ? "Verified" : "Not verified"}</strong></p>
            {audit.length > 0 && <ul className="mh-audit">{audit.map(entry => <li key={entry.key}>
                <div><strong>{human(entry.stage)} · {entry.method === "QRCODE" ? "QR code" : human(entry.method)}</strong>
                    <span className="mh-status" data-tone={entry.accepted ? "success" : "danger"}>{human(entry.result)}</span></div>
                <p>User #{entry.user} · {displayTime(entry.at)}</p>{entry.note && <p>{entry.note}</p>}
            </li>)}</ul>}
            {m.assignmentStatus === "ACTIVE" && <MissionVerificationPanel mission={{ ...m, attempts: [], verifications: [] }} canVerify={canVerify} onSaved={onSaved} compact
                pickupPoint={pickup.name ? { name: pickup.name } : undefined} deliveryPoint={delivery.name ? { name: delivery.name } : undefined} />}
        </section>
    </div>;
}
