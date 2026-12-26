import type { EnergyEstimate } from "../api/modules/energy";
import { duration } from "../api/modules/energy";
import type { ReactNode } from "react";

const number = (value: number) => new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(value);
const known = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);
const percent = (value: number | null | undefined) => known(value) ? `${number(Math.max(0, value))}%` : "Unknown";
const scale = (value: number) => Math.min(100, Math.max(0, value));

function range(min: number | null, max: number | null, format: (value: number) => string) {
    if (!known(min)) return known(max) ? `Up to ${format(max)}` : "Unknown";
    if (!known(max)) return `At least ${format(min)}`;
    const low = format(min), high = format(max);
    if (low === high) return low;
    const [lowValue, lowUnit] = low.split(" ");
    const [, highUnit] = high.split(" ");
    return `${lowUnit === highUnit ? lowValue : low}–${high}`;
}

export default function EnergyEstimateView({ estimate, remaining, details }: {
    estimate: EnergyEstimate;
    remaining?: { seconds: number | null; finish: string | null; hold: string | null };
    details?: ReactNode;
}) {
    const decision = estimate.decision;
    const sufficient = decision === "SUFFICIENT";
    const insufficient = decision === "INSUFFICIENT";
    const status = sufficient ? "Enough battery for this task" : insufficient ? "Manual recharge required" :
        decision === "RECHARGE_PENDING" ? "Waiting for recharge confirmation" : "Battery forecast unavailable";
    const timeBasis = estimate.timeBasis === "SIMULATION_SECONDS" ? "Simulation time" : "Real time";
    const arrival = estimate.calibrated ? estimate.arrivalBatteryPercent : null;
    const consumption = estimate.calibrated ? estimate.expectedConsumptionPercent : null;
    const current = estimate.batteryPercent;
    const reserve = estimate.reservePercent;
    const showBar = known(current) && known(arrival) && known(reserve);
    const arrivalFill = known(arrival) ? scale(arrival) : 0;
    const usedFill = known(current) ? Math.max(0, scale(current) - arrivalFill) : 0;
    const tone = sufficient ? "text-emerald-300 [.light_&]:text-emerald-800" : insufficient ? "text-red-300 [.light_&]:text-red-800" : "sf-muted";

    return <section className={remaining ? "mt-3 space-y-3" : "space-y-4 border-t px-4 py-4"}
        style={{ borderColor: "var(--border-subtle)" }} aria-label={remaining ? "Mission energy forecast" : "Task battery and time estimate"}>
        <dl className="grid grid-cols-3 gap-3">
            <div><dt className="sf-muted text-xs">{remaining ? "Distance left" : "Travel distance"}</dt><dd className="mt-1 font-semibold">{range(estimate.distanceMetersMin, estimate.distanceMetersMax, value => `${number(value)} m`)}</dd></div>
            <div><dt className="sf-muted text-xs">{remaining ? "Time left" : "Estimated task time"}</dt><dd className="mt-1 font-semibold">{remaining ? (remaining.hold || !known(remaining.seconds) ? "—" : duration(remaining.seconds)) : range(estimate.totalSecondsMin, estimate.totalSecondsMax, duration)}</dd><span className="sf-muted text-[11px]">{timeBasis}</span></div>
            <div><dt className="sf-muted text-xs">{remaining ? "Battery needed" : "Battery used"}</dt><dd className="mt-1 font-semibold">{known(consumption) ? `≈${percent(consumption)}` : "Unknown"}</dd></div>
        </dl>
        {remaining?.hold && <p className="sf-muted text-xs">{remaining.hold}</p>}
        <div className="space-y-2 rounded-lg border p-3" style={{ background: "var(--surface-3)", borderColor: "var(--border-subtle)" }}>
            <h4 className="text-sm font-semibold">Battery forecast</h4>
            <dl className="grid grid-cols-[1fr_auto_1fr] items-end gap-4">
                <div><dt className="sf-muted text-xs">Current battery</dt><dd className="mt-0.5 text-lg font-semibold tabular-nums">{percent(current)}</dd></div>
                <span className="sf-muted pb-0.5" aria-hidden="true">→</span>
                <div className="text-right"><dt className="sf-muted text-xs">Estimated after delivery</dt><dd className={`mt-0.5 text-lg font-semibold tabular-nums ${tone}`}>{percent(arrival)}</dd></div>
            </dl>
            {showBar && <div>
                <div aria-hidden="true" className="relative flex h-2.5 overflow-hidden rounded-full" style={{ background: "var(--border-medium)" }}>
                    <span className="bg-amber-500" style={{ width: `${Math.min(arrivalFill, scale(reserve))}%` }} />
                    <span className="bg-emerald-600" style={{ width: `${Math.max(0, arrivalFill - scale(reserve))}%` }} />
                    <span className="bg-sky-400" style={{ width: `${usedFill}%` }} />
                    <span className="absolute inset-y-0 border-l-2 border-[var(--text-primary)]" style={{ left: `${scale(reserve)}%` }} />
                </div>
                <div className="sf-muted relative mt-1 flex justify-between text-[11px]">
                    <span>0%</span>
                    <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `clamp(3.5rem, ${scale(reserve)}%, calc(100% - 3.5rem))` }}>Reserve {percent(reserve)}</span>
                    <span>100%</span>
                </div>
            </div>}
            <p className={`text-xs font-semibold ${tone}`}>{remaining && insufficient ? "Low battery · Maintenance review needed" : status}</p>
        </div>
        <details className="text-xs">
            <summary className="cursor-pointer font-medium focus-visible:outline-2">View detailed estimate</summary>
            <dl className="sf-muted mt-2 grid gap-x-5 gap-y-1.5 text-xs sm:grid-cols-2">
                <div><dt className="inline font-medium">Travel only </dt><dd className="inline">{range(estimate.travelSecondsMin, estimate.travelSecondsMax, duration)}</dd></div>
                {!remaining && <div><dt className="inline font-medium">Pickup to delivery </dt><dd className="inline">{known(estimate.pickupToDeliveryDistanceMetersMax) ? `Up to ${number(estimate.pickupToDeliveryDistanceMetersMax)} m` : "Unknown"}</dd></div>}
                <div><dt className="inline font-medium">{remaining ? "Minimum battery to finish " : "Minimum starting battery "}</dt><dd className="inline">{percent(estimate.requiredBatteryPercent)} <span>(includes {percent(reserve)} reserve)</span></dd></div>
                <div><dt className="inline font-medium">Battery source </dt><dd className="inline">{estimate.batterySource === "SIMULATED" ? "Simulated" : estimate.batterySource === "MEASURED" ? "Robot telemetry" : "Unknown"}</dd></div>
                {estimate.timeBasis === "SIMULATION_SECONDS" && known(estimate.estimatedWallSecondsMax) && <div><dt className="inline font-medium">Estimated real time </dt><dd className="inline">Up to {duration(estimate.estimatedWallSecondsMax)}</dd></div>}
                {remaining?.finish && !remaining.hold && <div><dt className="inline font-medium">Estimated finish </dt><dd className="inline">{remaining.finish}</dd></div>}
            </dl>
            {(!remaining || !sufficient) && <p className="sf-muted mt-2">{sufficient ? "Task time includes pickup, delivery and expected traffic waits. Actual waits can be longer." : estimate.reason}</p>}
            {details}
        </details>
    </section>;
}
