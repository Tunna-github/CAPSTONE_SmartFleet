import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { apiClient } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { useData } from "../context/DataContext";
import { useCatalog } from "../api/modules/catalog";
import { useFleetRealtime } from "../hooks/useFleetRealtime";
import MissionHistoryDetail, {
    dayOf, displayTime, human, missionStation, missionTimes, MissionStatus, type HistoryMission,
} from "../components/missionHistory/MissionHistoryDetail";
import "../components/missionHistory/missionHistory.css";

const pageSize = 10;
const noAction = () => {};
const cancelled = (status: string) => status === "CANCELLED" || status === "CANCELED";
const activeMission = (mission: HistoryMission) => mission.assignmentStatus === "ACTIVE" &&
    !["COMPLETED", "FAILED", "ABORTED", "CANCELLED", "CANCELED"].includes(mission.missionStatus);
type Localization = { headingDeg: number | null; mapRevision: number; source: string };

function LiveCheckpointSnapshot() {
    const [open, setOpen] = useState(false);
    const [snapshot, setSnapshot] = useState<{ positions: Record<string, number>; localizations: Record<string, Localization> } | null>(null);
    const [error, setError] = useState(false);
    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        let timer: number;
        async function refresh() {
            const signal = controller.signal;
            try {
                const [positions, localizations] = await Promise.all([
                    apiClient.get<Record<string, number>>("/api/v1/demo-routing/robots/positions", { signal }),
                    apiClient.get<Record<string, Localization>>("/api/v1/demo-routing/robots/localizations", { signal }).catch(() => ({ data: {} })),
                ]);
                if (!signal.aborted) { setSnapshot({ positions: positions.data, localizations: localizations.data }); setError(false); }
            } catch {
                if (!signal.aborted) setError(true);
            } finally {
                if (!signal.aborted) timer = window.setTimeout(refresh, 10000);
            }
        }
        void refresh();
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [open]);
    return <details className="mh-live" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>Live checkpoint snapshot</summary>
        {error && <p role="status">Live positions unavailable.</p>}
        {!error && snapshot === null && <p>Loading live positions…</p>}
        {!error && snapshot && (Object.keys(snapshot.positions).length ? <ul>{Object.entries(snapshot.positions).map(([name, id]) => {
            const pose = snapshot.localizations[name];
            return <li key={name}><strong>{name} · QR{id}</strong>
                {pose && <span>{pose.headingDeg == null ? "Camera checkpoint · heading not measured" : `Heading ${pose.headingDeg.toFixed(1)}°`}
                    {` · ${pose.source} · map ${pose.mapRevision}`}</span>}</li>;
        })}</ul> : <p>No camera-confirmed checkpoint reported on the selected map.</p>)}
    </details>;
}

export default function QrMissionMonitorPage() {
    const { user, role } = useAuth();
    const canVerify = user?.roles.includes("Warehouse Operator") ?? false;
    const { missionId } = useParams();
    const { catalog } = useCatalog();
    const { tasks, tasksError } = useData();
    const [missions, setMissions] = useState<HistoryMission[] | null>(null);
    const [error, setError] = useState("");
    const [lastUpdated, setLastUpdated] = useState("");
    const [search, setSearch] = useState("");
    const [status, setStatus] = useState("");
    const [from, setFrom] = useState("");
    const [to, setTo] = useState("");
    const [page, setPage] = useState(1);
    const [inspected, setInspected] = useState<number | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const request = useRef<AbortController | null>(null);
    const reload = useCallback(async () => {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        try {
            const signal = controller.signal;
            const response = missionId
                ? await apiClient.get<HistoryMission>(`/api/v1/missions/${encodeURIComponent(missionId)}`, { signal }).then(r => [r.data])
                : (await apiClient.get<HistoryMission[]>("/api/v1/missions", { signal })).data;
            if (!Array.isArray(response)) throw new Error("Invalid mission snapshot.");
            if (!signal.aborted) {
                setMissions(response);
                setLastUpdated(new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Ho_Chi_Minh" }));
                setError("");
            }
        } catch (ex) {
            if (!controller.signal.aborted) setError((ex as { message?: string }).message ?? "Cannot load persisted missions");
        } finally {
            if (request.current === controller) request.current = null;
        }
    }, [missionId]);
    const realtime = useFleetRealtime(noAction, noAction, reload, undefined, reload, reload);
    useEffect(() => {
        if (!request.current) void reload();
        const timer = window.setInterval(() => { if (!request.current) void reload(); }, realtime === "CONNECTED" ? 10000 : 2000);
        return () => window.clearInterval(timer);
    }, [reload, realtime]);
    useEffect(() => {
        setMissions(null);
        setError("");
        return () => { request.current?.abort(); request.current = null; };
    }, [missionId]);
    useEffect(() => {
        if (inspected !== null && dialog.current && !dialog.current.open) dialog.current.showModal();
    }, [inspected]);

    const historyPath = role === "admin" ? "/admin/qr-missions" : role === "operator" ? "/dashboard/qr-missions" : null;
    const taskById = new Map((canVerify && !tasksError ? tasks : []).map(t => [String(t.taskId), t]));
    const records = missions ?? [];
    const rows = records.map(m => ({ m, times: missionTimes(m), task: taskById.get(String(m.taskId)) }))
        .sort((a, b) => (Date.parse(b.times.recorded ?? "") || 0) - (Date.parse(a.times.recorded ?? "") || 0) || b.m.missionId - a.m.missionId);
    const query = search.trim().toLowerCase();
    const exactMission = /^m(\d+)$/.exec(query)?.[1];
    const filtered = rows.filter(({ m, times, task }) => {
        const date = dayOf(times.recorded);
        return (!query || [`M${m.missionId}`, String(m.taskId), m.robotCode, task?.id, task?.packageCode].some(value => value?.toLowerCase().includes(query))) &&
            (!status || (status === "ACTIVE" ? activeMission(m) : m.missionStatus === status)) &&
            (!from || date && date >= from) && (!to || date && date <= to);
    });
    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
    const current = Math.min(page, pageCount);
    const start = (current - 1) * pageSize;
    const selected = inspected == null ? undefined : rows.find(row => row.m.missionId === inspected);
    const detail = (row: typeof rows[number]) => <MissionHistoryDetail key={row.m.missionId}
        mission={{ ...row.m, stationPresenceFresh: !error && row.m.stationPresenceFresh }}
        task={row.task} catalog={catalog} canVerify={canVerify} onSaved={reload} />;
    const title = (m: HistoryMission) => `Mission M${m.missionId} · Task #${m.taskId} · ${m.robotCode}`;
    const metrics = [
        ["Loaded missions", records.length], ["Completed", records.filter(m => m.missionStatus === "COMPLETED").length],
        ["Failed", records.filter(m => m.missionStatus === "FAILED").length], ["Cancelled", records.filter(m => cancelled(m.missionStatus)).length],
        ["Active", records.filter(activeMission).length],
    ] as const;

    return <main className="mh-page">
        <header className="mh-header">
            <div><h1>{missionId ? rows[0] ? title(rows[0].m) : `Mission M${missionId}` : "Mission History"}</h1>
                <p>{lastUpdated ? `Updated ${lastUpdated} · UTC+07` : "Loading persisted mission records…"} · {realtime === "CONNECTED" ? "Live updates" : "Snapshot refresh"}</p></div>
            <div className="mh-header-actions">{missionId && historyPath && <Link className="sf-button" to={historyPath}>Mission history</Link>}
                <Link className="sf-button" to="/simulation">Live tracking &amp; handover</Link></div>
        </header>
        {error && <p role="alert" className="sf-notice sf-notice-danger">{error}{missions && " · Showing last available records."}</p>}
        {missionId ? rows[0] && detail(rows[0]) : <>
            <dl className="mh-summary" aria-label="Loaded mission summary">{metrics.map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{missions ? count : "—"}</dd></div>)}</dl>
            <section className="mh-card mh-index" aria-label="Mission records">
                <div className="mh-filters">
                    <label>Search missions<input type="search" className="sf-input" placeholder="Mission, task, robot or package" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }}/></label>
                    <label>Status<select className="sf-input" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
                        <option value="">All statuses</option><option value="ACTIVE">Active missions</option>
                        {[...new Set(records.map(m => m.missionStatus))].sort().map(s => <option key={s} value={s}>{human(s)}</option>)}
                    </select></label>
                    <label>From<input type="date" className="sf-input" value={from} max={to || undefined} onChange={e => { setFrom(e.target.value); setPage(1); }}/></label>
                    <label>To<input type="date" className="sf-input" value={to} min={from || undefined} onChange={e => { setTo(e.target.value); setPage(1); }}/></label>
                    {(query || status || from || to) && <button className="sf-button" onClick={() => { setSearch(""); setStatus(""); setFrom(""); setTo(""); setPage(1); }}>Clear filters</button>}
                </div>
                <div className="mh-table-scroll"><table>
                    <thead><tr>{["Mission", "Task / robot", "Pickup → delivery", "Status", "Started / recorded", "Completed", "Duration", "Details"].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
                    <tbody>{filtered.slice(start, start + pageSize).map(row => {
                        const { m, times, task } = row;
                        return <tr key={m.missionId}><th scope="row">M{m.missionId}</th>
                            <td>{task?.id ?? `#${m.taskId}`} · <strong>{m.robotCode}</strong>
                                {(task?.dispatchMode || task?.packageCode) && <small>{[task.dispatchMode, task.packageCode].filter(Boolean).join(" · ")}</small>}</td>
                            <td>{missionStation(m, true, catalog).caption}<small>→ {missionStation(m, false, catalog).caption}</small></td>
                            <td><MissionStatus status={m.missionStatus} active={activeMission(m)}/></td>
                            <td>{displayTime(times.recorded)}</td><td>{displayTime(times.completed)}</td><td>{times.duration}</td>
                            <td><button className="mh-view" aria-label={`View details for mission M${m.missionId}`} onClick={() => setInspected(m.missionId)}>View details</button></td>
                        </tr>;
                    })}</tbody>
                </table></div>
                {!error && filtered.length === 0 && <p className="mh-empty">{missions === null ? "Loading mission records…" : records.length ? "No missions match these filters." : "No persisted missions yet."}
                    {missions !== null && exactMission && <Link className="mh-view ml-3" to={`/missions/${exactMission}`}>Open mission M{exactMission}</Link>}</p>}
                <footer className="mh-footer"><div>{filtered.length ? `${start + 1}–${Math.min(start + pageSize, filtered.length)} of ${filtered.length}` : "0 results"}<small>Search and totals cover this snapshot of up to 50 missions, with active missions prioritized by the server.</small></div>
                    <nav aria-label="Mission history pagination"><button className="sf-button" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
                        <span>{current} / {pageCount}</span><button className="sf-button" disabled={current === pageCount} onClick={() => setPage(current + 1)}>Next</button></nav>
                </footer>
            </section>
            <dialog ref={dialog} className="mh-dialog" aria-labelledby="mh-detail-title" onClose={() => setInspected(null)}>
                <header><h2 id="mh-detail-title">{selected ? title(selected.m) : "Mission details"}</h2>
                    <button className="sf-button" onClick={() => dialog.current?.close()}>Close details</button></header>
                {selected ? detail(selected) : <p className="mh-empty">This mission is no longer in the current snapshot.</p>}
            </dialog>
        </>}
        <LiveCheckpointSnapshot />
    </main>;
}
