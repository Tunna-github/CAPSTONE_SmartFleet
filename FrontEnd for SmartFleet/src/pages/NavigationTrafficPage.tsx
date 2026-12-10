import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useAuth } from "../context/AuthContext";
import { useWarehouseMap } from "../context/WarehouseMapContext";
import { useCatalog } from "../api/modules/catalog";
import { getRobots, type RobotInfo } from "../api/modules/robots";
import TrafficMap, { qr, useTrafficTopology } from "../components/intersectionTraffic/TrafficMap";
import { CrossingDetail, PassageHistory, Rotation, WaitingQueue } from "../components/intersectionTraffic/TrafficDetails";
import "../components/intersectionTraffic/intersectionTraffic.css";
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

export default function NavigationTrafficPage() {
  const { role } = useAuth();
  const { warehouseLayout, links, directedLinks, mapRevision, mapLoading, mapError, reloadMap } = useWarehouseMap();
  const { catalog } = useCatalog();
  const topology = useTrafficTopology(warehouseLayout, links, directedLinks, catalog);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [snapshotRevision, setSnapshotRevision] = useState<number | null>(null);
  const latestRequest = useRef(0);
  const inFlight = useRef(false);
  const [traffic, setTraffic] = useState<IntersectionTraffic[]>([]);
  const [fleet, setFleet] = useState<RobotInfo[]>([]);
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [expired, setExpired] = useState(false);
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

  const refreshFleet = useCallback(() => getRobots().then(setFleet).catch(() => {}), []);
  useEffect(() => {
    void refreshFleet();
    const timer = window.setInterval(() => { if (!document.hidden) void refreshFleet(); }, 10000);
    return () => window.clearInterval(timer);
  }, [refreshFleet]);

  const refreshTraffic = useCallback(async () => {
    const request = ++latestRequest.current;
    inFlight.current = true;
    try {
      const list = await getNavigationIntersections();
      if (!Array.isArray(list)) throw new Error("Invalid intersection snapshot.");
      if (request !== latestRequest.current) return;
      setTraffic(list);
      setSnapshotRevision(mapRevision);
      setUpdatedAt(new Date());
      setExpired(false);
      setTrafficError(null);
    } catch (err) {
      if (request === latestRequest.current) setTrafficError(navigationErrorMessage(err));
    } finally {
      if (request === latestRequest.current) inFlight.current = false;
    }
  }, [mapRevision]);

  useEffect(() => {
    void refreshTraffic();
    const timer = window.setInterval(() => {
      if (!document.hidden && !inFlight.current) void refreshTraffic();
    }, 1000);
    return () => { latestRequest.current++; inFlight.current = false; window.clearInterval(timer); };
  }, [refreshTraffic]);
  useEffect(() => {
    if (!updatedAt) return;
    const timer = window.setTimeout(() => setExpired(true), 7000);
    return () => window.clearTimeout(timer);
  }, [updatedAt]);

  const qrMarkers = useMemo(() => warehouseLayout.flatMap(row => row)
    .filter(c => c.type === "qr" && c.arucoId !== undefined)
    .map(c => ({ label: c.label ?? `QR${c.arucoId}`, id: c.arucoId! }))
    .sort((a, b) => a.id - b.id), [warehouseLayout]);

  const hasCurrent = !!updatedAt && !trafficError && !expired && snapshotRevision === mapRevision;
  const liveTraffic = hasCurrent ? traffic : [];
  const onCurrentMap = snapshotRevision === mapRevision ? traffic : [];
  const availableIds = [...new Set([...onCurrentMap.map(item => item.intersectionArUcoId),
    ...topology.points.filter(point => point.intersection).map(point => point.id)])].sort((a, b) => a - b);
  const busiest = liveTraffic.reduce<IntersectionTraffic | undefined>((best, item) =>
    item.totalRelevantCount > (best?.totalRelevantCount ?? 0) ? item : best, undefined);
  let latestPassage: { crossingId: number; at: number } | undefined;
  for (const crossing of onCurrentMap) for (const event of crossing.history ?? []) {
    const at = Date.parse(event.recordedAtUtc);
    if (at > (latestPassage?.at ?? 0)) latestPassage = { crossingId: crossing.intersectionArUcoId, at };
  }
  const selected = selectedId != null && availableIds.includes(selectedId) ? selectedId :
    busiest?.intersectionArUcoId ?? latestPassage?.crossingId ?? availableIds[0] ?? null;
  const item = onCurrentMap.find(crossing => crossing.intersectionArUcoId === selected);
  const current = hasCurrent ? item : undefined;
  const sum = (key: "approachingCount" | "waitingCount" | "insideCount") => hasCurrent && liveTraffic.every(x => Number.isFinite(x[key]))
    ? liveTraffic.reduce((n, x) => n + x[key], 0) : null;
  const metrics = [
    ["Configured crossings", hasCurrent ? liveTraffic.length : null],
    ["Approaching", sum("approachingCount")],
    ["Waiting for permission", sum("waitingCount")],
    ["Inside a crossing", sum("insideCount")],
    ["Active reservations", hasCurrent ? liveTraffic.filter(x => x.activeRobotCode && !x.blockedPendingPhysicalClearance).length : null],
    ["Blocked crossings", hasCurrent ? liveTraffic.filter(x => x.blockedPendingPhysicalClearance).length : null],
  ] as const;

  const onClear = async (event: FormEvent<HTMLFormElement>, current: IntersectionTraffic) => {
    event.preventDefault();
    const token = inspection?.clearanceToken;
    if (role !== "admin" || clearing || !confirmed || reason.trim().length < 10 ||
        !token || token !== current.clearanceToken || !hasCurrent || mapError || mapLoading) return;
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

  const actions = item && <>
    <CrossingRecoveryControls key={item.intersectionArUcoId} crossing={item} role={role}
      unavailable={!hasCurrent || !!mapError || mapLoading} onChange={refreshTraffic} />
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
            disabled={clearing || !confirmed || reason.trim().length < 10 || !hasCurrent ||
              !!mapError || mapLoading || inspection.clearanceToken !== item.clearanceToken}>
            {clearing ? "Clearing…" : "Clear after inspection"}
          </button>
        </div>
      </form>
    ) : role === "admin" && item.clearanceToken && !item.heldRobotCode && !item.recovery && (
      <button type="button" className="sf-button" disabled={clearing || !hasCurrent || !!mapError || mapLoading}
        onClick={() => {
          setInspection(item);
          setReason("");
          setConfirmed(false);
          setClearResult(null);
          setClearError(null);
        }}>Physical Clear</button>
    )}
  </>;

  return (
    <main className="it-page">
      <header className="it-page-header">
        <div><h1>Intersection Traffic</h1><p>Map revision {mapRevision ?? "—"}</p></div>
        <div><button className="sf-button" onClick={() => { void refreshTraffic(); void refreshFleet(); }}>Refresh traffic</button>
          <button className="sf-button" onClick={() => void reloadMap().catch(() => {})}>Refresh layout</button></div>
      </header>
      {(trafficError || mapError || expired) && <div role="alert" className="it-warning">
        {trafficError && <p>Traffic update failed. {trafficError} {updatedAt && "Live permissions are unavailable; passage history shows the last snapshot."}</p>}
        {expired && !trafficError && <p>Traffic snapshot is stale. Waiting for fresh permissions.</p>}
        {mapError && <p>Map unavailable. {mapError}</p>}
      </div>}
      <dl className="it-kpis" aria-label="Traffic overview">{metrics.map(([name, count]) => <div key={name}>
        <dt title={name === "Approaching" ? "Includes waiting robots and permission holders that have not entered." : undefined}>{name}</dt><dd>{count ?? "—"}</dd>
      </div>)}</dl>
      <div className="it-workspace">
        <section className="it-panel" aria-labelledby="it-map">
          <header><h2 id="it-map">Warehouse Traffic Map</h2><span className="it-muted">{mapLoading ? "Loading layout" : hasCurrent ? "Live snapshot" : "Traffic unavailable"}</span></header>
          <TrafficMap topology={topology} traffic={liveTraffic} selected={selected} onSelect={setSelectedId}
            mapReady={mapRevision != null && !mapError} mapRevision={mapRevision}/>
          <div className="it-map-key"><span>Blue corridors · selected approaches</span><span>Solid robot · live position</span><span>Outlined robot · reported checkpoint</span></div>
        </section>
        <div className="it-side">
          <CrossingDetail crossing={current} ids={availableIds} selected={selected} onSelect={setSelectedId}
            incomingIds={selected == null ? [] : [...(topology.incoming.get(selected) ?? [])]} updatedAt={updatedAt}
            actions={(actions || clearResult) && <>{clearResult && <p role="status">{clearResult}</p>}{actions}</>}/>
          <Rotation key={selected} crossing={current} fleet={fleet}/>
        </div>
      </div>
      <div className="it-records"><WaitingQueue crossing={current}/><PassageHistory traffic={onCurrentMap} stale={!hasCurrent && !!updatedAt}/></div>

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
    </main>
  );
}
