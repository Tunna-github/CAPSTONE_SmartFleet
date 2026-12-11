import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { changeRobotStatus, getRobots, resolveRobotIncident } from "../api/modules/robots";
import type { CorridorHold, IntersectionTraffic } from "../api/modules/navigation";
import ChargingPanel from "./ChargingPanel";

interface RecoveryCase {
    robotId: number;
    robotCode: string;
    operationalStatus: string;
    connectionStatus: string;
    mapRevision: number;
    assignment: {
        assignmentId: number; taskId: number; taskTrackingCode: string; taskStatus: string;
        assignmentStatus: string; missionId: number | null; missionStatus: string | null;
        failureReason: string | null; pickupStation: string; pickupVerified: boolean;
        wasPaused: boolean; interventionState: string | null;
    } | null;
    crossings: Pick<IntersectionTraffic, "intersectionArUcoId" | "activeRobotEntered" | "recovery">[];
    corridors: CorridorHold[];
    incidents: { incidentId: number; severity: string; description: string }[];
    charging: { id: string; state: string }[];
    berths: { stationId: number; stationName: string }[];
    blockers: string[];
    canRecoverTask: boolean;
    taskRecoveryCompleted: boolean;
    removedFromRoute?: boolean;
    pendingPlacementArUcoId?: number | null;
    placementOptions?: { arucoId: number; available: boolean; reason: string | null }[];
}

const inspection = { stopped: false, accounted: false, returned: false, clear: false };

export default function RobotRecoveryDialog({ robot, onClose, onChange }: {
    robot: { id?: number; code: string };
    onClose: () => void;
    onChange: () => Promise<void>;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const latest = useRef(0);
    const pending = useRef(false);
    const id = useRef(robot.id);
    const previousScope = useRef("");
    const [item, setItem] = useState<RecoveryCase | null>(null);
    const [busy, setBusy] = useState(false);
    const [readError, setReadError] = useState("");
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const [reason, setReason] = useState("");
    const [checks, setChecks] = useState(inspection);
    const [clearedBerth, setClearedBerth] = useState<number | null>(null);
    const [incidentNotes, setIncidentNotes] = useState<Record<number, string>>({});
    const [placementQr, setPlacementQr] = useState("");
    const [placed, setPlaced] = useState(false);

    const reload = useCallback(async () => {
        const ticket = ++latest.current;
        try {
            id.current ??= (await getRobots()).find(r => r.robotCode === robot.code)?.robotId;
            if (!id.current) throw new Error("Robot registration could not be found.");
            const { data } = await apiClient.get<RecoveryCase>("/api/v1/robots/" + id.current + "/recovery");
            if (ticket !== latest.current) return;
            if (!data || !Array.isArray(data.crossings) || !Array.isArray(data.blockers))
                throw new Error("Recovery state is unavailable.");
            const scope = JSON.stringify([data.mapRevision, data.assignment?.assignmentId,
                data.crossings.map(c => [c.intersectionArUcoId, c.recovery?.requestId])]);
            if (previousScope.current !== scope) {
                previousScope.current = scope;
                setChecks(inspection);
                setClearedBerth(null);
            }
            setItem(data);
            setReadError("");
        } catch (error) {
            if (ticket === latest.current) setReadError((error as Error).message);
        }
    }, [robot.code]);

    useEffect(() => {
        const element = dialog.current!;
        element.showModal();
        void reload();
        const timer = window.setInterval(() => { if (!pending.current) void reload(); }, 3500);
        return () => { latest.current++; window.clearInterval(timer); element.close(); };
    }, [reload]);

    function confirm(field: keyof typeof inspection, label: string) {
        return <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={checks[field]} onChange={event => {
                const checked = event.target.checked;
                setChecks(previous => ({ ...previous, [field]: checked }));
            }} />{label}
        </label>;
    }

    async function act(action: () => Promise<string>) {
        if (pending.current || readError) return;
        pending.current = true;
        setBusy(true);
        setMessage("");
        setError("");
        try { setMessage(await action()); }
        catch (error) { setError((error as Error).message); }
        finally {
            await Promise.allSettled([reload(), onChange()]);
            pending.current = false;
            setBusy(false);
        }
    }

    const crossing = item?.crossings.find(c => c.recovery);
    const hasCrossings = !!item?.crossings.length;
    const cargoAlreadyRecorded = !!item?.taskRecoveryCompleted && crossing?.recovery?.assignmentId != null &&
        crossing.recovery.assignmentId === item.assignment?.assignmentId;
    const needsCargoReturn = !cargoAlreadyRecorded && !!(crossing?.recovery?.assignmentId || crossing?.recovery?.taskId ||
        (!hasCrossings && item?.canRecoverTask));
    const canComplete = crossing != null || (!hasCrossings && item?.canRecoverTask);
    const locked = busy || !!readError;
    const assignment = item?.assignment;

    return <dialog ref={dialog} aria-label={"Recovery for " + robot.code}
        className="m-auto w-[min(720px,calc(100%-24px))] p-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-primary)] backdrop:bg-black/70"
        onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
        <div className="flex flex-col max-h-[calc(100dvh-32px)]">
            <header className="flex items-center justify-between gap-3 p-4 border-b border-[var(--border-subtle)]">
                <div><h2 className="font-bold">Robot recovery · {robot.code}</h2>
                    {item && <p className="sf-muted text-sm">{item.operationalStatus} · {item.connectionStatus}</p>}
                </div>
                <button type="button" className="sf-button" disabled={busy} onClick={onClose}>Close recovery</button>
            </header>
            <div className="overflow-y-auto p-4 space-y-4">
                {readError && <p className="sf-notice sf-notice-danger" role="alert">{readError}</p>}
                {error && <p className="sf-notice sf-notice-danger" role="alert">{error}</p>}
                {message && <p className="sf-notice" role="status">{message}</p>}
                {!item && !readError && <p role="status">Loading robot, mission and safety holds…</p>}
                {item && <>
                    <section className="space-y-1" aria-label="Recovery progress">
                        <h3 className="font-semibold">Recovery progress</h3>
                        {assignment && <p className="text-sm">{assignment.taskTrackingCode} · {assignment.taskStatus}
                            {assignment.missionId != null && " · Mission #" + assignment.missionId + " · " + assignment.missionStatus}</p>}
                        {assignment?.failureReason && <p className="text-sm">{assignment.failureReason}</p>}
                        {item.taskRecoveryCompleted && <p className="text-sm">Previous assignment recovered. The task recovery step is complete.</p>}
                        {assignment?.pickupVerified && assignment.assignmentStatus === "ACTIVE" &&
                            <p className="text-sm">Pickup was verified. Account for this load before continuing.</p>}
                        {item.crossings.map(c => <div key={c.intersectionArUcoId} className="sf-notice text-sm">
                            <strong>Crossing QR{c.intersectionArUcoId}</strong> · {c.activeRobotEntered ? "Robot entered" : "Crossing held"}
                            <p>{c.recovery?.reason ?? "Awaiting an authorized stop and recovery request in Intersection Traffic."}</p>
                        </div>)}
                        {item.corridors.map(c => <p className="text-sm" key={c.fromArUcoId + ":" + c.toArUcoId}>Corridor QR{c.fromArUcoId} → QR{c.toArUcoId} remains held.</p>)}
                        {item.berths.map(berth => <p className="text-sm" key={berth.stationId}>Reserved berth · {berth.stationName}</p>)}
                    </section>
                    {item.charging.length > 0 && <ChargingPanel robotCode={item.robotCode} onChange={reload} />}
                    {(canComplete || item.operationalStatus !== "AVAILABLE" || item.berths.length > 0) && <label className="block text-sm">Recovery notes
                        <textarea className="sf-input mt-1 block w-full" maxLength={400} rows={2} value={reason} onChange={event => setReason(event.target.value)} />
                    </label>}
                    {!hasCrossings && !item.charging.length && assignment?.assignmentStatus !== "ACTIVE" &&
                        item.berths.map(berth => <fieldset key={berth.stationId} disabled={locked} className="space-y-2 rounded-lg border p-3">
                            <legend className="px-1 font-semibold">Release berth · {berth.stationName}</legend>
                            <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={clearedBerth === berth.stationId}
                                onChange={event => setClearedBerth(event.target.checked ? berth.stationId : null)} />
                                I inspected this berth and confirmed the area is physically clear.
                            </label>
                            <button type="button" className="sf-button" disabled={clearedBerth !== berth.stationId || !reason.trim()}
                                onClick={() => void act(async () => {
                                    await apiClient.post("/api/v1/warehouse-catalog/stations/" + berth.stationId + "/berth", {
                                        robotId: item.robotId, release: true, physicalAreaConfirmedClear: true, reason: reason.trim(),
                                    });
                                    setClearedBerth(null);
                                    return "Berth released. Return-to-service checks still apply.";
                                })}>Release this berth</button>
                        </fieldset>)}
                    {canComplete && <fieldset disabled={locked} className="space-y-2 rounded-lg border p-3">
                        <legend className="px-1 font-semibold">Physical recovery checklist</legend>
                        {confirm("stopped", "I isolated the faulty robot and confirmed it has stopped off the travel route.")}
                        {!crossing && <p className="sf-muted text-xs">After recovery the robot leaves the route map and frees its last checkpoint. Its reports are ignored until you place it back on the route.</p>}
                        {cargoAlreadyRecorded
                            ? <p className="text-sm">Cargo recovery was confirmed for this assignment.</p>
                            : confirm("accounted", "I confirmed the load is removed and accounted for.")}
                        {needsCargoReturn && confirm("returned", "I returned the load to its original pickup station or confirmed there was no load.")}
                        {crossing && confirm("clear", "I checked that the crossing and its exits are clear.")}
                        <button type="button" className="sf-button sf-button-primary"
                            disabled={locked || reason.trim().length < 10 || !checks.stopped || (!cargoAlreadyRecorded && !checks.accounted) ||
                                (needsCargoReturn && !checks.returned) || (!!crossing && !checks.clear)}
                            onClick={() => void act(async () => {
                                const { data } = await apiClient.post<{ message: string }>("/api/v1/robots/" + item.robotId + "/recovery", {
                                    mapRevision: item.mapRevision, expectedAssignmentId: assignment?.assignmentId ?? null,
                                    crossingArucoId: crossing?.intersectionArUcoId ?? null,
                                    crossingRequestId: crossing?.recovery?.requestId ?? null,
                                    reason: reason.trim(), robotStoppedAndIsolated: checks.stopped, cargoAccountedFor: checks.accounted,
                                    loadReturnedToPickup: checks.returned, crossingAndExitsClear: checks.clear,
                                });
                                return data.message;
                            })}>Complete recovery</button>
                    </fieldset>}
                    {item.removedFromRoute && !canComplete && <fieldset disabled={locked} className="space-y-2 rounded-lg border p-3">
                        <legend className="px-1 font-semibold">Place robot back on the route</legend>
                        <p className="text-sm">The robot is off the route. Its position reports are ignored and its old checkpoint is free for other robots.
                            After repairing it, put it on a free checkpoint and record that checkpoint here.</p>
                        <label className="block text-sm">Checkpoint where you placed the robot
                            <select className="sf-input mt-1 block w-full" value={placementQr} onChange={event => setPlacementQr(event.target.value)}>
                                <option value="">Select a free checkpoint</option>
                                {item.placementOptions?.map(option => <option key={option.arucoId} value={option.arucoId} disabled={!option.available}>
                                    QR{option.arucoId}{option.available ? "" : " · " + option.reason}
                                </option>)}
                            </select>
                        </label>
                        <label className="flex items-start gap-2 text-sm">
                            <input type="checkbox" checked={placed} onChange={event => setPlaced(event.target.checked)} />
                            I placed the repaired robot back on the route at this checkpoint, facing along the lane.
                        </label>
                        <button type="button" className="sf-button sf-button-primary"
                            disabled={locked || !placementQr || !placed || reason.trim().length < 10}
                            onClick={() => void act(async () => {
                                const { data } = await apiClient.post<{ message: string }>("/api/v1/robots/" + item.robotId + "/placement", {
                                    mapRevision: item.mapRevision, arucoId: Number(placementQr), reason: reason.trim(), robotPlacedOnRoute: placed,
                                });
                                setPlacementQr(""); setPlaced(false);
                                return data.message;
                            })}>I placed the robot back on the route</button>
                        {reason.trim().length < 10 && <p className="sf-muted text-xs">Enter recovery notes (at least 10 characters) first.</p>}
                    </fieldset>}
                    {item.pendingPlacementArUcoId != null && <p className="sf-notice text-sm">
                        Placed at QR{item.pendingPlacementArUcoId}. Waiting for the robot to scan this checkpoint.
                    </p>}
                    <section className="space-y-2" aria-label="Open incidents">
                        {item.incidents.map(incident => <div key={incident.incidentId} className="space-y-2 rounded-lg border p-3">
                            <p className="text-sm">{incident.severity} · {incident.description}</p>
                            <label className="block text-sm">Inspection note for incident #{incident.incidentId}
                                <input className="sf-input block w-full mt-1" maxLength={500} value={incidentNotes[incident.incidentId] ?? ""}
                                    onChange={event => setIncidentNotes(notes => ({ ...notes, [incident.incidentId]: event.target.value }))} />
                            </label>
                            <button type="button" className="sf-button" disabled={locked || (incidentNotes[incident.incidentId]?.trim().length ?? 0) < 5}
                                onClick={() => void act(async () => {
                                    await resolveRobotIncident(item.robotId, incident.incidentId, incidentNotes[incident.incidentId].trim());
                                    return "Inspection recorded for incident #" + incident.incidentId + ".";
                                })}>Resolve incident #{incident.incidentId}</button>
                        </div>)}
                    </section>
                    <section className="space-y-2" aria-label="Return-to-service readiness">
                        <h3 className="font-semibold">Return to service</h3>
                        {item.blockers.length > 0 ? <ul className="list-disc pl-5 space-y-1 text-sm">
                            {item.blockers.map(blocker => <li key={blocker}>{blocker}</li>)}
                        </ul> : <p className="text-sm">{item.operationalStatus === "AVAILABLE"
                            ? "Robot available for new assignments." : "Readiness checks passed. Confirm return to service."}</p>}
                        {item.operationalStatus !== "AVAILABLE" && <button type="button" className="sf-button"
                            disabled={locked || item.blockers.length > 0 || reason.trim().length < 5}
                            onClick={() => void act(async () => {
                                await changeRobotStatus(item.robotId, "AVAILABLE", reason.trim());
                                return "Robot available for new assignments.";
                            })}>Return to service</button>}
                    </section>
                </>}
            </div>
        </div>
    </dialog>;
}
