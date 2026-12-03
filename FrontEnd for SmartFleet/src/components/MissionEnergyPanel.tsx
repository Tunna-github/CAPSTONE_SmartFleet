import { useEffect, useState } from "react";
import { apiClient } from "../api/client";
import { duration, type EnergyEstimate } from "../api/modules/energy";
type Forecast = { state: string; held: boolean; waitingForOperator: boolean; remainingSecondsMax: number | null;
  estimatedFinishUtc: string | null; estimate: EnergyEstimate };
export default function MissionEnergyPanel({ missionId }: { missionId: number }) {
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
    void refresh(); const timer = window.setInterval(() => void refresh(), 10000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [missionId]);
  if (error) return <p className="sf-muted text-xs">Energy/ETA snapshot unavailable.</p>;
  if (!data) return null;
  const e = data.estimate;
  return <div className="sf-notice mt-3 text-xs space-y-1" aria-label="Mission energy forecast">
    <strong>Remaining task estimate</strong>
    <p>{duration(data.remainingSecondsMax)} {e.timeBasis === "SIMULATION_SECONDS" ? "simulation time" : "real time"}, from the last camera-confirmed checkpoint.</p>
    {data.held ? <p>Paused / safety hold — no finish time scheduled.</p> : data.waitingForOperator ? <p>Waiting for operator verification — finish time is unknown.</p> : data.estimatedFinishUtc ? <p>Approximate finish: {new Date(data.estimatedFinishUtc).toLocaleTimeString("en-GB")}</p> : <p>Finish time is not available yet.</p>}
    <p>{e.batterySource}: {e.batteryPercent == null ? "?" : Number(e.batteryPercent.toFixed(2))}%. {e.decision === "INSUFFICIENT" ? "Energy risk — Maintenance must inspect and recharge manually after a safe stop/recovery." : e.decision === "SUFFICIENT" ? `Estimated arrival ${e.arrivalBatteryPercent?.toFixed(1)}% with ${e.reservePercent}% reserve.` : "Battery sufficiency is not verified."}</p>
  </div>;
}
