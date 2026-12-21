import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import type { VerificationMission } from "../components/MissionVerificationPanel";
import { useFleetRealtime } from "./useFleetRealtime";

export interface TrackingMission extends VerificationMission {
    mapRevision: number;
    taskId: number;
    robotCode: string;
    pickupArUcoId: number;
    deliveryArUcoId: number;
    lastReachedArUcoId: number | null;
    nextWaypointIndex: number;
    routeVersion?: number;
    waypoints: { arucoId: number; stage: string; row: number; col: number }[];
}

export default function useMissionWorkspace(visible: boolean) {
    const [missions, setMissions] = useState<TrackingMission[]>([]);
    const [error, setError] = useState("");
    const [updatedAt, setUpdatedAt] = useState(0);
    const [now, setNow] = useState(Date.now());
    const request = useRef<AbortController | null>(null);
    const generation = useRef(0);
    const eventTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const refreshAgain = useRef(false);
    const reload = useCallback(async function refresh() {
        if (request.current) { refreshAgain.current = true; return; }
        const controller = new AbortController();
        request.current = controller;
        const version = ++generation.current;
        try {
            const { data } = await apiClient.get<TrackingMission[]>("/api/v1/missions", { params: { activeOnly: true }, signal: controller.signal });
            if (!Array.isArray(data)) throw new Error("Invalid mission response.");
            if (version === generation.current) {
                setMissions(data); setUpdatedAt(Date.now()); setNow(Date.now()); setError("");
            }
        } catch (e) {
            if (!controller.signal.aborted && version === generation.current) {
                setError((e as Error).message || "Mission updates unavailable."); setUpdatedAt(0);
            }
        } finally {
            if (version === generation.current) {
                request.current = null;
                if (refreshAgain.current) { refreshAgain.current = false; void refresh(); }
            }
        }
    }, []);
    const eventRefresh = useCallback(() => {
        if (eventTimer.current) return;
        eventTimer.current = setTimeout(() => { eventTimer.current = null; void reload(); }, 50);
    }, [reload]);
    const realtime = useFleetRealtime(() => {}, robot => {
        if (robot.operationalStatus === "ERROR") eventRefresh();
    }, reload, undefined, eventRefresh, eventRefresh, visible);
    const connected = realtime === "CONNECTED";

    useEffect(() => {
        setUpdatedAt(0);
        if (!visible) return;
        void reload();
        const clock = window.setInterval(() => setNow(Date.now()), 1000);
        return () => {
            window.clearInterval(clock);
            generation.current++; request.current?.abort(); request.current = null;
            refreshAgain.current = false;
            if (eventTimer.current) { clearTimeout(eventTimer.current); eventTimer.current = null; }
        };
    }, [visible, reload]);

    // Connection changes reschedule polling while the current snapshot request finishes.
    useEffect(() => {
        if (!visible) return;
        const polling = window.setInterval(() => { if (!request.current) void reload(); }, connected ? 3000 : 1000);
        return () => window.clearInterval(polling);
    }, [visible, reload, connected]);

    return { missions, error, reload, realtime, fresh: visible && updatedAt > 0 && now - updatedAt < (connected ? 15000 : 6000) };
}
