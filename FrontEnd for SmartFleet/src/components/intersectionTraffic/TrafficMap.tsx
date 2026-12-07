import { useMemo } from "react";
import type { Catalog } from "../../api/modules/catalog";
import type { IntersectionTraffic } from "../../api/modules/navigation";
import type { WarehouseLayout } from "../WarehouseGrid";

export const qr = (id: number) => `QR${id}`;
export function trafficState(item?: IntersectionTraffic) {
    if (!item) return "Unavailable";
    if (item.blockedPendingPhysicalClearance) return "Blocked";
    if (!item.activeRobotCode) return "Clear";
    return item.activeRobotEntered ? "Occupied" : "Reserved";
}

export function useTrafficTopology(layout: WarehouseLayout, links: [string, string][], directed: boolean, catalog: Catalog | null) {
    return useMemo(() => {
        const stationNames = new Map(catalog?.stations.filter(s => s.warehouseId === catalog.navigationWarehouseId)
            .map(s => [s.arucoId, s.name]));
        const points = layout.flatMap((row, y) => row.flatMap((c, x) => c.type === "qr" && c.arucoId != null
            ? [{ id: c.arucoId, x: x * 60, y: y * 60, name: c.displayName?.trim() || stationNames.get(c.arucoId), label: c.label, intersection: !!c.isIntersection }] : []));
        const byLabel = new Map(points.map(point => [point.label?.toLowerCase(), point]));
        const incoming = new Map<number, Set<number>>();
        const add = (from: number, to: number) => {
            const neighbors = incoming.get(to) ?? new Set<number>();
            neighbors.add(from);
            incoming.set(to, neighbors);
        };
        const lanes = new Map<string, { from: typeof points[number]; to: typeof points[number]; reverse: boolean }>();
        for (const [a, b] of links) {
            const from = byLabel.get(a.toLowerCase()), to = byLabel.get(b.toLowerCase());
            if (!from || !to || from.id === to.id || (from.x !== to.x && from.y !== to.y)) continue;
            add(from.id, to.id);
            if (!directed) add(to.id, from.id);
            const pair = [from.id, to.id].sort((x, y) => x - y).join("-");
            const lane = lanes.get(pair);
            if (!lane) lanes.set(pair, { from, to, reverse: !directed });
            else if (lane.from.id !== from.id) lane.reverse = true;
        }
        return { points, lanes: [...lanes.values()], incoming };
    }, [layout, links, directed, catalog]);
}

type Topology = ReturnType<typeof useTrafficTopology>;
export default function TrafficMap({ topology, traffic, selected, onSelect, mapReady }: {
    topology: Topology; traffic: IntersectionTraffic[]; selected: number | null; onSelect: (id: number) => void; mapReady: boolean;
}) {
    const { points, lanes, incoming } = topology;
    if (!mapReady || !points.length) return <p className="it-empty">{mapReady ? "No QR checkpoints on the saved layout." : "Waiting for the saved warehouse layout."}</p>;
    const xs = points.map(p => p.x), ys = points.map(p => p.y);
    const x = Math.min(...xs) - 56, y = Math.min(...ys) - 44;
    const arrows = (from: Topology["points"][number], to: Topology["points"][number], fraction: number, back = false) => {
        const angle = Math.atan2(to.y - from.y, to.x - from.x) * 180 / Math.PI + (back ? 180 : 0);
        return <path className="it-arrow" data-traffic-direction={`${qr(back ? to.id : from.id)} → ${qr(back ? from.id : to.id)}`}
            d="M-3 -3 L1 0 L-3 3" transform={`translate(${from.x + (to.x - from.x) * fraction} ${from.y + (to.y - from.y) * fraction}) rotate(${angle})`}/>;
    };
    const byCrossing = new Map(traffic.map(item => [item.intersectionArUcoId, item]));
    const detail = selected == null ? undefined : byCrossing.get(selected);
    const markers = new Map<number, string[]>();
    function mark(id: number, code: string) { markers.set(id, [...(markers.get(id) ?? []), code]); }
    for (const report of detail?.approachingRobots ?? []) mark(report.currentArUcoId, report.robotCode);
    if (detail?.activeRobotCode && detail.activeRobotEntered) mark(detail.intersectionArUcoId, detail.activeRobotCode);
    return <div className="it-canvas"><svg aria-label="Warehouse traffic map" viewBox={`${x} ${y} ${Math.max(...xs) - x + 56} ${Math.max(...ys) - y + 44}`} width="100%" height="100%">
        {lanes.map(({ from, to, reverse }) => {
            const highlighted = selected != null && ((to.id === selected && incoming.get(selected)?.has(from.id)) ||
                (from.id === selected && incoming.get(selected)?.has(to.id)));
            return <g key={`${from.id}-${to.id}`} data-traffic-lane data-approach={!!highlighted}>
                <line x1={from.x} y1={from.y} x2={to.x} y2={to.y}/>
                {arrows(from, to, reverse ? .41 : .5)}{reverse && arrows(from, to, .59, true)}
            </g>;
        })}
        {points.map(p => {
            const crossing = p.intersection || byCrossing.has(p.id);
            const state = crossing ? trafficState(byCrossing.get(p.id)) : undefined;
            const codes = markers.get(p.id) ?? [];
            return <g key={p.id} transform={`translate(${p.x} ${p.y})`} className="it-map-point" data-selected={selected === p.id}
                data-state={state?.toLowerCase()} role={crossing ? "button" : undefined} aria-label={crossing ? `Select crossing ${qr(p.id)}` : undefined}
                aria-pressed={crossing ? selected === p.id : undefined} tabIndex={crossing ? 0 : undefined}
                onClick={crossing ? () => onSelect(p.id) : undefined}
                onKeyDown={crossing ? event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(p.id); } } : undefined}>
                <title>{[qr(p.id), p.name, state, codes.join(", ")].filter(Boolean).join(" · ")}</title>
                <rect x="-10" y={crossing ? -22 : -7} width="20" height={crossing ? 30 : 14} rx="3" className="it-hit"/>
                {crossing && <circle r="12" className="it-map-ring"/>}
                <rect x="-6.5" y="-6.5" width="13" height="13" rx={crossing ? 2 : 4} className="it-map-node"/>
                <text y="-12" className="it-map-qr">{qr(p.id)}</text>
                {p.name && <text y="-23">{p.name.length > 19 ? p.name.slice(0, 18) + "…" : p.name}</text>}
                {codes.length > 0 && <g className="it-map-robots"><rect x="-20" y="12" width="40" height="13" rx="4"/>
                    <text y="21">{codes.length === 1 ? codes[0] : `${codes[0]} +${codes.length - 1}`}</text></g>}
            </g>;
        })}
    </svg></div>;
}
