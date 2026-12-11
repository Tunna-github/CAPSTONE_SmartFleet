import { useState, type FormEvent } from "react";
import { navigationErrorMessage, requestCrossingRecovery, type IntersectionTraffic } from "../api/modules/navigation";
import RobotRecoveryDialog from "./RobotRecoveryDialog";

export default function CrossingRecoveryControls({ crossing, role, unavailable, onChange }: {
    crossing: IntersectionTraffic; role: string | null; unavailable: boolean; onChange: () => Promise<void>;
}) {
    const [openedFor, setOpenedFor] = useState<string | null>(null);
    const [recoveryRobot, setRecoveryRobot] = useState<string | null>(null);
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState("");
    const [error, setError] = useState("");
    const { recovery, clearanceToken, heldRobotCode, intersectionArUcoId } = crossing;
    const current = !recovery && heldRobotCode && (role === "operator" || role === "admin") ? clearanceToken : null;
    const canSubmit = !busy && !unavailable && openedFor === current && reason.trim().length >= 10;

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!current || !canSubmit) return;
        setBusy(true);
        setError("");
        try {
            setResult(await requestCrossingRecovery(intersectionArUcoId, current, reason.trim()));
            setOpenedFor(null);
        } catch (err) { setError(navigationErrorMessage(err)); }
        finally {
            try { await onChange(); } finally { setBusy(false); }
        }
    }

    const robot = recovery?.robotCode || heldRobotCode || crossing.activeRobotCode;
    return <>
        {recovery && <div className="sf-notice text-sm">
            <strong>Awaiting Maintenance · {recovery.robotCode}</strong>
            {recovery.taskId != null && <p>Task #{recovery.taskId}</p>}
            <p>{recovery.reason}</p>
        </div>}
        {role === "maintenance" && robot && <button type="button" className="sf-button" disabled={unavailable}
            onClick={() => setRecoveryRobot(robot)}>Open recovery · {robot}</button>}
        {recoveryRobot && <RobotRecoveryDialog robot={{ code: recoveryRobot }}
            onClose={() => setRecoveryRobot(null)} onChange={onChange} />}
        {result && <p role="status" className="text-sm">{result}</p>}
        {current && (openedFor === current ? (
            <form onSubmit={event => void submit(event)} className="space-y-3 rounded-lg border p-3 text-sm">
                <label className="block">Fault or obstruction
                    <input className="sf-input mt-1 w-full" required minLength={10} maxLength={400} disabled={busy}
                        value={reason} onChange={event => setReason(event.target.value)} />
                </label>
                <p className="sf-muted">This requests a software stop and holds the crossing. Use the device stop if entering the area.</p>
                {error && <p role="alert">{error}</p>}
                <div className="flex flex-wrap gap-2">
                    <button type="button" className="sf-button" disabled={busy} onClick={() => setOpenedFor(null)}>Close</button>
                    <button type="submit" className="sf-button sf-button-primary" disabled={!canSubmit}>
                        {busy ? "Saving…" : "Send stop & recovery request"}
                    </button>
                </div>
            </form>
        ) : <button type="button" className="sf-button" disabled={busy || unavailable} onClick={() => {
            setOpenedFor(current); setReason(""); setResult(""); setError("");
        }}>Stop & request recovery</button>)}
    </>;
}
