export interface EnergyEstimate {
  decision: string; reason: string; batterySource: string; batteryPercent: number | null;
  calibrated: boolean; batteryObservedAt: string | null; distanceMetersMin: number | null; distanceMetersMax: number | null;
  pickupToDeliveryDistanceMetersMax: number | null; travelSecondsMin: number | null; travelSecondsMax: number | null;
  totalSecondsMin: number | null; totalSecondsMax: number | null; requiredBatteryPercent: number | null;
  expectedConsumptionPercent: number | null; arrivalBatteryPercent: number | null; reservePercent: number;
  timeBasis: string; estimatedWallSecondsMax: number | null;
}
export function duration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "unknown";
  return seconds < 60 ? `${Math.ceil(seconds)} s` : `${Math.ceil(seconds / 60)} min`;
}
