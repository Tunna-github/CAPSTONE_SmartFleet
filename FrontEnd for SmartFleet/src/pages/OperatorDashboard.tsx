import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import { useData } from "../context/DataContext";
import { getRobots, type RobotInfo } from "../api/modules/robots";
import { LogEntry } from "../data/mockData";
import { PageHeader } from "../components/SharedUI";
import OperationalSummary from "../components/OperationalSummary";
import LiveFleetMap from "../components/LiveFleetMap";

function HeartbeatRow({ robots }: { robots: RobotInfo[] }) {
    if (robots.length === 0) {
        return (
            <div className="text-center py-4 text-[11px]" style={{ color: "var(--text-faint)" }}>
                No robots to display.
            </div>
        );
    }

    return (
        <div className="grid grid-cols-1 gap-2 min-[440px]:grid-cols-2 lg:grid-cols-4">
            {robots.map((rb) => {
                const online = rb.connectionStatus === "ONLINE";
                const battery = rb.batteryPercent ?? 0;
                const batColor = battery <= 15 ? "#ef4444" : battery <= 35 ? "#f59e0b" : "#22c55e";
                return (
                    <div
                        key={rb.robotId}
                        className="rounded-xl px-3 py-2.5 flex flex-col gap-1.5 relative overflow-hidden transition-colors"
                        style={{
                            background: online ? "var(--surface-2)" : "rgba(239,68,68,0.08)",
                            border: `1px solid ${online ? "var(--border-subtle)" : "rgba(239,68,68,0.25)"}`,
                        }}
                    >
                        {!online && (
                            <div
                                className="absolute inset-0 rounded-xl pointer-events-none"
                                style={{
                                    background: "repeating-linear-gradient(45deg,transparent,transparent 8px,rgba(239,68,68,0.03) 8px,rgba(239,68,68,0.03) 16px)",
                                }}
                            />
                        )}
                        <div className="flex items-center justify-between">
                            <span className="font-mono text-[11px] font-bold" style={{ color: "var(--text-primary)" }}>{rb.robotCode}</span>
                            <span className="flex items-center gap-1 text-[9px] font-mono" style={{ color: online ? "#22c55e" : "#ef4444" }}>
                                <span
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{ background: online ? "#22c55e" : "#ef4444", animation: online ? "pulse 2s infinite" : "none" }}
                                />
                                {online ? "Online" : "Offline"}
                            </span>
                        </div>
                        <div>
                            <div className="flex items-center justify-between mb-0.5">
                                <span className="text-[9px]" style={{ color: "var(--text-faint)" }}>Battery</span>
                                <span className="font-mono text-[10px] font-semibold" style={{ color: batColor }}>
                                    {rb.batteryPercent !== null ? `${rb.batteryPercent}%` : "N/A"}
                                </span>
                            </div>
                            <div className="h-1 rounded-full overflow-hidden" style={{ background: "var(--border-subtle)" }}>
                                <div className="h-full rounded-full transition-all" style={{ width: `${battery}%`, background: batColor }} />
                            </div>
                        </div>
                        <div className="text-xs break-words" style={{ color: "var(--text-dimmest)" }}>
                            {rb.operationalStatus} {rb.hasActiveAssignment ? "· ASSIGNED" : ""}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

function LogPanel({ logs }: { logs: LogEntry[] }) {
    const logColors: Record<string, { bg: string; text: string; dot: string }> = {
        ERROR: { bg: "rgba(239,68,68,0.08)", text: "#f87171", dot: "#ef4444" },
        WARN: { bg: "rgba(245,158,11,0.08)", text: "#fbbf24", dot: "#f59e0b" },
        INFO: { bg: "rgba(99,102,241,0.06)", text: "#818cf8", dot: "#6366f1" },
        SUCCESS: { bg: "rgba(34,197,94,0.08)", text: "#4ade80", dot: "#22c55e" },
    };

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <div className="shrink-0 px-1 pb-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                    {Object.entries(logColors).map(([lvl, c]) => (
                        <span key={lvl} className="flex items-center gap-1 text-[10px] font-mono" style={{ color: c.text }}>
                            <span className="w-1.5 h-1.5 rounded-full" style={{ background: c.dot }} />{lvl}
                        </span>
                    ))}

                </div>
            </div>
            <div className="flex-1 overflow-y-auto space-y-1 pr-1">
                {logs.map((log) => {
                    const c = logColors[log.level];
                    return (
                        <div key={log.id} className="rounded-lg px-3 py-2 text-[11px] transition-all" style={{ background: c.bg, border: `1px solid ${c.dot}18` }}>
                            <div className="flex items-center gap-2 mb-0.5">
                                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: c.dot }} />
                                <span className="font-mono font-semibold" style={{ color: c.text }}>{log.level}</span>
                                <span className="font-mono" style={{ color: "var(--text-faint)" }}>{log.robot}</span>
                                <span className="ml-auto font-mono text-[9px]" style={{ color: "var(--text-faint)" }}>{log.time}</span>
                            </div>
                            <p className="leading-snug pl-3.5" style={{ color: "var(--text-muted)" }}>{log.message}</p>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export function OperatorDashboard() {
    const { logs, refreshTasks } = useData();
    const [dbRobots, setDbRobots] = useState<RobotInfo[]>([]);
    const [fleetError, setFleetError] = useState(false);

    const loadBackendRobots = useCallback(async () => {
        try {
            const data = await getRobots();
            setDbRobots(data);
            setFleetError(false);
        } catch {
            setFleetError(true);
        }
    }, []);

    // Fetch real robots on mount and poll every 5 seconds
    useEffect(() => {
        void loadBackendRobots();
        const interval = setInterval(() => {
            void loadBackendRobots();
        }, 5000);
        return () => clearInterval(interval);
    }, [loadBackendRobots]);

    useEffect(() => {
        void refreshTasks().catch(() => {});
        const timer = window.setInterval(() => void refreshTasks().catch(() => {}), 5000);
        return () => window.clearInterval(timer);
    }, [refreshTasks]);

    const incidents = dbRobots.flatMap(robot => (robot.openIncidents ?? []).map(incident =>
        ({ ...incident, robotCode: robot.robotCode })));

    return <div className="sf-overview h-full min-w-0 overflow-y-auto">
        <PageHeader title="Real-time Fleet Dashboard" sub="Task queue, robot locations and open incidents">
            <Link to="/dashboard/tasks" className="sf-button sf-button-primary">Transport tasks</Link>
            <Link to="/simulation" className="sf-button">Tracking &amp; handover</Link>
            <Link to="/dashboard/navigation" className="sf-button">Intersection traffic</Link>
        </PageHeader>
        <OperationalSummary />
        <div className="sf-overview-grid grid min-w-0 items-start gap-4 px-3 pb-6 sm:px-6">
            <div className="grid min-w-0 gap-4">
                <section className="sf-card min-w-0 overflow-hidden" aria-labelledby="dashboard-map">
                    <h2 id="dashboard-map" className="border-b border-[var(--border-subtle)] p-4 text-base font-semibold">Warehouse map</h2>
                    <div className="sf-overview-map"><LiveFleetMap robots={dbRobots} showRobotStatus={false} /></div>
                </section>
                <section className="sf-card min-w-0 space-y-3 p-4" aria-labelledby="dashboard-robots">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 id="dashboard-robots" className="text-base font-semibold">Robot status</h2>
                        <Link className="sf-button" to="/dashboard/robots">Fleet Status</Link>
                    </div>
                    {fleetError && <p role="alert" className="sf-notice sf-notice-danger">Could not refresh fleet status.</p>}
                    <HeartbeatRow robots={dbRobots} />
                </section>
            </div>
            <div className="grid min-w-0 gap-4">
                <section className="sf-card min-w-0 space-y-3 p-4" aria-labelledby="dashboard-incidents">
                    <h2 id="dashboard-incidents" className="text-base font-semibold">Open robot incidents <span className="sf-count">{incidents.length}</span></h2>
                    {incidents.length ? <ul className="space-y-2">{incidents.map(incident =>
                        <li key={incident.incidentId} className="sf-notice sf-notice-danger break-words">
                            <strong>{incident.robotCode} · {incident.incidentType.replace(/_/g, " ")}</strong>
                            <p>{incident.description}</p>
                        </li>)}</ul> : <p className="text-sm sf-muted">No unresolved robot incidents.</p>}
                </section>
                <section className="sf-card min-w-0 space-y-3 p-4" aria-labelledby="dashboard-actions">
                    <h2 id="dashboard-actions" className="text-base font-semibold">Recent actions in this session</h2>
                    {logs.length ? <LogPanel logs={logs} /> : <p className="text-sm sf-muted">No actions recorded in this session.</p>}
                </section>
            </div>
        </div>
    </div>;
}
