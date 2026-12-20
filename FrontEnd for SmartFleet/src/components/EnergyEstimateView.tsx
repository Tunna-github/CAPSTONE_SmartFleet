import type { EnergyEstimate } from "../api/modules/energy";
import { duration } from "../api/modules/energy";

export default function EnergyEstimateView({ estimate: e }: { estimate: EnergyEstimate }) {
  return <div className="sf-notice text-xs space-y-1" aria-label="Task battery and time estimate">
    <p><strong>{e.decision === "SUFFICIENT" ? "Estimated sufficient" : e.decision === "INSUFFICIENT" ? "Manual recharge required" : "Energy not verified"}</strong> · {e.batterySource === "SIMULATED" ? "Simulated battery" : "Actual battery telemetry"}: {e.batteryPercent == null ? "unknown" : Number(e.batteryPercent.toFixed(2))}%</p>
    <p>Robot → pickup → delivery: {e.distanceMetersMin ?? "?"}–{e.distanceMetersMax ?? "?"} m. Pickup → delivery: up to {e.pickupToDeliveryDistanceMetersMax ?? "?"} m.</p>
    <p>Travel: {duration(e.travelSecondsMin)}–{duration(e.travelSecondsMax)}. Planned task including handovers/traffic: {duration(e.totalSecondsMin)}–{duration(e.totalSecondsMax)} {e.timeBasis === "SIMULATION_SECONDS" ? "(simulation time)" : "(real time)"}.</p>
    {e.timeBasis === "SIMULATION_SECONDS" && <p>At current rendering speed: {duration(e.estimatedWallSecondsMax)} real time.</p>}
    <p>Estimated consumption: {e.expectedConsumptionPercent == null ? "unknown" : `${e.expectedConsumptionPercent.toFixed(1)} percentage points`}.</p>
    <p>Required: {e.requiredBatteryPercent == null ? "unknown" : `${e.requiredBatteryPercent.toFixed(1)}%`} including {e.reservePercent}% reserve. Predicted arrival: {e.arrivalBatteryPercent == null ? "unknown" : `${e.arrivalBatteryPercent.toFixed(1)}%`}.</p>
    <p>{!e.calibrated && <strong>Provisional / not calibrated. </strong>}{e.reason}</p>
    <p className="sf-muted">Human verification and intersection waits may exceed the planned budgets.</p>
  </div>;
}
