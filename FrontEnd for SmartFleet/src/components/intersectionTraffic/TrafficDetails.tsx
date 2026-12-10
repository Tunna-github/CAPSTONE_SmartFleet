import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IntersectionPassage, IntersectionTraffic } from "../../api/modules/navigation";
import type { RobotInfo } from "../../api/modules/robots";
import { qr, trafficState } from "./TrafficMap";

const stamp = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Ho_Chi_Minh" });
const labelTime = (value?: string) => value && Number.isFinite(Date.parse(value)) ? stamp.format(new Date(value)) : "—";
const numericId = (id?: number) => id != null && Number.isInteger(id) && id > 0 ? id : null;

function participants(item: IntersectionTraffic) {
    const participants = new Map<string, {
        code: string; id: number | null; from: number | null; time?: string; current: boolean; waiting: boolean; inside: boolean;
    }>();
    const reports = new Map((item.approachingRobots ?? []).map(robot => [robot.robotCode, robot]));
    const waiting = new Set(item.waitingRobotCodes ?? []);
    const codes = new Set([...reports.keys(), ...waiting, ...(item.activeRobotCode ? [item.activeRobotCode] : [])]);
    for (const code of codes) {
        const report = reports.get(code);
        const current = item.activeRobotCode === code;
        const inside = current && item.activeRobotEntered;
        participants.set(code, { code, id: numericId(report?.robotId ?? (current ? item.lastServedRobotId : undefined)),
            from: inside ? item.intersectionArUcoId : report?.currentArUcoId ?? null,
            time: report?.lastReportedAtUtc, current, inside, waiting: waiting.has(code) || report?.phase === "WAITING" });
    }
    return [...participants.values()];
}

export function CrossingDetail({ crossing, ids, selected, onSelect, incomingIds, updatedAt, actions }: {
    crossing?: IntersectionTraffic; ids: number[]; selected: number | null; onSelect: (id: number) => void;
    incomingIds: number[]; updatedAt: Date | null; actions?: ReactNode;
}) {
    const state = trafficState(crossing);
    const incoming = [...new Set([...incomingIds, ...Object.keys(crossing?.approachingBySourceArUco ?? {}).map(Number),
        ...(crossing?.approachingRobots ?? []).map(robot => robot.currentArUcoId)])].sort((a, b) => a - b);
    return <section className="it-panel" aria-labelledby="it-crossing">
        <header><h2 id="it-crossing">{selected == null ? "Selected intersection" : `Crossing ${qr(selected)}`}</h2>
            <span className="it-badge" data-state={state.toLowerCase()}>{state}</span></header>
        {ids.length > 1 && <div className="it-selection"><label>Intersection<select className="sf-input" value={selected ?? ""} onChange={e => onSelect(Number(e.target.value))}>
            {ids.map(id => <option key={id} value={id}>{qr(id)}</option>)}</select></label></div>}
        <div className="it-body">
            {crossing ? <>
                {crossing.blockedPendingPhysicalClearance ? <p className="it-warning" role="status"><strong>Physical clearance required.</strong> Scheduling is blocked{crossing.heldRobotCode ? ` · Held robot ${crossing.heldRobotCode}` : ""}.</p> :
                    <p className="it-holder"><span>{crossing.activeRobotCode
                        ? crossing.activeRobotEntered ? `${crossing.activeRobotCode} is inside` : `${crossing.activeRobotCode} may enter`
                        : "No robot has permission to enter"}</span>{crossing.activeRobotEntered ? <small>Entry reported</small> : crossing.activeRobotCode ? <small>Permission granted · entry not reported</small> : null}</p>}
                <dl className="it-crossing-metrics">
                    <div><dt>Approaching</dt><dd>{crossing.approachingCount ?? "—"}</dd></div>
                    <div><dt>Waiting</dt><dd>{crossing.waitingCount ?? "—"}</dd></div>
                    <div><dt>Inside</dt><dd>{crossing.insideCount ?? "—"}</dd></div>
                </dl>
                {!!incoming.length && <div className="it-incoming"><h3>Incoming checkpoints</h3><ul>{incoming.map(id => {
                    const robots = (crossing.approachingRobots ?? []).filter(robot => robot.currentArUcoId === id);
                    return <li key={id}><strong>{qr(id)}</strong><span>{crossing.approachingBySourceArUco?.[id] ?? robots.length}</span>
                        {!!robots.length && <small>{robots.map(robot => robot.robotCode).join(", ")}</small>}</li>;
                })}</ul></div>}
            </> : <p className="it-muted">{selected == null ? "No crossing selected." : "Current traffic information unavailable."}</p>}
            {updatedAt && <p className="it-muted">Last successful update · {labelTime(updatedAt.toISOString())}</p>}
            {actions && <div className="it-crossing-actions">{actions}</div>}
        </div>
    </section>;
}

export function Rotation({ crossing, fleet }: { crossing?: IntersectionTraffic; fleet: RobotInfo[] }) {
    const live = crossing ? participants(crossing) : [];
    const robots = new Map(live.map(robot => [robot.code, { ...robot, live: true }]));
    if (crossing) for (const robot of fleet) {
        if (!robot.isActive) continue;
        const report = robots.get(robot.robotCode);
        robots.set(robot.robotCode, { code: robot.robotCode, from: null, current: false, waiting: false, inside: false,
            live: false, ...report, id: report?.id ?? numericId(robot.robotId) });
    }
    const last = numericId(crossing?.lastServedRobotId);
    const position = (id: number | null) => id == null ? 2 : last != null && id <= last ? 1 : 0;
    const ordered = [...robots.values()].sort((a, b) => Number(b.current) - Number(a.current) ||
        position(a.id) - position(b.id) || (a.id ?? Infinity) - (b.id ?? Infinity) || a.code.localeCompare(b.code));
    const order = ordered.map(robot => robot.code).join("|");
    const cycle = useRef<HTMLOListElement>(null);
    const positions = useRef(new Map<string, { x: number; y: number }>());
    const locked = crossing?.blockedPendingPhysicalClearance;
    const latestGrant = crossing?.history?.reduce<IntersectionPassage | undefined>((latest, event) =>
        event.event === "GRANT" && (!latest || event.recordedAtUtc > latest.recordedAtUtc) ? event : latest, undefined);
    useLayoutEffect(() => {
        const list = cycle.current;
        const current = new Map<string, { x: number; y: number }>();
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (list) for (const card of list.querySelectorAll<HTMLElement>("[data-cycle-robot]")) {
            const code = card.dataset.cycleRobot!;
            const next = { x: card.offsetLeft, y: card.offsetTop };
            const previous = positions.current.get(code);
            current.set(code, next);
            if (!locked && !reduced && previous && (previous.x !== next.x || previous.y !== next.y)) {
                card.getAnimations().forEach(animation => animation.cancel());
                card.animate([
                    { transform: `translate(${previous.x - next.x}px, ${previous.y - next.y}px)` },
                    { transform: "translate(0, 0)" },
                ], { duration: 320, easing: "ease-out" });
            }
        }
        positions.current = current;
    }, [order, locked]);
    return <section className="it-panel" aria-labelledby="it-rotation">
        <header><h2 id="it-rotation">Round-Robin Passage Order</h2><span className="it-muted">Last served ID {last ?? "—"}</span></header>
        <div className="it-body">
            {!crossing ? <p className="it-muted">Live rotation unavailable.</p> : crossing.blockedPendingPhysicalClearance ?
                <p className="it-warning">Safety lock active. The rotation is paused.</p> : null}
            {crossing && !live.length && <p>No robots currently approaching this intersection.</p>}
            {latestGrant && !locked && <span key={latestGrant.grantId} className="it-grant" data-grant-robot={latestGrant.robotCode}>
                Last grant · {latestGrant.robotCode}
            </span>}
            {!!ordered.length && <><ol ref={cycle} className="it-cycle" aria-label="Illustrative robot ID cycle">{ordered.map(robot =>
                <li key={robot.code} data-cycle-robot={robot.code} data-holder={robot.current && !locked} data-waiting={robot.waiting}>
                    <strong>{robot.code}</strong><span>{robot.id != null ? `ID ${robot.id}` : "ID unavailable"}</span>
                    <small>{!robot.live ? robot.id === last ? "Last granted" : "Not approaching" :
                        crossing?.blockedPendingPhysicalClearance ? robot.waiting ? "Waiting" : "Safety hold" :
                        robot.inside ? "Inside" : robot.current ? "Current holder" : robot.waiting ? "Waiting" : "Approaching"}</small>
                </li>)}</ol>
                {ordered.filter(r => r.id != null).length > 1 && <p className="it-wrap"><span aria-hidden="true">↶</span> Wrap to smaller IDs</p>}
            </>}
            <p className="it-muted">The cycle includes active registered robots and starts after the last granted ID. Only eligible waiting robots can receive a grant. An accepted exit releases the crossing.</p>
        </div>
    </section>;
}

export function WaitingQueue({ crossing }: { crossing?: IntersectionTraffic }) {
    const rows = crossing ? participants(crossing) : [];
    return <section className="it-panel" aria-labelledby="it-queue">
        <header><h2 id="it-queue">Live Waiting Queue</h2>{crossing && <span className="it-muted">{qr(crossing.intersectionArUcoId)}</span>}</header>
        {rows.length ? <div className="it-table-scroll"><table><thead><tr>{["Robot / ID", "Reported QR", "Target", "Phase", "Permission", "Last approach · UTC+07"].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{rows.map(robot => <tr key={robot.code}><th scope="row">{robot.code}<small>{robot.id == null ? "ID unavailable" : `ID ${robot.id}`}</small></th>
                <td>{robot.from == null ? "—" : qr(robot.from)}</td><td>{qr(crossing!.intersectionArUcoId)}</td>
                <td>{robot.inside ? "Inside" : robot.current ? "Reserved" : robot.waiting ? "Waiting" : "Approaching"}</td>
                <td>{crossing!.blockedPendingPhysicalClearance ? "Safety lock" : robot.current ? "Granted" : "Not granted"}</td><td>{labelTime(robot.time)}</td>
            </tr>)}</tbody></table></div> : <p className="it-empty">{crossing ? "No robots in this crossing’s traffic queue." : "Current queue unavailable."}</p>}
    </section>;
}

export function PassageHistory({ traffic, stale }: { traffic: IntersectionTraffic[]; stale: boolean }) {
    const [crossing, setCrossing] = useState("");
    const [robot, setRobot] = useState("");
    const [eventType, setEventType] = useState("");
    const events = useMemo(() => traffic.flatMap(item => (item.history ?? []).map(event => ({ ...event, id: item.intersectionArUcoId })))
        .sort((a, b) => Date.parse(b.recordedAtUtc) - Date.parse(a.recordedAtUtc)), [traffic]);
    const filtered = events.filter(event => (!crossing || String(event.id) === crossing) &&
        (!robot || event.robotCode === robot) && (!eventType || event.event === eventType));
    const robotOptions = [...new Set([...events.map(event => event.robotCode), ...(robot ? [robot] : [])])].sort();
    const crossingOptions = [...new Set([...traffic.map(item => item.intersectionArUcoId), ...(crossing ? [Number(crossing)] : [])])].sort((a, b) => a - b);
    return <section className="it-panel" aria-labelledby="it-history">
        <header><h2 id="it-history">Passage History</h2><span className="it-muted">{stale ? "Last snapshot · " : ""}{filtered.length} events</span></header>
        <div className="it-history-filter">
            <label>History intersection<select className="sf-input" value={crossing} onChange={e => setCrossing(e.target.value)}>
                <option value="">All intersections</option>{crossingOptions.map(id => <option key={id} value={id}>{qr(id)}</option>)}
            </select></label>
            <label>History robot<select className="sf-input" value={robot} onChange={e => setRobot(e.target.value)}>
                <option value="">All robots</option>{robotOptions.map(code => <option key={code}>{code}</option>)}
            </select></label>
            <label>History event<select className="sf-input" value={eventType} onChange={e => setEventType(e.target.value)}>
                <option value="">All events</option>{["GRANT", "ENTER", "EXIT"].map(name => <option key={name}>{name}</option>)}
            </select></label>
        </div>
        {filtered.length ? <div className="it-table-scroll it-history-scroll"><table aria-label={crossing ? `Passage history for ${qr(Number(crossing))}` : "Recorded intersection passages"}>
            <thead><tr>{["Time · UTC+07", "Intersection", "Event / robot", "Reported checkpoint"].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
            <tbody>{filtered.map(event => <tr key={`${event.id}-${event.grantId}-${event.event}`}>
                <td><time dateTime={event.recordedAtUtc}>{labelTime(event.recordedAtUtc)}</time></td><td>{qr(event.id)}</td>
                <td><strong>{event.event} · {event.robotCode}</strong></td><td>{event.checkpointArUcoId == null ? "—" :
                    `${event.event === "GRANT" ? "From" : event.event === "EXIT" ? "Exited toward" : "At"} ${qr(event.checkpointArUcoId)}`}</td>
            </tr>)}</tbody></table></div> : <p className="it-empty">{events.length ? "No passages match these filters." : "No passages recorded yet."}</p>}
        <p className="it-history-note">The server retains up to 30 events per crossing. EXIT means the server accepted an exit report.</p>
    </section>;
}
