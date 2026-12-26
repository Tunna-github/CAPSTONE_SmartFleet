import { memo, useMemo, useState } from "react";
import type { Catalog } from "../../api/modules/catalog";
import type { TrafficSnapshot } from "../../api/modules/navigation";
import type { RobotInfo } from "../../api/modules/robots";
import type { RobotPos } from "../../data/mockData";
import type { WarehouseLayout } from "../WarehouseGrid";

export interface DashboardLocation { checkpoint: number | null; kind: "live" | "stale" | "checkpoint" }
export interface DashboardMapOptions {
    catalog: Catalog | null;
    fleetFresh: boolean;
    onTraffic: (snapshot: TrafficSnapshot | null) => void;
    onLocations: (locations: Record<string, DashboardLocation>) => void;
}

type Point = { x: number; y: number };
type Marker = RobotPos & { positionKind: DashboardLocation["kind"] };
type Route = { robotId: string; color: string; points: Point[] };
const unit = 50;
const pixels = ({ x, y }: Point) => ({ x: x * unit, y: y * unit });
const qr = (id: number | null | undefined) => id == null ? "—" : `QR${id}`;

const warehouseV2Zones = [
    { label: "Inbound / Receiving", x: -.45, y: -.4, right: 8.45, bottom: 2.55, color: "var(--warehouse-inbound)" },
    { label: "Packing & Sorting", x: 8.55, y: -.4, right: 18.45, bottom: 2.55, color: "var(--warehouse-packing)" },
    { label: "Outbound / Shipping", x: 18.55, y: -.4, right: 27.45, bottom: 2.55, color: "var(--warehouse-outbound)" },
    ...[3, 7, 11].flatMap((row, band) => [0, 6, 13, 20].map((col, block) => ({
        label: `Storage ${String.fromCharCode(65 + band * 4 + block)}`,
        x: col + .4, y: row + .4, right: [6, 13, 20, 27][block] - .4, bottom: row + 3.6,
        color: "var(--warehouse-storage)", racks: true,
    }))),
    { label: "Robot Staging / Parking", x: -.45, y: 15.45, right: 19.4, bottom: 17.55, color: "var(--warehouse-parking)" },
    { label: "Charging", x: 19.45, y: 15.45, right: 22.55, bottom: 17.55, color: "var(--warehouse-outbound)" },
    { label: "Service", x: 22.6, y: 15.45, right: 27.45, bottom: 17.55, color: "var(--warehouse-service)" },
];

function WarehouseV2Floor() {
    return <g pointerEvents="none">
        <rect x="-31" y="-29" width="1412" height="913" rx="14" className="ops-warehouse-floor" />
        {warehouseV2Zones.map(zone => {
            const width = (zone.right - zone.x) * unit;
            const height = (zone.bottom - zone.y) * unit;
            const labelY = zone.racks ? height / 2 + 1 : zone.y < 3 ? 19 : height - 9;
            return <g key={zone.label} transform={`translate(${zone.x * unit},${zone.y * unit})`}>
                <rect width={width} height={height} rx="7" fill={zone.color} className="ops-warehouse-zone" />
                {zone.racks && [9, height - 33].map(row => <g key={row} data-storage-racks>
                    <rect x="8" y={row} width={width - 16} height="24" rx="4" className="ops-warehouse-shelf" />
                    {Array.from({ length: 5 }, (_, index) => {
                        const slotWidth = (width - 26) / 5;
                        return <rect key={index} x={15 + index * slotWidth} y={row + 4}
                            width={slotWidth - 8} height="16" rx="2" className="ops-warehouse-bin" />;
                    })}
                </g>)}
                <text x={width / 2} y={labelY} className="ops-warehouse-zone-label">{zone.label}</text>
            </g>;
        })}
    </g>;
}

export default memo(function DashboardMap({ grid, links, directed, showDirections, scale, pan, markers, robots, missions, routes, traffic, selected, onSelect, catalog, fleetFresh, compactLabels = false }: {
    grid: WarehouseLayout; links: [string, string][]; directed: boolean; showDirections: boolean; scale: number; pan: Point;
    markers: Marker[]; robots: RobotInfo[]; missions: { robotCode: string; missionStatus: string; taskId: number; missionId: number }[];
    routes: Route[]; traffic: TrafficSnapshot | null; selected: string; onSelect: (code: string) => void;
    catalog: Catalog | null; fleetFresh: boolean; compactLabels?: boolean;
}) {
    const [inspected, setInspected] = useState<number | null>(null);
    const { nodes, edges, byId } = useMemo(() => {
        const nodes = grid.flatMap((row, y) => row.flatMap((cell, x) =>
            cell.type === "qr" && cell.arucoId != null ? [{ ...pixels({ x, y }), id: cell.arucoId, cell }] : []));
        const byId = new Map(nodes.map(node => [node.id, node]));
        const byLabel = new Map(nodes.map(node => [node.cell.label?.toLowerCase(), node]));
        const edges = new Map<string, { from: typeof nodes[number]; to: typeof nodes[number]; forward: boolean; reverse: boolean }>();
        for (const [a, b] of links) {
            const from = byLabel.get(a.toLowerCase()), to = byLabel.get(b.toLowerCase());
            if (!from || !to || from.id === to.id || from.x !== to.x && from.y !== to.y) continue;
            const key = [from.id, to.id].sort((i, j) => i - j).join("-");
            const edge = edges.get(key);
            if (!edge) edges.set(key, { from, to, forward: true, reverse: !directed });
            else if (edge.from.id !== from.id) edge.reverse = true;
        }
        return { nodes, edges: [...edges.values()], byId };
    }, [grid, links, directed]);
    const stationById = useMemo(() => new Map(catalog?.stations
        .filter(s => s.warehouseId === catalog.navigationWarehouseId && s.arucoId != null)
        .map(s => [s.arucoId, s])), [catalog]);
    if (!nodes.length) return <p className="ops-empty">No QR checkpoints on the saved map.</p>;
    const warehouseV2 = grid[11]?.[13]?.displayName === "Warehouse V2 · Central crossing";
    const mapPoints = [...nodes, ...(warehouseV2 ? [pixels({ x: 0, y: 0 }), pixels({ x: 27, y: 17 })] : []),
        ...markers.filter(m => m.positionKind === "live" &&
        m.x >= 0 && m.y >= 0 && m.y < grid.length && m.x < (grid[0]?.length ?? 0))
        .map(m => pixels({ x: Math.round(m.x), y: Math.round(m.y) }))];
    const minX = Math.min(...mapPoints.map(n => n.x)), maxX = Math.max(...mapPoints.map(n => n.x));
    const minY = Math.min(...mapPoints.map(n => n.y)), maxY = Math.max(...mapPoints.map(n => n.y));
    const width = maxX - minX + 118, height = maxY - minY + 100;
    const x = minX - 59, y = minY - 50;
    const cx = x + width / 2, cy = y + height / 2;
    const nodeDetail = inspected == null ? undefined : byId.get(inspected);
    const markerDetail = markers.find(r => r.id === selected);
    const robotDetail = robots.find(r => r.robotCode === selected);
    const missionDetail = missions.find(m => m.robotCode === selected);
    const stationName = (id: number) => byId.get(id)?.cell.displayName?.trim() || stationById.get(id)?.name;
    const waiting = new Set(traffic?.intersections.flatMap(i => i.waitingRobotCodes));
    const activeQr = new Set(traffic?.intersections.filter(i => i.activeRobotCode || i.waitingRobotCodes.length || i.blockedPendingPhysicalClearance).map(i => i.intersectionArUcoId));
    const blockedQr = new Set(traffic?.intersections.filter(i => i.blockedPendingPhysicalClearance).map(i => i.intersectionArUcoId));
    const denseMap = (compactLabels || warehouseV2) && nodes.length > 80 && scale < 2;
    const arrow = (from: Point, to: Point, fraction: number, direction: number) => {
        const angle = Math.atan2(to.y - from.y, to.x - from.x) * 180 / Math.PI + (direction < 0 ? 180 : 0);
        return <path className="ops-direction" d="M-3 -3 1 0-3 3" transform={`translate(${from.x + (to.x - from.x) * fraction},${from.y + (to.y - from.y) * fraction}) rotate(${angle})`}/>;
    };
    return <div className={warehouseV2 ? "ops-map-surface ops-warehouse-v2" : "ops-map-surface"}>
        <svg aria-label={warehouseV2 ? "Warehouse Layout V2 live robot map" : "Live QR robot map"} width="100%" height="100%" viewBox={`${x} ${y} ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
            <g transform={`translate(${cx + pan.x},${cy + pan.y}) scale(${scale}) translate(${-cx},${-cy})`}>
                {warehouseV2 && <WarehouseV2Floor />}
                {edges.map(({ from, to, forward, reverse }) => <g key={`${from.id}-${to.id}`} data-corridor
                    className={warehouseV2 && reverse ? "ops-warehouse-bay-link" : undefined}>
                    <line className="ops-lane" x1={from.x} y1={from.y} x2={to.x} y2={to.y}/>
                    {warehouseV2 && !reverse && <line className="ops-warehouse-centerline"
                        x1={from.x} y1={from.y} x2={to.x} y2={to.y}/>}
                    {showDirections && forward && (!warehouseV2 || !reverse) && arrow(from, to, reverse ? .41 : .5, 1)}
                    {showDirections && reverse && !warehouseV2 && arrow(from, to, .59, -1)}
                </g>)}
                {routes.map(route => <polyline key={route.robotId} className="ops-route" stroke={route.color} strokeDasharray="6 4"
                    points={route.points.map(point => [point.x * unit, point.y * unit].join(",")).join(" ")}><title>{route.robotId} planned route</title></polyline>)}
                {traffic?.corridors.map(hold => {
                    const from = byId.get(hold.fromArUcoId), to = byId.get(hold.toArUcoId);
                    return from && to && <line key={`${hold.robotCode}-${from.id}-${to.id}`} className="ops-reserved" aria-label={`${hold.robotCode} holds ${qr(from.id)} → ${qr(to.id)}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y}><title>{hold.robotCode} reserved {qr(from.id)} → {qr(to.id)}</title></line>;
                })}
                {nodes.map(node => {
                    const name = stationName(node.id);
                    const blocked = warehouseV2 && blockedQr.has(node.id);
                    const label = [qr(node.id), name, node.cell.isIntersection ? "Intersection" : node.cell.operationalRole?.toLowerCase(),
                        blocked ? "Blocked" : null].filter(Boolean).join(" · ");
                    const inspect = () => { setInspected(inspected === node.id ? null : node.id); onSelect(""); };
                    const showName = !compactLabels && !warehouseV2 && name && node.cell.operationalRole !== "NAVIGATION";
                    const dock = warehouseV2 && node.cell.operationalRole === "TRANSFER" && (node.y < 3 * unit || node.y > 15 * unit);
                    const subdued = warehouseV2 && !dock && !node.cell.isIntersection && node.cell.operationalRole !== "CHARGING";
                    const size = dock ? 16 : subdued ? 8 : 14;
                    return <g key={node.id} role="button" tabIndex={0} aria-label={label} aria-pressed={inspected === node.id}
                        transform={`translate(${node.x},${node.y})`} className="ops-checkpoint" onClick={inspect}
                        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); inspect(); } }}>
                        <title>{label}</title>
                        <rect className="ops-hit" x={showName ? -32 : -11} y={showName ? -32 : -22}
                            width={showName ? 64 : 22} height={showName ? 26 : 15}/>
                        {activeQr.has(node.id) && <circle r="17" className="ops-crossing-active"/>}
                        <rect x={-size / 2} y={-size / 2} width={size} height={size} rx={node.cell.isIntersection || dock || subdued ? 2 : 5}
                            className={node.cell.isIntersection ? "ops-junction" : dock ? "ops-warehouse-dock" : subdued ? "ops-warehouse-waypoint" : ""}
                            style={blocked ? { fill: "var(--ops-danger)" } :
                                warehouseV2 && node.cell.operationalRole === "CHARGING" ? { fill: "#34d399" } : undefined}/>
                        {blocked && <path className="ops-warehouse-blocked" d="M-4-4 4 4M4-4-4 4" />}
                        {(!denseMap || activeQr.has(node.id) || inspected === node.id) && <text className="ops-qr-label" y="-13">{qr(node.id)}</text>}
                        {showName && <text y="-25" className="ops-station-name">{name.length > 18 ? name.slice(0, 17) + "…" : name}</text>}
                    </g>;
                })}
                {markers.map(m => {
                    const robot = robots.find(r => r.robotCode === m.id);
                    const mission = missions.find(r => r.robotCode === m.id);
                    const online = fleetFresh && robot?.connectionStatus === "ONLINE";
                    const state = !online || m.positionKind === "stale" ? "stale" :
                        robot?.operationalStatus === "ERROR" ? "fault" : waiting.has(m.id) || mission?.missionStatus.startsWith("AT_") ? "waiting" :
                        mission?.missionStatus.startsWith("NAVIGATING") ? "active" : "idle";
                    const { x, y } = pixels(m);
                    const badgeWidth = Math.max(28, m.id.length * 5.7 + 15);
                    const choose = () => { setInspected(null); onSelect(selected === m.id ? "" : m.id); };
                    return <g key={m.odometryKey ? m.id + m.odometryKey : m.id}
                        className={m.odometryAnimate ? "ops-robot odometry-interpolate" : "ops-robot"}
                        data-state={state} data-online={online} data-position={m.positionKind} data-robot-code={m.id}
                        style={m.odometryKey ? { transform: `translate(${x}px, ${y}px)` } : undefined}
                        transform={m.odometryKey ? undefined : `translate(${x},${y})`} role="button" tabIndex={0} aria-pressed={selected === m.id}
                        aria-label={`${m.id} · ${fleetFresh ? robot?.connectionStatus ?? "Unknown" : "Fleet status unavailable"} · ${m.positionLabel}`} onClick={choose}
                        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(); } }}>
                        <title>{m.id} · {robot?.operationalStatus} · {m.positionLabel}{mission ? ` · Mission #${mission.missionId}` : ""}</title>
                        {m.positionKind === "checkpoint" && <circle r="12" className="ops-robot-checkpoint"/>}
                        <g transform={`rotate(${-(m.heading ?? 0)})`}>
                            <rect x="-7" y="-9" width="14" height="18" rx="4" className="ops-robot-body"/>
                            {m.heading != null && m.positionKind === "live" && <path d="M0 -13 -3 -9 3 -9Z"/>}
                            <path d="M-3 -2H3 M-3 2H3" className="ops-robot-chassis"/>
                        </g>
                        {(!warehouseV2 || !denseMap || selected === m.id) && <>
                            <rect x={-badgeWidth / 2} y="14" width={badgeWidth} height="14" rx="4" className="ops-robot-label"/>
                            {online && <circle cx={-badgeWidth / 2 + 6} cy="21" r="2" className="ops-robot-online"/>}
                            <text x={online ? 3 : 0} y="24">{m.id}</text>
                        </>}
                    </g>;
                })}
            </g>
        </svg>
        {nodeDetail && !selected && <p className="ops-map-inspect">{qr(nodeDetail.id)} · {stationName(nodeDetail.id) ?? (nodeDetail.cell.isIntersection ? "Intersection" : "Checkpoint")}
            {stationById.get(nodeDetail.id)?.isOccupied && " · Occupied or reserved"}</p>}
        {robotDetail && <p className="ops-map-inspect">{robotDetail.robotCode} · {fleetFresh ? robotDetail.connectionStatus : "Connectivity unavailable"} · {markerDetail?.positionLabel ?? "Position unavailable"}
            {missionDetail && ` · Task #${missionDetail.taskId}`}</p>}
    </div>;
});
