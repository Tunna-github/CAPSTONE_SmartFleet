import { useState, type FormEvent } from "react";
import { completeCrossingRecovery, navigationErrorMessage, requestCrossingRecovery, type IntersectionTraffic } from "../api/modules/navigation";
import { getInterventions, type InterventionRow } from "../api/modules/interventions";

export default function CrossingRecoveryControls({ crossing, role, unavailable, onChange }: {
  crossing: IntersectionTraffic;
  role: string | null;
  unavailable: boolean;
  onChange: () => Promise<void>;
}) {
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [isolated, setIsolated] = useState(false);
  const [clear, setClear] = useState(false);
  const [loadReturned, setLoadReturned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [loadTask, setLoadTask] = useState<InterventionRow | null>(null);
  const { recovery, clearanceToken, heldRobotCode, intersectionArUcoId } = crossing;
  const canRequest = !recovery && !!heldRobotCode && !!clearanceToken && (role === "operator" || role === "admin");
  const canComplete = !!recovery && role === "maintenance";
  const current = canComplete ? recovery.requestId : canRequest ? clearanceToken : null;
  const needsLoadCheck = canComplete && recovery.taskId != null;
  const canSubmit = !busy && !unavailable && openedFor === current && reason.trim().length >= 10 &&
    (!canComplete || (isolated && clear && (!needsLoadCheck || (loadReturned && !loadTask?.loadRecovery?.problem))));

  async function openRecovery() {
    setReason("");
    setIsolated(false);
    setClear(false);
    setLoadReturned(false);
    setResult("");
    setError("");
    setLoadTask(null);
    if (needsLoadCheck) {
      setBusy(true);
      try {
        const rows = await getInterventions();
        setLoadTask(rows.find(row => row.taskId === recovery.taskId && row.robotCode === recovery.robotCode &&
          row.assignmentStatus === "ACTIVE") ?? null);
      } catch (err) {
        setError(navigationErrorMessage(err));
        return;
      } finally {
        setBusy(false);
      }
    }
    setOpenedFor(current);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || !canSubmit) return;
    setBusy(true);
    setError("");
    try {
      const message = canComplete
        ? await completeCrossingRecovery(intersectionArUcoId, {
          requestId: recovery.requestId, reason: reason.trim(), robotIsolatedOffRoute: isolated,
          crossingAndExitsClear: clear, loadReturnedToPickup: loadReturned,
          confirmedRecoveryStationId: loadTask?.loadRecovery?.stationId ?? loadTask?.pickupStationId,
        })
        : await requestCrossingRecovery(intersectionArUcoId, current, reason.trim());
      setResult(message);
      setOpenedFor(null);
    } catch (err) {
      setError(navigationErrorMessage(err));
    } finally {
      await onChange();
      setBusy(false);
    }
  }

  return <>
    {recovery && <div className="sf-notice text-sm">
      <strong>Awaiting Maintenance · {recovery.robotCode}</strong>
      {recovery.taskId != null && <p>Task #{recovery.taskId}</p>}
      <p>{recovery.reason}</p>
    </div>}
    {result && <p role="status" className="text-sm">{result}</p>}
    {current && (openedFor === current ? (
      <form onSubmit={event => void submit(event)} className="space-y-3 rounded-lg border p-3 text-sm">
        <label className="block">
          {canComplete ? "Recovery notes" : "Fault or obstruction"}
          <input className="sf-input mt-1 w-full" required minLength={10} maxLength={400} disabled={busy}
            value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        {canComplete ? <>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={isolated} disabled={busy} onChange={e => setIsolated(e.target.checked)} />
            I isolated the faulty robot and moved it off the travel route.
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={clear} disabled={busy} onChange={e => setClear(e.target.checked)} />
            I checked that the crossing and its exits are clear.
          </label>
          {needsLoadCheck && (loadTask?.loadRecovery?.problem ? <p role="alert">{loadTask.loadRecovery.problem}</p> : <label className="flex items-start gap-2">
            <input type="checkbox" checked={loadReturned} disabled={busy} onChange={e => setLoadReturned(e.target.checked)} />
            {loadTask?.loadRecovery
              ? `I placed the load at ${loadTask.loadRecovery.stationName} (QR${loadTask.loadRecovery.arucoId}).`
              : "I returned the load to its original pickup station or confirmed the robot was unloaded."}
          </label>)}
        </> : <p className="sf-muted">This requests a software stop and holds the crossing. Use the device stop if entering the area.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="sf-button" disabled={busy} onClick={() => setOpenedFor(null)}>Close</button>
          <button type="submit" className="sf-button sf-button-primary" disabled={!canSubmit}>
            {busy ? "Saving…" : canComplete ? "Confirm recovery & reopen" : "Send stop & recovery request"}
          </button>
        </div>
      </form>
    ) : <>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="sf-button" disabled={busy || unavailable} onClick={() => void openRecovery()}>{canComplete ? "Complete recovery" : "Stop & request recovery"}</button>
    </>)}
  </>;
}
