import { useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { createRequestId } from "../utils/requestId";

type Profile = { robotType: string; warehouseId: number; mapRevision: number; calibrated: boolean; metersPerGridUnitMin: number;
  metersPerGridUnitMax: number; speedMpsMin: number; speedMpsMax: number; percentPerMeter: number | null;
  idlePercentPerMinute: number; turnSeconds: number; pickupSeconds: number; deliverySeconds: number;
  intersectionWaitSeconds: number; reservePercent: number; safetyFactor: number; note: string };
type EnergyRobot = { robotId: number; robotCode: string; robotType: string; connectionStatus: string;
  operationalStatus: string; isActive: boolean; profile: Profile; profileRevision: number;
  batteryPercent: number | null; batteryFresh: boolean; batterySource: string; batteryObservedAt: string | null;
  rechargePending: boolean; canConfigure: boolean };
const fields: [keyof Profile, string, number, number][] = [
  ["metersPerGridUnitMin", "Distance min (m per grid unit)", .001, 100], ["metersPerGridUnitMax", "Distance max (m per grid unit)", .001, 100],
  ["speedMpsMin", "Speed min (m/s)", .001, 10], ["speedMpsMax", "Speed max (m/s)", .001, 10],
  ["percentPerMeter", "Consumption (% per meter)", .0001, 100], ["idlePercentPerMinute", "Idle consumption (% per minute)", 0, 100],
  ["turnSeconds", "Turn allowance (s per quarter turn)", 0, 600], ["intersectionWaitSeconds", "Traffic wait budget (s per intersection)", 0, 3600],
  ["pickupSeconds", "Pickup verification budget (s)", 0, 3600], ["deliverySeconds", "Delivery verification budget (s)", 0, 3600],
  ["reservePercent", "Battery reserve (%)", 20, 95], ["safetyFactor", "Consumption safety factor", 1, 5],
];

export default function EnergyPlanningPanel({ collapsible = false }: { collapsible?: boolean }) {
  const { role } = useAuth(); const manage = role === "admin" || role === "maintenance";
  const [robots, setRobots] = useState<EnergyRobot[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [editing, setEditing] = useState<EnergyRobot | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [charging, setCharging] = useState<EnergyRobot | null>(null);
  const [target, setTarget] = useState(100);
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState(""); const [busy, setBusy] = useState(false);
  const [error, setError] = useState(""); const [message, setMessage] = useState("");
  const requestId = useRef("");
  async function load() { const r = await apiClient.get("/api/v1/energy-planning/robots"); setEnabled(r.data.enabled === true); setRobots(r.data.robots ?? []); }
  useEffect(() => {
    let alive = true, loading = false;
    const refresh = async () => { if (loading) return; loading = true;
      try { const r = await apiClient.get("/api/v1/energy-planning/robots"); if (alive) { setEnabled(r.data.enabled === true); setRobots(r.data.robots ?? []); } }
      catch { if (alive) setError("Cannot refresh battery planning data. Previously displayed samples may be stale."); }
      finally { loading = false; }
    };
    void refresh(); const timer = window.setInterval(() => void refresh(), 10000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  if (!enabled) return null;
  async function save() {
    if (!editing || !profile || busy) return; setBusy(true); setError("");
    try { await apiClient.put(`/api/v1/energy-planning/robots/${editing.robotId}/profile`, { expectedRevision: editing.profileRevision, profile, measurementsConfirmed: confirmed, reason });
      setEditing(null); setMessage("Energy profile saved. Webots must acknowledge its model before new dispatch."); await load();
    } catch (e) { setError((e as { response?: { data?: { message?: string } } }).response?.data?.message || "Could not save profile."); }
    finally { setBusy(false); }
  }
  async function recharge() {
    if (!charging || busy) return; setBusy(true); setError("");
    try { requestId.current ||= createRequestId();
      await apiClient.post(`/api/v1/energy-planning/robots/${charging.robotId}/simulated-recharge`, { requestId: requestId.current, targetPercent: target, robotStoppedConfirmed: confirmed, reason });
      setCharging(null); setMessage("Recharge requested. Battery changes only after the stopped Webots controller acknowledges; wait for fresh telemetry."); await load();
    } catch (e) { setError((e as { response?: { data?: { message?: string } } }).response?.data?.message || "Recharge request failed. Retry with the same values."); }
    finally { setBusy(false); }
  }
  const content = <section className={collapsible ? "p-4" : "sf-card p-5 my-4"} aria-label="Battery and energy planning">
    {!collapsible && <h2 className="text-lg font-bold">Battery &amp; energy planning</h2>}
    <p className="sf-muted text-sm my-2">Simulated battery drains with wheel travel and simulation time. Physical battery comes from actual robot telemetry. Maintenance handles manual charging; a warning never moves a robot or releases its load.</p>
    {message && <p role="status" className="sf-notice">{message}</p>}{error && <p role="alert" className="sf-notice sf-notice-danger">{error}</p>}
    <div className="grid gap-3 md:grid-cols-2">{robots.map(r => <article key={r.robotId} className="rounded-lg border border-[var(--border-subtle)] p-3 text-sm">
      <strong>{r.robotCode} · {r.robotType}</strong><p>{r.batterySource === "SIMULATED" ? "Simulated" : r.batterySource === "MEASURED" ? "Actual measured" : "Unknown source"} battery: {r.batteryPercent == null ? "unknown" : Number(r.batteryPercent.toFixed(2))}% · {r.batteryFresh ? "fresh" : "stale / missing"}</p>
      <p className="sf-muted text-xs">{r.batteryObservedAt ? new Date(r.batteryObservedAt).toLocaleString("en-GB") : "No battery sample"}</p>
      {!r.profile.calibrated && <p className="mt-2">Not calibrated: energy sufficiency is unknown. Distance/speed are provisional.</p>}
      <p className="sf-muted text-xs mt-2">{r.profile.note}</p>
      {r.rechargePending && <p role="status">Waiting for stopped controller recharge acknowledgement.</p>}
      {manage && <div className="flex gap-2 mt-3 flex-wrap">
        <button className="sf-button text-xs" disabled={!r.canConfigure || busy || r.operationalStatus === "BUSY" || r.operationalStatus === "CHARGING"} onClick={() => { setEditing(r); setProfile({ ...r.profile, calibrated: r.robotType === "SIMULATION" ? true : r.profile.calibrated }); setCharging(null); setConfirmed(false); setReason(""); }}>Configure {r.robotCode} energy model</button>
        {r.robotType === "SIMULATION" && <button className="sf-button text-xs" disabled={busy || !r.isActive || !r.batteryFresh || r.rechargePending || r.operationalStatus === "BUSY" || r.operationalStatus === "CHARGING"} onClick={() => { setCharging(r); setEditing(null); setTarget(100); setConfirmed(false); setReason(""); requestId.current = ""; }}>Simulate manual recharge {r.robotCode}</button>}
        {r.robotType === "PHYSICAL" && <span className="sf-muted text-xs">Recharge hardware manually; this panel cannot set physical battery values.</span>}
      </div>}
    </article>)}</div>
    {editing && profile && <form className="border rounded-lg p-4 mt-4 space-y-3" aria-label="Energy calibration" onSubmit={e => { e.preventDefault(); void save(); }}>
      <h3 className="font-bold">{editing.robotCode} · energy model · map revision {profile.mapRevision}</h3>
      <p className="sf-muted text-xs">Map 1 adjacent checkpoints span two grid units: 0.3–0.5 m/unit represents approximately 60–100 cm. Enter measured consumption to assess real battery sufficiency.</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">{fields.map(([key, label, min, max]) => <label key={key} className="sf-label">{label}<input className="sf-input" type="number" min={min} max={max} step="any" required={key !== "percentPerMeter" || profile.calibrated} value={profile[key] == null ? "" : String(profile[key])} onChange={e => setProfile({ ...profile, [key]: e.target.value === "" ? null : Number(e.target.value) })} /></label>)}</div>
      {editing.robotType === "PHYSICAL" && <label className="flex gap-2"><input type="checkbox" checked={profile.calibrated} onChange={e => setProfile({ ...profile, calibrated: e.target.checked })} />Measured physical model is calibrated</label>}
      <label className="sf-label">Model / measurement note<input className="sf-input" required maxLength={1000} value={profile.note} onChange={e => setProfile({ ...profile, note: e.target.value })} /></label>
      <label className="sf-label">Reason<input className="sf-input" required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
      <label className="flex gap-2"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />I confirm these calibration/model values and the robot has no active mission.</label>
      <button className="sf-button sf-button-primary" disabled={busy || !confirmed}>Save energy model</button><button type="button" className="sf-button ml-2" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
    </form>}
    {charging && <form className="border rounded-lg p-4 mt-4 space-y-3" aria-label="Simulated manual recharge" onSubmit={e => { e.preventDefault(); void recharge(); }}>
      <strong>{charging.robotCode}: simulate manual battery recharge</strong>
      <label className="sf-label">Target battery (%)<input className="sf-input" type="number" min={20} max={100} required value={target} onChange={e => { setTarget(Number(e.target.value)); requestId.current = ""; }} /></label>
      <label className="sf-label">Reason<input className="sf-input" required maxLength={500} value={reason} onChange={e => { setReason(e.target.value); requestId.current = ""; }} /></label>
      <label className="flex gap-2"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />I confirmed this simulated robot is stopped, with no active load or mission.</label>
      <button className="sf-button sf-button-primary" disabled={busy || !confirmed}>Request simulated recharge</button><button type="button" className="sf-button ml-2" disabled={busy} onClick={() => setCharging(null)}>Cancel</button>
    </form>}
  </section>;
  return collapsible ? <details className="sf-card admin-fleet-energy">
    <summary>Battery &amp; energy planning</summary>
    {content}
  </details> : content;
}
