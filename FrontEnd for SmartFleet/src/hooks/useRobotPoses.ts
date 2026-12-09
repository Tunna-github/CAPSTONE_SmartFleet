import { useEffect, useState } from "react";
import * as signalR from "@microsoft/signalr";
import { apiBaseUrl, apiClient, tokenStorage } from "../api/client";
import { acceptOdometry, type PhysicalOdometry } from "./physicalOdometry";

export interface RobotPose {
    robotCode: string; runId: string; sequence: number; mapRevision: number;
    source: "SIMULATION_GROUND_TRUTH" | "ARUCO_IMU_ODOMETRY"; frame: "GRID_COL_ROW";
    x: number; y: number; yaw: number; capturedAtUtc: string;
}
export interface RobotCheckpoint {
    robotCode: string; arucoId: number | null; mapRevision: number; acceptedAtUtc: string; lastArucoId?: number;
}

export function acceptPose(old: RobotPose | undefined, next: RobotPose, revision: number | null): boolean {
    if (next.mapRevision !== revision || next.frame !== "GRID_COL_ROW" || !["SIMULATION_GROUND_TRUTH", "ARUCO_IMU_ODOMETRY"].includes(next.source) ||
        !Number.isFinite(next.x) || !Number.isFinite(next.y) || !Number.isFinite(next.yaw) || !Number.isFinite(Date.parse(next.capturedAtUtc))) return false;
    return !old || next.runId === old.runId && next.sequence > old.sequence ||
        next.runId !== old.runId && Date.parse(next.capturedAtUtc) > Date.parse(old.capturedAtUtc);
}
export default function useRobotPoses(revision: number | null) {
    const [checkpoints, setCheckpoints] = useState<Record<string, RobotCheckpoint>>({});
    const [syncVersion, setSyncVersion] = useState(0);
    const [poses, setPoses] = useState<Record<string, RobotPose>>({});
    const [telemetry, setTelemetry] = useState<Record<string, { encoderDistanceM: number; receivedAt: string }>>({});
    const [odometry, setOdometry] = useState<Record<string, PhysicalOdometry>>({});
    const [connected, setConnected] = useState(false);
    const [clockOffset, setClockOffset] = useState(0);
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        let disposed = false;
        setPoses({});
        setCheckpoints({});
        setConnected(false);
        setTelemetry({});
        setOdometry({});
        const trackingHeads = new Map<string, PhysicalOdometry>();
        const retiredSessions = new Map<string, Set<string>>();
        const connection = new signalR.HubConnectionBuilder().withUrl(`${apiBaseUrl}/hubs/robots`,
            { accessTokenFactory: () => tokenStorage.get() ?? "" }).withAutomaticReconnect().build();
        const receive = (pose: RobotPose) => {
            if (disposed) return;
            setPoses(previous => acceptPose(previous[pose.robotCode], pose, revision) ? { ...previous, [pose.robotCode]: pose } : previous);
        };
        async function snapshot() {
            try {
                const { data } = await apiClient.get<{ poses: RobotPose[]; serverTimeUtc: string }>("/api/v1/simulation/poses");
                if (disposed) return;
                const clock = Date.parse(data.serverTimeUtc);
                if (Number.isFinite(clock)) setClockOffset(clock - Date.now());
                for (const pose of data.poses ?? []) receive(pose);
            } catch { /* retain last measured position and let its freshness expire */ }
        }
        connection.on("RobotPoseUpdated", receive);
        connection.on("RobotCheckpointUpdated", (event: RobotCheckpoint) => {
            if (disposed || !event || event.mapRevision !== revision || !event.robotCode ||
                (event.arucoId !== null && !Number.isInteger(event.arucoId)) ||
                !Number.isFinite(Date.parse(event.acceptedAtUtc))) return;
            setCheckpoints(old => !old[event.robotCode] ||
                Date.parse(event.acceptedAtUtc) > Date.parse(old[event.robotCode].acceptedAtUtc)
                ? { ...old, [event.robotCode]: { ...event, lastArucoId: event.arucoId ??
                    old[event.robotCode]?.lastArucoId } } : old);
        });
        const reconnectSnapshot = () => { setSyncVersion(v => v + 1); void snapshot(); };
        connection.on("SimulationLayoutChanged", () => {
            if (!disposed) {
                setPoses(old => Object.fromEntries(Object.entries(old).filter(([, p]) => p.source !== "SIMULATION_GROUND_TRUTH")));
                setCheckpoints({});
                reconnectSnapshot();
            }
        });
        connection.on("RobotTelemetryUpdated", (event: {robotCode: string; encoderDistanceM: number | null; receivedAt: string;
            odometryTracking?: PhysicalOdometry | null}) => {
            if (!disposed && Number.isFinite(event.encoderDistanceM) && event.encoderDistanceM! >= 0)
                setTelemetry(old => ({...old, [event.robotCode]: {encoderDistanceM: event.encoderDistanceM!, receivedAt: event.receivedAt}}));
            const next = event.odometryTracking;
            if (disposed || !next || !event.robotCode) return;
            const previous = trackingHeads.get(event.robotCode);
            let retired = retiredSessions.get(event.robotCode);
            if (retired?.has(next.sessionId) || !acceptOdometry(previous, next, revision)) return;
            if (previous && previous.sessionId !== next.sessionId) {
                if (!retired) retiredSessions.set(event.robotCode, retired = new Set());
                retired.add(previous.sessionId);
                if (retired.size > 8) retired.delete(retired.values().next().value!);
            }
            trackingHeads.set(event.robotCode, next);
            setOdometry(old => ({...old, [event.robotCode]: next}));
        });
        connection.onreconnecting(() => { if (!disposed) setConnected(false); });
        connection.onclose(() => { if (!disposed) setConnected(false); });
        connection.onreconnected(() => { if (!disposed) { setOdometry({}); setConnected(true); reconnectSnapshot(); } });
        let starting: Promise<void> | null = null;
        const start = () => {
            if (disposed || starting || connection.state !== signalR.HubConnectionState.Disconnected) return;
            starting = connection.start().then(() => { if (!disposed) { setConnected(true); reconnectSnapshot(); } }).catch(() => {}).finally(() => { starting = null; });
        };
        start(); void snapshot();
        const timer = window.setInterval(() => { start(); void snapshot(); }, 10000);
        return () => { disposed = true; window.clearInterval(timer); void (starting ?? Promise.resolve()).finally(() => connection.stop()); };
    }, [revision]);
    useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 500); return () => window.clearInterval(timer); }, []);
    return { poses, checkpoints, syncVersion, telemetry, odometry, connected, serverNow: now + clockOffset };
}
