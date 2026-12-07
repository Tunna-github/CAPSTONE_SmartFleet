import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getRobots, type RobotInfo } from "../api/modules/robots";
import LiveFleetMap from "../components/LiveFleetMap";
import { PageHeader } from "../components/SharedUI";
import OperationalSummary from "../components/OperationalSummary";

const pageSize = 10;
const statusLabel = (value: string) => value?.toLowerCase().replace(/_/g, " ") || "unknown";

export function AdminDashboard() {
    const [robots, setRobots] = useState<RobotInfo[] | null>(null);
    const [error, setError] = useState(false);
    const [query, setQuery] = useState("");
    const [page, setPage] = useState(1);

    useEffect(() => {
        let disposed = false;
        let timer: number;
        async function refresh() {
            try {
                const data = await getRobots();
                if (!disposed) {
                    setRobots(data);
                    setError(false);
                }
            } catch {
                if (!disposed) setError(true);
            } finally {
                if (!disposed) timer = window.setTimeout(refresh, 5000);
            }
        }
        void refresh();
        return () => { disposed = true; window.clearTimeout(timer); };
    }, []);

    const search = query.trim().toLowerCase();
    const matches = (robots ?? []).filter(r => [r.robotCode, r.model].some(v => v?.toLowerCase().includes(search)));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    const current = Math.min(page, pages);
    const start = (current - 1) * pageSize;
    const visible = matches.slice(start, start + pageSize);

    return <div className="admin-overview h-full overflow-y-auto">
        <PageHeader title="Admin Dashboard" sub="Warehouse operations and fleet availability">
            <Link to="/simulation" className="sf-button sf-button-primary">Tracking &amp; handover</Link>
            <Link to="/admin/navigation" className="sf-button">Intersection traffic</Link>
            <Link to="/dashboard/robots" className="sf-button">Fleet Status</Link>
        </PageHeader>
        <OperationalSummary />
        <div className="grid items-start gap-5 px-4 pb-6 sm:px-6 min-[1600px]:grid-cols-[1.15fr_1fr]">
            <section aria-labelledby="warehouse-heading" className="sf-card min-w-0 overflow-hidden">
                <h2 id="warehouse-heading" className="border-b px-5 py-4 text-lg font-semibold">Warehouse map</h2>
                <div className="sf-overview-map"><LiveFleetMap robots={robots ?? []} showRobotStatus={false} /></div>
            </section>
            <section aria-labelledby="fleet-heading" className="sf-card min-w-0 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 p-5">
                    <h2 id="fleet-heading" className="text-lg font-semibold">Robot directory</h2>
                    <input type="search" aria-label="Search by robot or model" placeholder="Search by robot or model" className="sf-button max-w-full" value={query}
                        onChange={event => { setQuery(event.target.value); setPage(1); }} />
                </div>
                {error && <p role="alert" className="px-5 pb-3 text-sm">Fleet update failed. {robots ? "Showing the last available data." : "Retrying automatically."}</p>}
                <div className="overflow-x-auto">
                    <table aria-labelledby="fleet-heading" className="w-full min-w-[420px] text-left text-sm">
                        <thead className="bg-[var(--surface-2)] text-xs sf-muted"><tr>{["Robot", "Model", "Connection", "Operation", "Battery"].map(label => <th key={label} scope="col" className="px-3 py-3">{label}</th>)}</tr></thead>
                        <tbody>{visible.map(r => <tr key={r.robotId} className="border-t">
                            <td className="px-3 py-4 font-semibold">{r.robotCode}</td>
                            <td className="px-3 py-4">{r.model || "Unknown"}</td>
                            <td className="px-3 py-4"><span className="inline-flex items-center gap-2 capitalize"><i aria-hidden="true" className={r.connectionStatus === "ONLINE" ? "size-2 rounded-full bg-emerald-500" : "size-2 rounded-full bg-slate-400"} />{statusLabel(r.connectionStatus)}</span></td>
                            <td className="px-3 py-4 capitalize">{statusLabel(r.operationalStatus)}</td>
                            <td className="px-3 py-4 tabular-nums">{r.batteryPercent == null ? "Unknown" : r.batteryPercent + "%"}</td>
                        </tr>)}</tbody>
                    </table>
                </div>
                {!visible.length && <p className="p-5 sf-muted text-sm">{robots === null ? (error ? "Robot directory unavailable." : "Loading robots…") : robots.length ? "No robots match your search." : "No registered robots."}</p>}
                {matches.length > 0 && <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-xs sf-muted">
                    <span>{start + 1}–{start + visible.length} of {matches.length} robots</span>
                    {pages > 1 && <nav aria-label="Directory pages" className="flex gap-2">
                        <button className="sf-button" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
                        <button className="sf-button" disabled={current === pages} onClick={() => setPage(current + 1)}>Next</button>
                    </nav>}
                </div>}
            </section>
        </div>
    </div>;
}
