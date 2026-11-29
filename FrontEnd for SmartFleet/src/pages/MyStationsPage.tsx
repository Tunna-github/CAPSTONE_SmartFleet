import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { myStations, type StationAssignment } from "../api/modules/operatorStations";
import useMissionWorkspace from "../hooks/useMissionWorkspace";
import MissionVerificationPanel from "../components/MissionVerificationPanel";

export default function MyStationsPage() {
    const [stations, setStations] = useState<StationAssignment[]>([]);
    const [error, setError] = useState("");
    const { missions, fresh, error: missionError, reload, realtime } = useMissionWorkspace(true);
    const load = useCallback(async () => {
        try { setStations(await myStations()); setError(""); }
        catch (e) { setError((e as Error).message); setStations([]); }
    }, []);
    // Mission snapshots also refresh after responsibility changes/reconnects.
    useEffect(() => { void load(); }, [load, missions]);
    const active = missions.filter(m => m.assignmentStatus === "ACTIVE");
    const waiting = active.filter(m => m.missionStatus === "AT_PICKUP" && m.canVerifyPickup && !m.pickupVerified ||
        m.missionStatus === "AT_DELIVERY" && m.canVerifyDelivery && !m.deliveryVerified);
    return <main className="sf-data-page flex-1 overflow-auto p-6">
        <div className="flex flex-wrap justify-between items-center gap-3"><div><h1 className="text-xl font-bold">My stations · Trạm của tôi</h1>
            <p className="sf-muted text-sm mt-2">View the shared fleet. Confirm goods only at your assigned station, in the correct warehouse. The live map follows the currently selected world; other warehouse tasks wait until their world is active.</p></div>
            <Link className="sf-button sf-button-primary" to="/simulation">Open shared live map</Link></div>
        <p role="status" className="sf-notice mt-4">{fresh ? `${waiting.length} transfer(s) waiting for your confirmation` : "Refreshing current state; confirmation is locked"} · Realtime: {realtime}</p>
        {(error || missionError) && <p role="alert" className="sf-notice sf-notice-danger mt-3">{error || missionError}</p>}
        {!error && stations.length === 0 && <p className="sf-notice mt-4">No assigned station. Ask Administrator to assign responsibility; a generic Operator account cannot confirm transfers.</p>}
        <div className="grid gap-4 mt-4 lg:grid-cols-2">{stations.map(s => {
            const relevant = active.filter(m => m.warehouseId === s.warehouseId &&
                (m.pickupStationId === s.stationId || m.deliveryStationId === s.stationId));
            return <section className="sf-card p-5" key={s.stationId} aria-label={`My station ${s.stationCode}`}>
                <p className="sf-eyebrow">{s.warehouseName}</p><h2 className="text-lg font-semibold mt-1">{s.stationName} · QR{s.arucoId ?? "?"}</h2>
                <p className="sf-muted text-sm mt-2">{s.username} · {s.canPickup ? "Pickup" : ""}{s.canPickup && s.canDelivery ? " + " : ""}{s.canDelivery ? "Delivery" : ""}</p>
                {relevant.length === 0 && <p className="sf-muted mt-4">No active robot mission for this station.</p>}
                {relevant.map(m => <article key={m.missionId} className="mt-4 border rounded-xl p-4" style={{ borderColor: "var(--border-medium)" }}>
                    <h3 className="font-semibold">{m.robotCode} · Task #{m.taskId}</h3><p className="sf-muted text-sm mt-1">{m.missionStatus} · QR{m.pickupArUcoId} → QR{m.deliveryArUcoId}</p>
                    <MissionVerificationPanel mission={{ ...m, stationPresenceFresh: fresh && m.stationPresenceFresh }} canVerify
                        onSaved={reload} pickupPoint={m.pickupStationId === s.stationId ? { name: s.stationName } : undefined}
                        deliveryPoint={m.deliveryStationId === s.stationId ? { name: s.stationName } : undefined} />
                </article>)}
            </section>;
        })}</div>
    </main>;
}
