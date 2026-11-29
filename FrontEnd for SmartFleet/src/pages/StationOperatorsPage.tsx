import { useCallback, useEffect, useState } from "react";
import { apiClient } from "../api/client";
import { useCatalog, type CatalogStation } from "../api/modules/catalog";
import { getUsers } from "../api/modules/users";
import { stationAssignments, type StationAssignment, type StationCredential } from "../api/modules/operatorStations";
import type { AuthUser } from "../api/types";

function AssignmentEditor({ station, assignment, users, onSaved }: {
    station: CatalogStation; assignment?: StationAssignment; users: AuthUser[]; onSaved: () => Promise<void>;
}) {
    const [userId, setUserId] = useState(assignment?.userId ?? 0);
    const [pickup, setPickup] = useState(assignment?.canPickup ?? station.type !== "DELIVERY");
    const [delivery, setDelivery] = useState(assignment?.canDelivery ?? station.type !== "PICKUP");
    const [active, setActive] = useState(assignment?.isActive ?? true);
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    useEffect(() => {
        setUserId(assignment?.userId ?? 0); setPickup(assignment?.canPickup ?? station.type !== "DELIVERY");
        setDelivery(assignment?.canDelivery ?? station.type !== "PICKUP"); setActive(assignment?.isActive ?? true);
    }, [assignment, station.type]);
    async function save() {
        setBusy(true); setError("");
        try {
            await apiClient.put(`/api/v1/operator-stations/${station.stationId}`, { userId, canPickup: pickup,
                canDelivery: delivery, isActive: active, expectedRevision: assignment?.revision ?? 0, reason });
            setReason(""); await onSaved();
        } catch (e) { setError((e as Error).message); await onSaved(); }
        finally { setBusy(false); }
    }
    return <article className="sf-card p-4" aria-label={`Operator for ${station.code}`}>
        <h2 className="font-semibold">{station.name} · QR{station.arucoId ?? "?"}</h2>
        <p className="sf-muted text-xs mt-1">{station.code} · {assignment?.username ?? "Unassigned"}</p>
        <label className="sf-label mt-3 block">Responsible Operator<select className="sf-input w-full mt-1" value={userId} onChange={e => setUserId(Number(e.target.value))}>
            <option value={0}>Select Operator</option>{users.filter(u => u.isActive && u.roles.includes("Warehouse Operator"))
                .map(u => <option key={u.userId} value={u.userId}>{u.username} · {u.fullName}</option>)}</select></label>
        <div className="flex gap-4 text-sm mt-3"><label><input type="checkbox" checked={pickup} disabled={station.type === "DELIVERY"} onChange={e => setPickup(e.target.checked)} /> Pickup</label>
            <label><input type="checkbox" checked={delivery} disabled={station.type === "PICKUP"} onChange={e => setDelivery(e.target.checked)} /> Delivery</label>
            <label><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /> Active</label></div>
        <label className="sf-label block mt-3">Reason<input className="sf-input w-full mt-1" maxLength={400} value={reason} onChange={e => setReason(e.target.value)} /></label>
        {error && <p role="alert" className="sf-notice sf-notice-danger mt-3">{error}</p>}
        <button className="sf-button mt-3" disabled={busy || !userId || !reason.trim() || active && !pickup && !delivery} onClick={() => void save()}>Save responsibility</button>
    </article>;
}

export default function StationOperatorsPage() {
    const { catalog, error: catalogError } = useCatalog();
    const [assignments, setAssignments] = useState<StationAssignment[]>([]);
    const [users, setUsers] = useState<AuthUser[]>([]);
    const [warehouseId, setWarehouseId] = useState(0);
    const [credentials, setCredentials] = useState<StationCredential[]>([]);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const [busy, setBusy] = useState(false);
    const load = useCallback(async () => {
        const [rows, people] = await Promise.all([stationAssignments(), getUsers()]); setAssignments(rows); setUsers(people);
    }, []);
    useEffect(() => { void load().catch(e => setError(e.message)); }, [load]);
    useEffect(() => { if (!warehouseId && catalog) setWarehouseId(catalog.navigationWarehouseId); }, [catalog, warehouseId]);
    async function provision() {
        setBusy(true); setError(""); setCredentials([]); setMessage("");
        try {
            const { data } = await apiClient.post<{ created: StationCredential[]; message: string }>("/api/v1/operator-stations/provision", { warehouseId });
            setCredentials(data.created); setMessage(`${data.created.length} account(s) created. ${data.message}`); await load();
        } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
    }
    function download() {
        const blob = new Blob([JSON.stringify(credentials, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url;
        a.download = `smartfleet-operator-credentials-warehouse-${warehouseId}.json`; a.click(); URL.revokeObjectURL(url);
    }
    const stations = catalog?.stations.filter(s => s.warehouseId === warehouseId && s.isActive &&
        s.arucoId != null && ["PICKUP", "DELIVERY", "TRANSFER"].includes(s.type)) ?? [];
    return <main className="sf-data-page flex-1 overflow-auto p-6"><h1 className="text-xl font-bold">Station Operators · Phân công trạm</h1>
        <p className="sf-muted mt-2">One responsible account per station. Map 1 and Map 2 are independent. Assignment changes are audited; existing accounts and passwords are preserved.</p>
        <div className="flex flex-wrap gap-3 items-end mt-5"><label className="sf-label">Warehouse<select aria-label="Warehouse" className="sf-input block mt-1" value={warehouseId}
            onChange={e => { setWarehouseId(Number(e.target.value)); setCredentials([]); setMessage(""); }}>
            <option value={0}>Select warehouse</option>{catalog?.warehouses.map(w => <option key={w.warehouseId} value={w.warehouseId}>{w.name}</option>)}</select></label>
            <button className="sf-button sf-button-primary" disabled={busy || !warehouseId || !catalog} onClick={() => void provision()}>Create missing station accounts</button>
            <button className="sf-button" disabled={busy} onClick={() => void load().catch(e => setError(e.message))}>Refresh assignments</button></div>
        {(error || catalogError) && <p role="alert" className="sf-notice sf-notice-danger mt-4">{error || catalogError}</p>}
        {message && <p role="status" className="sf-notice mt-4">{message}</p>}
        {credentials.length > 0 && <section className="sf-card p-4 mt-4" aria-label="New account credentials"><h2 className="font-semibold">Save these passwords privately before leaving this page</h2>
            <button className="sf-button mt-3" onClick={download}>Download new credentials</button>
            {credentials.map(c => <p className="font-mono text-sm mt-2 break-all" key={c.stationId}>QR{c.arucoId} · {c.username} · {c.password}</p>)}</section>}
        <div className="grid gap-4 lg:grid-cols-2 mt-5">{stations.map(s => <AssignmentEditor key={s.stationId} station={s}
            assignment={assignments.find(a => a.stationId === s.stationId)} users={users} onSaved={load} />)}</div>
    </main>;
}
