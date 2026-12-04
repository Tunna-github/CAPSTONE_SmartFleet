import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useAuth } from "../context/AuthContext";
import { useWarehouseMap } from "../context/WarehouseMapContext";
import { WarehouseGrid } from "../components/WarehouseGrid";
import { PageHeader } from "../components/SharedUI";
import CrossingRecoveryControls from "../components/CrossingRecoveryControls";
import {
  clearNavigationIntersection,
  getNavigationIntersections,
  navigationErrorMessage,
  simulateNavigationScan,
  type IntersectionTraffic,
} from "../api/modules/navigation";

const buttonStyle = {
  border: "1px solid var(--border-medium)",
  background: "var(--surface-3)",
  color: "var(--text-primary)",
};

function dateLabel(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString("en-GB") : value;
}

export default function NavigationTrafficPage() {
  const { role } = useAuth();
  const { warehouseLayout, links, directedLinks, mapRevision, mapLoading, mapError, reloadMap } = useWarehouseMap();
  const [traffic, setTraffic] = useState<IntersectionTraffic[]>([]);
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [robotCode, setRobotCode] = useState("R01");
  const [currentId, setCurrentId] = useState("1");
  const [nextId, setNextId] = useState("4");
  const [simBusy, setSimBusy] = useState(false);
  const [simResult, setSimResult] = useState<string | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<IntersectionTraffic | null>(null);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const [clearResult, setClearResult] = useState<string | null>(null);

  const refreshTraffic = useCallback(async () => {
    try {
      const list = await getNavigationIntersections();
      setTraffic(list);
      setUpdatedAt(new Date());
      setTrafficError(null);
    } catch (err) {
      setTrafficError(navigationErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void refreshTraffic();
    // Live Backend polling; no simulated robot animation and no fake data.
    const timer = window.setInterval(() => void refreshTraffic(), 3000);
    return () => window.clearInterval(timer);
  }, [refreshTraffic]);

  const qrMarkers = useMemo(() => warehouseLayout.flatMap(row => row)
    .filter(c => c.type === "qr" && c.arucoId !== undefined)
    .map(c => ({ label: c.label ?? `QR${c.arucoId}`, id: c.arucoId! }))
    .sort((a, b) => a.id - b.id), [warehouseLayout]);

  const approachingTotal = traffic.reduce((n, x) => n + x.approachingCount, 0);
  const insideTotal = traffic.reduce((n, x) => n + x.insideCount, 0);
  const waitingTotal = traffic.reduce((n, x) => n + x.waitingCount, 0);

  const onClear = async (event: FormEvent<HTMLFormElement>, current: IntersectionTraffic) => {
    event.preventDefault();
    const token = inspection?.clearanceToken;
    if (role !== "admin" || clearing || !confirmed || reason.trim().length < 10 ||
        !token || token !== current.clearanceToken || trafficError || mapError || mapLoading) return;
    setClearing(true);
    setClearError(null);
    try {
      await clearNavigationIntersection(current.intersectionArUcoId, token, reason.trim());
      setInspection(null);
      setClearResult(`Crossing QR${current.intersectionArUcoId} cleared. Waiting robots must request permission again.`);
    } catch (error) {
      setClearError(navigationErrorMessage(error));
    } finally {
      await refreshTraffic();
      setClearing(false);
    }
  };

  const onSimulate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSimError(null);
    setSimResult(null);
    const from = Number(currentId);
    const to = Number(nextId);
    if (!robotCode.trim() || !Number.isInteger(from) || !Number.isInteger(to) || from === to) {
      setSimError("Enter a robot code and two different numeric ArUco IDs.");
      return;
    }
    setSimBusy(true);
    try {
      await simulateNavigationScan(robotCode, from, to);
      await refreshTraffic();
      setSimResult(`${robotCode.trim()} previewed QR${from} -> QR${to}. Live traffic and robot commands were unchanged.`);
    } catch (error) {
      setSimError(navigationErrorMessage(error));
    } finally {
      setSimBusy(false);
    }
  };

  return (
    <div className="h-full overflow-auto p-6 space-y-5" style={{ color: "var(--text-primary)" }}>
      <PageHeader title="Intersection Traffic" sub="See which robots are waiting to cross, who has permission to enter, and which crossings need attention." />

      <div className="flex flex-wrap gap-2 items-center">
        <span className="text-xs" style={{ color: "var(--text-faint)" }}>
          Map revision {mapRevision ?? "not loaded"} {mapLoading ? "· loading..." : ""}
        </span>
        <button className="rounded-lg px-3 py-2 text-xs font-semibold" style={buttonStyle}
          onClick={() => void refreshTraffic()}>Refresh traffic</button>
        <button className="rounded-lg px-3 py-2 text-xs font-semibold" style={buttonStyle}
          onClick={() => void reloadMap().catch(() => {})}>Refresh layout</button>
        {updatedAt && <span className="text-xs" style={{ color: "var(--text-faint)" }}>
          Updated at {updatedAt.toLocaleTimeString("en-GB")} · updates every 3 seconds
        </span>}
      </div>

      {(trafficError || mapError) && (
        <div role="alert" className="rounded-xl border px-4 py-3 text-sm"
          style={{ borderColor: "#ef4444", color: "#f87171", background: "var(--surface-2)" }}>
          {trafficError && <p>Traffic update failed. {trafficError}</p>}
          {mapError && <p>Map unavailable. {mapError}</p>}
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          ["Monitored crossings", traffic.length, "QR checkpoints that coordinate robot traffic."],
          ["Approaching", approachingTotal, "Robots reporting an approach, including those waiting."],
          ["Waiting for permission", waitingTotal, "Robots queued for permission to enter."],
          ["Inside a crossing", insideTotal, "Robots that have entered and have yet to report an exit."],
        ].map(([label, value, description]) => (
          <div key={label} className="rounded-xl border p-4" style={{ background: "var(--surface-2)", borderColor: "var(--border-subtle)" }}>
            <div className="text-xs" style={{ color: "var(--text-faint)" }}>{label}</div>
            <div className="text-2xl font-bold mt-1">{updatedAt ? value : "—"}</div>
            <p className="mt-1 text-xs" style={{ color: "var(--text-muted)" }}>{description}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.5fr)_minmax(310px,1fr)] gap-4">
        <section className="rounded-xl border overflow-hidden" style={{ background: "var(--surface-2)", borderColor: "var(--border-subtle)" }}>
          <div className="px-4 py-3 font-semibold text-sm">Warehouse checkpoints</div>
          <div style={{ height: "clamp(290px, 42vh, 450px)" }}>
            <WarehouseGrid focusQrNetwork robots={[]} animateRobots={false} grid={warehouseLayout} links={links} directedLinks={directedLinks} />
          </div>
          <div className="px-4 py-3 text-xs" style={{ color: "var(--text-faint)" }}>
            Match the QR number on the map to its entry in Crossing activity. Lines connect neighboring checkpoints.
          </div>
        </section>
        <section className="rounded-xl border p-4 space-y-3" style={{ background: "var(--surface-2)", borderColor: "var(--border-subtle)" }}>
          <div className="font-semibold text-sm">Crossing activity</div>
          {clearResult && <p role="status" className="text-sm">{clearResult}</p>}
          {!updatedAt && !trafficError && <p role="status">Loading crossing activity…</p>}
          {updatedAt && !trafficError && traffic.length === 0 && <p className="text-sm" style={{ color: "var(--text-faint)" }}>
            No crossings configured on this map. An administrator can mark checkpoints as intersections in Warehouse Maps.
          </p>}
          {traffic.map(item => (
            <div key={item.intersectionArUcoId} className="rounded-lg border p-3 space-y-2" style={{ borderColor: "var(--border-medium)" }}>
              <div className="flex flex-wrap gap-2 justify-between items-center">
                <strong>Crossing QR{item.intersectionArUcoId}</strong>
                <span className="text-xs" style={{ color: item.blockedPendingPhysicalClearance ? "#f87171" : "var(--text-faint)" }}>
                  {item.blockedPendingPhysicalClearance ? "Blocked · physical inspection required" : item.activeRobotCode ? (item.activeRobotEntered ? `${item.activeRobotCode} is inside` : `${item.activeRobotCode} may enter`) : "No robot has permission to enter"}
                </span>
              </div>
              <div className="text-xs" style={{ color: "var(--text-muted)" }}>
                Approaching: {item.approachingCount} · Waiting: {item.waitingCount} · Inside: {item.insideCount}
              </div>
              {item.approachingRobots.map(robot => (
                <div key={robot.robotCode} className="rounded-md p-2 text-xs" style={{ background: "var(--surface-3)" }}>
                  <strong>{robot.robotCode}</strong> · QR{robot.currentArUcoId} → QR{robot.nextArUcoId}
                  <span className="ml-2" style={{ color: robot.phase === "WAITING" ? "#fbbf24" : "#34d399" }}>{robot.phase === "WAITING" ? "Waiting for permission" : "Cleared to enter"}</span>
                  <div className="mt-1" style={{ color: "var(--text-faint)" }}>Last report: {dateLabel(robot.lastReportedAtUtc)}</div>
                </div>
              ))}
              {item.approachingRobots.length === 0 && <p className="text-xs" style={{ color: "var(--text-faint)" }}>No robots are currently reporting an approach.</p>}
              <details className="border-t border-[var(--border-subtle)] pt-2 text-xs" open={traffic.length === 1 || undefined}>
                <summary className="cursor-pointer font-semibold">Passage history ({item.history?.length ?? 0})</summary>
                <p className="sf-muted my-2">Grants follow round-robin order among eligible robots. EXIT records a confirmed checkpoint beyond the crossing.</p>
                {item.history?.length ? <ol className="max-h-48 overflow-auto space-y-1" aria-label={"Passage history for QR" + item.intersectionArUcoId}>
                  {[...item.history].reverse().map(event => <li key={event.grantId + event.event} className="flex flex-wrap gap-x-2">
                    <time dateTime={event.recordedAtUtc}>{dateLabel(event.recordedAtUtc)}</time>
                    <strong>{event.event} · {event.robotCode}</strong>
                    {event.checkpointArUcoId != null && <span className="sf-muted">
                      {event.event === "GRANT" ? "From" : event.event === "EXIT" ? "Exited toward" : "At"} QR{event.checkpointArUcoId}
                    </span>}
                  </li>)}
                </ol> : <p className="sf-muted">No passages recorded yet.</p>}
              </details>
              <CrossingRecoveryControls crossing={item} role={role}
                unavailable={!!trafficError || !!mapError || mapLoading} onChange={refreshTraffic} />
              {role === "admin" && inspection?.intersectionArUcoId === item.intersectionArUcoId ? (
                <form onSubmit={event => void onClear(event, item)} className="space-y-3 rounded-lg border p-3 text-sm">
                  <h3 className="font-semibold">Physical Clear · QR{item.intersectionArUcoId}</h3>
                  <p className="sf-muted">Release the crossing after on-site inspection. A robot paused by an operator still needs Resume.</p>
                  {inspection.clearanceToken !== item.clearanceToken && (
                    <p role="alert">Crossing ownership changed. Close this form and inspect the crossing again.</p>
                  )}
                  <label className="block">
                    Inspection reason
                    <input className="sf-input mt-1 w-full" required minLength={10} maxLength={500}
                      disabled={clearing} value={reason} onChange={event => setReason(event.target.value)} />
                  </label>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" required checked={confirmed} disabled={clearing}
                      onChange={event => setConfirmed(event.target.checked)} />
                    I confirmed the affected robots are stopped and the crossing and exits are clear.
                  </label>
                  {clearError && <p role="alert" className="text-red-500">{clearError}</p>}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="sf-button" disabled={clearing}
                      onClick={() => setInspection(null)}>Close</button>
                    <button type="submit" className="sf-button sf-button-primary"
                      disabled={clearing || !confirmed || reason.trim().length < 10 || !!trafficError ||
                        !!mapError || mapLoading || inspection.clearanceToken !== item.clearanceToken}>
                      {clearing ? "Clearing…" : "Clear after inspection"}
                    </button>
                  </div>
                </form>
              ) : role === "admin" && item.clearanceToken && !item.heldRobotCode && !item.recovery && (
                <button type="button" className="sf-button" disabled={clearing || !!trafficError || !!mapError || mapLoading}
                  onClick={() => {
                    setInspection(item);
                    setReason("");
                    setConfirmed(false);
                    setClearResult(null);
                    setClearError(null);
                  }}>Physical Clear</button>
              )}
            </div>
          ))}
        </section>
      </div>

      {role === "admin" && (
        <details className="rounded-xl border p-4 space-y-3" style={{ background: "var(--surface-2)", borderColor: "var(--border-subtle)" }}>
          <summary className="cursor-pointer font-semibold text-sm">Preview a checkpoint scan · development only</summary>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            On a development server, choose a registered active robot and two connected QR checkpoints to preview a scan. The preview runs separately from live traffic.
          </p>
          <form onSubmit={(event) => void onSimulate(event)} className="flex flex-wrap gap-3 items-end">
            <label className="text-xs flex flex-col gap-1">Robot code
              <input className="rounded-lg border px-3 py-2 min-w-28" style={buttonStyle}
                value={robotCode} onChange={event => setRobotCode(event.target.value)} placeholder="R01" />
            </label>
            <label className="text-xs flex flex-col gap-1">Starting checkpoint
              <select className="rounded-lg border px-3 py-2" style={buttonStyle}
                value={currentId} onChange={event => setCurrentId(event.target.value)}>
                {!qrMarkers.some(q => String(q.id) === currentId) && <option value={currentId}>{currentId} (not on map)</option>}
                {qrMarkers.map(q => <option key={q.id} value={q.id}>{q.label} (ID {q.id})</option>)}
              </select>
            </label>
            <label className="text-xs flex flex-col gap-1">Next checkpoint
              <select className="rounded-lg border px-3 py-2" style={buttonStyle}
                value={nextId} onChange={event => setNextId(event.target.value)}>
                {!qrMarkers.some(q => String(q.id) === nextId) && <option value={nextId}>{nextId} (not on map)</option>}
                {qrMarkers.map(q => <option key={q.id} value={q.id}>{q.label} (ID {q.id})</option>)}
              </select>
            </label>
            <button disabled={simBusy} type="submit" className="px-4 py-2 rounded-lg font-semibold text-xs disabled:opacity-50"
              style={{ background: "#0d9488", color: "white" }}>
              {simBusy ? "Simulating..." : "Preview scan"}
            </button>
          </form>
          {simError && <p role="alert" className="text-xs" style={{ color: "#f87171" }}>{simError}</p>}
          {simResult && <p role="status" className="text-xs" style={{ color: "#34d399" }}>{simResult}</p>}
        </details>
      )}
    </div>
  );
}
