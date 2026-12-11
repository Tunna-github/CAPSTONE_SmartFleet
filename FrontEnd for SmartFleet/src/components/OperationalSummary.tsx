import {Link} from "react-router-dom";
import {useAnalytics,vietnamDay} from "../api/modules/analytics";

export default function OperationalSummary() {
    const today=vietnamDay();const {report,error}=useAnalytics(`from=${today}&to=${today}`);
    const metrics=[['Robots online / registered',report?`${report.fleet.online} / ${report.fleet.registered}`:'—'],['Tasks waiting',report?.tasks.liveQueue??'—'],
        ['Tasks in progress',report?.tasks.liveExecuting??'—'],['Tasks completed today',report?.tasks.completedInPeriod??'—'],['Battery low / unavailable',report?`${report.fleet.lowBattery} / ${report.fleet.unknownBattery}`:'—'],['Open incidents',report?.maintenance.unresolvedIncidentsNow??'—']];
    return <section aria-label="Operational summary" className="shrink-0 px-3 py-4 space-y-2 sm:px-6">
        {error&&<p role="alert" className="text-red-500">Analytics unavailable: {error}{report?' — showing the last successful snapshot.':''}</p>}
        <div className="grid grid-cols-2 gap-2 md:grid-cols-3 min-[1580px]:grid-cols-6 sm:gap-3">{metrics.map(([label,value])=><div className="min-w-0 border rounded-xl p-3" style={{background:'var(--surface-2)'}} key={label}><p className="text-xs">{label}</p><p className="text-xl font-bold mt-2 tabular-nums sm:text-2xl">{value}</p></div>)}</div>
        <p className="text-xs">{report?`Updated ${new Date(report.window.generatedAt).toLocaleTimeString("en-GB")}`:'Loading database summary…'} · <Link className="underline" to="/dashboard/analytics">View analytics &amp; export reports</Link></p>
    </section>;
}
