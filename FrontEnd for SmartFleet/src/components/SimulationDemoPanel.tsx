import { useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { createRequestId } from "../utils/requestId";

type Slot = { robotCode: string; enabled: boolean; arucoId: number | null; headingDeg: number };
type Setup = { available: boolean; mapKey: string; mapRevision: number; revision: number; robots: Slot[];
  physicalRobots: { robotCode: string; connectionStatus: string; arucoId: number | null }[];
  checkpoints: { arucoId: number }[]; blockedQrIds: number[]; blockedReason?: string;
  operation?: { id: string; state: string; message: string; backupReady: boolean } };
const finished = new Set(["SUCCEEDED", "FAILED", "FAILED_HOLD"]);

export default function SimulationDemoPanel({ visible, onApplied }: { visible: boolean; onApplied: (count: number) => void }) {
  const { role } = useAuth();
  const [data, setData] = useState<Setup | null>(null);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const observed = useRef("");
  const callback = useRef(onApplied); callback.current = onApplied;
  const editingRef = useRef(editing); editingRef.current = editing;
  useEffect(() => {
    if (!visible) return;
    let disposed = false, loading = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      try {
        const { data: next } = await apiClient.get<Setup>("/api/v1/simulation/demo-layout");
        if (disposed) return;
        setData(next);
        if (!editingRef.current) setSlots(next.robots ?? []);
        const signature = `${next.mapKey}/${next.operation?.id}/${next.operation?.state}`;
        if (observed.current !== signature) {
          observed.current = signature;
          if (next.operation?.state === "SUCCEEDED") callback.current(next.robots.filter(r => r.enabled).length);
        }
      } catch { if (!disposed) setError("Cannot refresh simulation setup. Check the backend connection."); }
      finally { loading = false; }
    }
    void refresh(); const timer = window.setInterval(() => void refresh(), 4000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [visible]);
  if (!data?.robots) return null;
  const operation = data.operation;
  const running = !!operation && !finished.has(operation.state);
  const editable = role === "admin" && data.available && !data.blockedReason && !running && !busy;
  const invalid = slots.filter(s => s.enabled).some((s, i, all) => s.arucoId == null || all.findIndex(r => r.arucoId === s.arucoId) !== i || data.blockedQrIds.includes(s.arucoId));
  function change(index: number, patch: Partial<Slot>) { setEditing(true); setSlots(old => old.map((s, i) => i === index ? { ...s, ...patch } : s)); }
  async function apply(retry = false) {
    setBusy(true); setError("");
    try {
      if (retry) await apiClient.post(`/api/v1/simulation/demo-layout/${operation!.id}/retry`, { reason });
      else await apiClient.post("/api/v1/simulation/demo-layout", { requestId: createRequestId(), expectedMapKey: data!.mapKey,
        expectedMapRevision: data!.mapRevision, expectedRevision: data!.revision, robots: slots, reason, confirmed });
      setEditing(false); setConfirmed(false); setReason("");
    } catch (e) { setError((e as { response?: { data?: { message?: string } } }).response?.data?.message || "Simulation setup request failed. Refresh before retrying."); }
    finally { setBusy(false); }
  }
  return <section className="sf-card p-5 mb-4" aria-label="Simulation robot setup">
    <div className="flex flex-wrap justify-between gap-3 mb-3"><div><p className="sf-eyebrow">DEMO SETUP · {data.mapKey}</p><h2 className="font-bold text-lg">Simulation robots &amp; starting QR</h2></div><span className="sf-badge">{slots.filter(r => r.enabled).length} simulated robots selected</span></div>
    <p className="sf-muted text-sm mb-4">Choose 0, 1 or 2 virtual robots. This changes the Webots world for every operator. Physical robots locate themselves from their own ArUco cameras.</p>
    <div className="grid gap-3 md:grid-cols-2">{slots.map((s, i) => <fieldset className="border rounded-lg p-3" key={s.robotCode} disabled={!editable}>
      <label className="flex items-center gap-2 mb-3"><input type="checkbox" checked={s.enabled} onChange={e => change(i, { enabled: e.target.checked })} />Enable simulated {s.robotCode}</label>
      <div className="flex gap-3"><label className="sf-label flex-1">Starting QR<select className="sf-input" aria-label={`${s.robotCode} starting QR`} value={s.arucoId ?? ""} disabled={!s.enabled} onChange={e => change(i, { arucoId: Number(e.target.value) })}>
        <option value="" disabled>Select QR</option>{data.checkpoints.map(q => <option key={q.arucoId} value={q.arucoId} disabled={data.blockedQrIds.includes(q.arucoId)}>QR{q.arucoId}{data.blockedQrIds.includes(q.arucoId) ? " · occupied" : ""}</option>)}</select></label>
        <label className="sf-label flex-1">Facing<select className="sf-input" aria-label={`${s.robotCode} facing`} value={s.headingDeg} disabled={!s.enabled} onChange={e => change(i, { headingDeg: Number(e.target.value) })}>
          <option value={0}>North ↑</option><option value={-90}>East →</option><option value={180}>South ↓</option><option value={90}>West ←</option></select></label></div>
    </fieldset>)}</div>
    <p className="sf-muted text-sm mt-3">Physical robots (camera location): {data.physicalRobots.map(r => `${r.robotCode}: ${r.arucoId == null ? "no fresh marker" : `QR${r.arucoId}`} · ${r.connectionStatus}`).join("; ") || "none registered in this warehouse"}. These positions cannot be edited here.</p>
    {data.blockedReason && <p role="status" className="sf-notice mt-3">{data.blockedReason}</p>}
    {operation && <p role="status" className="sf-notice mt-3"><strong>{operation.state.replace(/_/g, " ")}</strong> · {operation.message}{operation.backupReady && <span className="block text-xs mt-1">Database backup verified and retained on the host.</span>}</p>}
    {role === "admin" && <div className="mt-3 space-y-3">
      <input className="sf-input" aria-label="Simulation setup reason" placeholder="Reason for this demo setup" value={reason} onChange={e => setReason(e.target.value)} maxLength={500} disabled={busy || running} />
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={busy || running} />I confirm no mission is running. Back up and restart only Webots to apply this setup.</label>
      {operation?.state === "FAILED_HOLD" ? <button className="sf-button" disabled={!data.available || busy || !reason.trim() || !confirmed} onClick={() => void apply(true)}>Recheck and retry retained setup</button> : <button className="sf-button sf-button-primary" disabled={!editable || invalid || !reason.trim() || !confirmed} onClick={() => void apply()}>Apply simulation setup</button>}
      {invalid && editing && <p role="alert" className="text-sm">Select distinct, unoccupied QRs for enabled virtual robots.</p>}
    </div>}
    {error && <p role="alert" className="sf-notice sf-notice-danger mt-3">{error}</p>}
  </section>;
}
