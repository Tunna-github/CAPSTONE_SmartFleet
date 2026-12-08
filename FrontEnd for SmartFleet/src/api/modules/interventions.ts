import { apiClient } from "../client";

export interface LoadRecoveryDestination {
  stationId: number | null;
  stationName: string | null;
  arucoId: number | null;
  problem: string | null;
}

export interface InterventionRow {
  taskId: number; assignmentId: number; robotId: number; robotCode: string; taskTrackingCode: string;
  taskStatus: string; operationalStatus: string; connectionStatus: string; missionStatus: string;
  assignmentStatus?: string; pickupVerified?: boolean;
  manualChargingOnly?: boolean;
  pickupStationId?: number; pickupStationName?: string;
  loadRecovery?: LoadRecoveryDestination | null;
  intervention: { state: string; paused: boolean; commandAcknowledged: boolean; resumeSupported?: boolean; resumeFailureReason?: string | null } | null;
}
export async function getInterventions(): Promise<InterventionRow[]> {
  return (await apiClient.get<InterventionRow[]>("/api/v1/task-interventions")).data;
}
export async function intervene(taskId: number, action: string, reason: string,
  physicalSafetyConfirmed = false, loadRemovedConfirmed = false, loadReturnedToPickupConfirmed = false,
  expectedAssignmentId?: number, confirmedRecoveryStationId?: number): Promise<string> {
  const { data } = await apiClient.post(`/api/v1/task-interventions/${taskId}/${action}`,
    { reason, physicalSafetyConfirmed, loadRemovedConfirmed, loadReturnedToPickupConfirmed, expectedAssignmentId, confirmedRecoveryStationId });
  return data.message;
}
