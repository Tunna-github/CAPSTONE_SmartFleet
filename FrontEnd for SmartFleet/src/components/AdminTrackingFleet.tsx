import { useState } from "react";
import type { RobotInfo } from "../api/modules/robots";
import type { TrackingMission } from "../hooks/useMissionWorkspace";
import { needsTransfer } from "./MissionOperationsPanel";

const pageSize = 8;
const batteryFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

export default function AdminTrackingFleet({ robots, missions, fleetLoaded, fleetError, fresh, selectedRobot, onSelectRobot }: {
    robots: RobotInfo[];
    missions: TrackingMission[];
    fleetLoaded: boolean;
    fleetError: string;
    fresh: boolean;
    selectedRobot: string;
    onSelectRobot: (robotCode: string) => void;
}) {
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState("all");
    const [page, setPage] = useState(1);
    const search = query.trim().toLowerCase();
    const activeByRobot = new Map(missions.map(mission => [mission.robotCode, mission] as const));
    const rows = robots.filter(robot => {
        if (![robot.robotCode, robot.model].some(value => value?.toLowerCase().includes(search))) return false;
        if (!fresh || filter === "all") return true;
        const mission = activeByRobot.get(robot.robotCode);
        return mission && (filter === "active" || needsTransfer(mission));
    });
    const lastPage = Math.max(1, Math.ceil(rows.length / pageSize));
    const currentPage = Math.min(page, lastPage);
    const start = (currentPage - 1) * pageSize;
    const visibleRows = rows.slice(start, start + pageSize);

    return <section className="sf-card admin-tracking-fleet" aria-labelledby="tracking-fleet-title">
        <div className="admin-tracking-section-heading">
            <div>
                <h2 id="tracking-fleet-title">Fleet status</h2>
                <p className="sf-muted text-xs mt-1">Select a robot to view its route and handover.</p>
            </div>
            <div className="admin-tracking-filters">
                <input type="search" className="sf-input" aria-label="Search robots" placeholder="Search by robot or model" value={query}
                    onChange={event => { setQuery(event.target.value); setPage(1); }} />
                <select className="sf-input" aria-label="Filter by mission" disabled={!fresh} value={fresh ? filter : "all"}
                    onChange={event => { setFilter(event.target.value); setPage(1); }}>
                    <option value="all">All robots</option>
                    <option value="active">Active mission</option>
                    <option value="transfer">Awaiting handover</option>
                </select>
            </div>
        </div>
        {selectedRobot && <div className="admin-tracking-selection">
            <span>Tracking <strong>{selectedRobot}</strong></span>
            <a href="#tracking-handover">View handover</a>
            <button type="button" className="sf-button" onClick={() => onSelectRobot("")}>Clear selection</button>
        </div>}
        {fleetError && <p className="sf-notice sf-notice-danger mx-4 mb-3" role="alert">{fleetError}</p>}
        {visibleRows.length > 0 ? <div className="admin-tracking-table" tabIndex={0} role="region" aria-label="Robot status table">
            <table>
                <thead><tr>
                    <th scope="col">Robot</th><th scope="col">Connection</th><th scope="col">Operation</th>
                    <th scope="col">Battery</th><th scope="col">Mission</th>
                </tr></thead>
                <tbody>{visibleRows.map(robot => {
                    const mission = activeByRobot.get(robot.robotCode);
                    return <tr key={robot.robotId} data-selected={selectedRobot === robot.robotCode}>
                        <th scope="row"><button type="button" className="admin-tracking-robot" aria-pressed={selectedRobot === robot.robotCode}
                            onClick={() => onSelectRobot(robot.robotCode)}>{robot.robotCode}
                            {robot.model && <span className="sf-muted">{robot.model}</span>}
                        </button></th>
                        <td><i aria-hidden="true" className={robot.connectionStatus === "ONLINE" ? "status-dot online" : "status-dot"} />
                            <span className="capitalize">{robot.connectionStatus?.toLowerCase() || "Unknown"}</span></td>
                        <td className="capitalize">{robot.operationalStatus?.toLowerCase() || "Unknown"}</td>
                        <td className="tabular-nums">{robot.batteryPercent == null ? "Unknown" : batteryFormat.format(robot.batteryPercent) + "%"}</td>
                        <td>{!fresh ? "Unavailable" : mission ? <>
                            Task #{mission.taskId}{needsTransfer(mission) && <span className="sf-badge sf-badge-amber ml-2">
                                {mission.missionStatus === "AT_PICKUP" ? "Pickup pending" : "Delivery pending"}
                            </span>}
                        </> : "No active mission"}</td>
                    </tr>;
                })}</tbody>
            </table>
        </div> : <p className="sf-muted text-sm px-4 pb-4">
            {!fleetLoaded ? (fleetError ? "Robot list unavailable." : "Loading robots…") : robots.length ? "No robots match these filters." : "No registered robots."}
        </p>}
        {rows.length > 0 && <div className="admin-tracking-pagination">
            <span>{rows.length === 1 ? "1 robot" : `${start + 1}–${start + visibleRows.length} of ${rows.length} robots`}</span>
            {lastPage > 1 && <nav aria-label="Robot pages" className="flex gap-2">
                <button type="button" className="sf-button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>Previous</button>
                <button type="button" className="sf-button" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>Next</button>
            </nav>}
        </div>}
    </section>;
}
