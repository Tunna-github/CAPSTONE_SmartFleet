import { useEffect, useRef, useState } from "react";
import { tokenStorage } from "../api/client";

type DemoMap = { key: string; name: string };
type Status = { demo: boolean; activeKey: string; state: string; message: string; busy: boolean; maps: DemoMap[] };

const stage: Record<string, string> = { REQUESTED: "Request accepted", BACKING_UP: "Backing up the database",
  STOPPING: "Stopping robots", STARTING: "Starting the selected map", CONFIGURING: "Assigning stations",
  SUCCEEDED: "Map ready", FAILED: "Map change stopped" };

// Only the isolated 8096 demo serves /demo-map/ (through its host map manager); elsewhere this renders nothing.
export default function DemoMapSwitch() {
  const [status, setStatus] = useState<Status | null>(null);
  const [offline, setOffline] = useState(false);
  const [target, setTarget] = useState<DemoMap | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const response = await fetch("/demo-map/status", { cache: "no-store" });
        const type = response.headers.get("content-type") ?? "";
        if (!response.ok || !type.includes("application/json")) throw new Error("unavailable");
        const data = await response.json() as Status;
        if (active && data.demo) { setStatus(data); setOffline(false); }
      } catch { if (active) setOffline(true); }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  const [sawBusy, setSawBusy] = useState(false);
  const loadedKey = useRef<string | null>(null);
  useEffect(() => { if (started && status?.busy) setSawBusy(true); }, [started, status?.busy]);
  useEffect(() => {
    // The selected map has its own database and its own saved QR map, which this page holds in memory.
    // Reload whenever the active map differs from the one the page loaded with, even if the
    // change ended in FAILED after the new backend started, or was made from another tab.
    if (!status) return;
    loadedKey.current ??= status.activeKey;
    if (status.busy) return;
    if (status.activeKey !== loadedKey.current ||
        (sawBusy && status.state === "SUCCEEDED")) window.location.reload();
  }, [sawBusy, status]);

  if (!status) return null;
  const busy = status.busy || sending;

  async function submit() {
    if (!target) return;
    setSending(true); setError("");
    try {
      const response = await fetch("/demo-map/switch", { method: "POST", headers: {
        "Content-Type": "application/json", Authorization: `Bearer ${tokenStorage.get() ?? ""}` },
        body: JSON.stringify({ target: target.key }) });
      const body = await response.json().catch(() => ({})) as { message?: string };
      if (!response.ok) throw new Error(body.message || "The map change was rejected.");
      setTarget(null); setStarted(true);
    } catch (ex) { setError((ex as Error).message); }
    finally { setSending(false); }
  }

  return <section className="sf-card p-4" aria-label="Demo map selection">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="sf-eyebrow">DEMO MAP</p>
        <h2 className="text-base font-semibold">{status.maps.find(m => m.key === status.activeKey)?.name ?? status.activeKey}</h2>
        <p className="sf-muted text-sm mt-1">Each map keeps its own database. Map 1 runs R01/R02 with the MQTT app.py simulator; Map 2 runs R01/R02/R04/R05 in Webots 3D with four charging bays.</p>
      </div>
      <div className="flex flex-wrap gap-2">{status.maps.map(m => {
        const current = m.key === status.activeKey;
        return <button key={m.key} type="button" className={current ? "sf-button sf-button-primary" : "sf-button"}
          aria-pressed={current} disabled={current || busy || offline}
          onClick={() => { setTarget(m); setError(""); }}>{m.key === "map1" ? "Map 1" : "Map 2"}{current ? " · Active" : ""}</button>;
      })}</div>
    </div>
    {offline && <p className="sf-notice mt-3" role="status">The map manager is not responding. Start it with <code>python demo_stack.py manager</code>.</p>}
    {(status.busy || status.state === "FAILED") && <div className="sf-notice mt-3" role="status" aria-live="polite">
      <strong>{stage[status.state] ?? "Changing map"}</strong>
      <span className="block text-sm mt-1">{status.message}</span>
      {status.busy && <span className="block text-xs mt-1">The page reloads when the new map is ready.</span>}
    </div>}
    {target && <div className="sf-notice mt-3" role="dialog" aria-labelledby="demo-map-confirm">
      <strong id="demo-map-confirm">Switch to {target.name}?</strong>
      <span className="block text-sm mt-1">The current database is backed up and its robots are stopped. Active tasks, running missions and robots returning to charge block the change.{target.key === "map2" ? " Close app.py first: Webots uses the same R01/R02 identities." : " Open app.py afterwards to drive R01/R02."}</span>
      {error && <span className="block text-sm mt-2" role="alert">{error}</span>}
      <div className="flex gap-2 mt-3">
        <button type="button" className="sf-button" disabled={sending} onClick={() => setTarget(null)}>Keep current map</button>
        <button type="button" className="sf-button sf-button-primary" disabled={sending} onClick={() => void submit()}>{sending ? "Submitting…" : "Back up & switch"}</button>
      </div>
    </div>}
  </section>;
}
