import { apiClient } from "../client";

export interface StationAssignment {
    stationId: number; userId: number; username: string; fullName: string; userActive: boolean;
    canPickup: boolean; canDelivery: boolean; isActive: boolean; revision: number;
    warehouseId: number; warehouseName: string; stationName: string; stationCode: string;
    stationType: string; stationActive: boolean; arucoId: number | null;
}
export interface StationCredential {
    stationId: number; stationName: string; arucoId: number | null; username: string; password: string;
}
export const myStations = () => apiClient.get<StationAssignment[]>("/api/v1/operator-stations/me").then(r => r.data);
export const stationAssignments = () => apiClient.get<StationAssignment[]>("/api/v1/operator-stations").then(r => r.data);
