import { useEffect, useState } from "react";
import { apiClient } from "../api/client";
import { duration, type EnergyEstimate } from "../api/modules/energy";
type Forecast = { state: string; held: boolean; waitingForOperator: boolean; remainingSecondsMax: number | null;
  estimatedFinishUtc: string | null; estimate: EnergyEstimate; originalEstimate: EnergyEstimate;
  assignmentReason: string | null; dispatchScore: number | null;
  actual: { startPercent: number; endPercent: number; observedDropPercent: number } | null };
const points = (value: number | null | undefined) => value == null ? "Unavailable" : `${value.toFixed(1)} pp`;
export default function MissionEnergyPanel({ missionId, history = false }: { missionId: number; history?: boolean }) {
  const [data, setData] = useState<Forecast | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let alive = true, loading = false; setData(null);
    async function refresh() {
      if (loading) return; loading = true;
      try { const r = await apiClient.get(`/api/v1/energy-planning/missions/${missionId}`);
        if (alive) { setData(r.data?.available ? r.data.forecast : null); setError(false); }
      } catch { if (alive) { setError(true); setData(null); } }
      finally { loading = false; }
    }
    void refresh(); const timer = history ? undefined : window.setInterval(() => void refresh(), 10000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [missionId, history]);
  if (error) return <p className="sf-muted text-xs">Energy/ETA snapshot unavailable.</p>;
  if (!data) return null;
  const e = data.estimate;
  const selection = (data.assignmentReason || data.dispatchScore != null) && <p>
    {data.dispatchScore != null && <strong>Dispatch score {data.dispatchScore.toFixed(3)} · </strong>}{data.assignmentReason}
  </p>;
  if (history) return <div className="sf-notice mt-3 text-xs space-y-1" aria-label="Planned and observed mission energy">
    <strong>Mission energy</strong>
    <p>Planned consumption {points(data.originalEstimate.expectedConsumptionPercent)} · Observed battery drop {points(data.actual?.observedDropPercent)}</p>
    {data.actual && <p>Recorded battery {data.actual.startPercent.toFixed(1)}% → {data.actual.endPercent.toFixed(1)}%</p>}
  </div>;
  return <div className="sf-notice mt-3 text-xs space-y-1" aria-label="Mission energy forecast">
    <strong>Remaining task estimate</strong>
    <p>Estimated consumption {points(e.expectedConsumptionPercent)} · Remaining distance {e.distanceMetersMin == null || e.distanceMetersMax == null ? "Unavailable" : `${e.distanceMetersMin.toFixed(1)}–${e.distanceMetersMax.toFixed(1)} m`}</p>
    <p>{duration(data.remainingSecondsMax)} {e.timeBasis === "SIMULATION_SECONDS" ? "simulation time" : "real time"}, from the last camera-confirmed checkpoint.</p>
    {data.held ? <p>Paused / safety hold — no finish time scheduled.</p> : data.waitingForOperator ? <p>Waiting for operator verification — finish time is unknown.</p> : data.estimatedFinishUtc ? <p>Approximate finish: {new Date(data.estimatedFinishUtc).toLocaleTimeString("en-GB")}</p> : <p>Finish time is not available yet.</p>}
    <p>{e.batterySource}: {e.batteryPercent == null ? "?" : Number(e.batteryPercent.toFixed(2))}%. {e.decision === "INSUFFICIENT" ? "Energy risk — Maintenance must inspect and recharge manually after a safe stop/recovery." : e.decision === "SUFFICIENT" ? `Estimated arrival ${e.arrivalBatteryPercent?.toFixed(1)}% with ${e.reservePercent}% reserve.` : "Battery sufficiency is not verified."}</p>
    {selection}
  </div>;
}
