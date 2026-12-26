import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useFleetRealtime } from "../hooks/useFleetRealtime";
import { apiClient } from "../api/client";
import { IC, Icon } from "./Icons";

interface Notice {
    notificationId: number;
    isRead: boolean;
    title: string;
    message: string;
    severity: string;
    createdAt: string;
    relatedMissionId?: number | null;
}

interface Inbox {
    items: Notice[];
    unreadCount: number;
    testEnabled: boolean;
}

const urgentSeverities = new Set(["ERROR", "FATAL", "HIGH", "CRITICAL"]);
const isTaskCompleted = (notice: Notice) => notice.severity === "INFO" && notice.relatedMissionId != null &&
    notice.title.endsWith(" · Task completed");
const missionLink = (id: number) => "/missions/" + id;
const inboxPath = "/api/v1/notifications";
const completionToastMs = 8000;
const severityLabels: Record<string, string> = {
    INFO: "Info",
    WARNING: "Warning",
    ERROR: "Error",
    FATAL: "Critical",
};

function NoticeToast({ item, dismiss }: { item: Notice; dismiss: (id: number) => void }) {
    const completed = isTaskCompleted(item);
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const close = () => dismiss(item.notificationId);
    useEffect(() => {
        if (!completed || hovered || focused) return;
        const timer = window.setTimeout(() => dismiss(item.notificationId), completionToastMs);
        return () => window.clearTimeout(timer);
    }, [completed, dismiss, focused, hovered, item.notificationId]);

    return <article className={`rounded-xl border p-4 text-sm shadow-lg ${completed
        ? "border-green-300 bg-green-50 text-green-950" : "border-red-600 bg-red-950 text-red-50"}`}
        onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}>
        <div role={completed ? "status" : "alert"}>
            <p className="font-semibold">{item.title}</p>
            <p className="mt-1 break-words">{item.message}</p>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-3">
            {item.relatedMissionId != null && <Link className="font-semibold underline"
                to={missionLink(item.relatedMissionId)} onClick={close}>Open mission</Link>}
            <button className="ml-auto underline" type="button" onClick={close}>
                {completed ? "Dismiss completion" : "Dismiss alert"}
            </button>
        </div>
    </article>;
}

export default function NotificationPanel({ collapsed }: { collapsed: boolean }) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [open, setOpen] = useState(false);
    const [unreadOnly, setUnreadOnly] = useState(false);
    const [inbox, setInbox] = useState<Inbox | null>(null);
    const [loadedFilter, setLoadedFilter] = useState<boolean | null>(null);
    const [refresh, setRefresh] = useState(0);
    const [loadError, setLoadError] = useState(false);
    const [actionError, setActionError] = useState("");
    const [feedback, setFeedback] = useState("");
    const [busy, setBusy] = useState(false);
    const [alerts, setAlerts] = useState<Notice[]>([]);
    const newest = useRef<number | null>(null);
    const requestRefresh = useRef<(() => Promise<void>) | null>(null);
    const realtime = useFleetRealtime(() => {}, robot => {
        if (robot.operationalStatus === "ERROR") void requestRefresh.current?.();
    }, async () => { await requestRefresh.current?.(); }, undefined, undefined, undefined, true,
        () => { void requestRefresh.current?.(); });
    const unreadCount = inbox?.unreadCount ?? 0;

    useEffect(() => {
        const request = new AbortController();
        let loading = false;
        let refreshPending = false;
        async function load() {
            if (request.signal.aborted) return;
            if (loading) { refreshPending = true; return; }
            loading = true;
            try {
                const { data } = await apiClient.get<Inbox>(inboxPath + "/inbox", {
                    params: { unreadOnly },
                    signal: request.signal,
                });
                if (!request.signal.aborted) {
                    if (!Array.isArray(data?.items) || !Number.isInteger(data.unreadCount) || data.unreadCount < 0) {
                        setLoadError(true);
                        return;
                    }
                    const previous = newest.current;
                    const latest = data.items.reduce((max, item) => Math.max(max, item.notificationId), previous ?? 0);
                    newest.current = latest;
                    if (previous != null) {
                        const incoming = data.items.filter(item => item.notificationId > previous &&
                            !item.isRead && (urgentSeverities.has(item.severity) || isTaskCompleted(item)));
                        if (incoming.length) setAlerts(current => [...incoming, ...current]
                            .sort((a, b) => Number(urgentSeverities.has(b.severity)) - Number(urgentSeverities.has(a.severity)))
                            .slice(0, 3));
                    }
                    setInbox(data);
                    setLoadedFilter(unreadOnly);
                    setLoadError(false);
                }
            } catch {
                if (!request.signal.aborted) setLoadError(true);
            } finally {
                loading = false;
                if (refreshPending) { refreshPending = false; void load(); }
            }
        }
        requestRefresh.current = load;
        void load();
        const timer = window.setInterval(() => void load(), realtime === "CONNECTED" ? 10000 : 2500);
        return () => {
            requestRefresh.current = null;
            request.abort();
            window.clearInterval(timer);
        };
    }, [unreadOnly, refresh, realtime]);

    async function act(path: string, success: string, error: string) {
        setBusy(true);
        setActionError("");
        setFeedback("");
        try {
            await apiClient.post(inboxPath + path);
            setFeedback(success);
            setRefresh(value => value + 1);
        } catch {
            setActionError(error);
        } finally {
            setBusy(false);
        }
    }

    const dismiss = useCallback((id: number) => setAlerts(current => current.filter(item => item.notificationId !== id)), []);
    return (
        <div className="px-3 pb-3">
            {alerts.length > 0 && !open && createPortal(
                <div className="fixed z-[100] inset-x-3 top-3 ml-auto w-auto max-w-md space-y-2">
                    {alerts.map(item => <NoticeToast key={item.notificationId} item={item} dismiss={dismiss} />)}
                </div>, document.body)}
            <button type="button" className="sf-button w-full !gap-1.5 !px-1"
                aria-label={`Notifications, ${unreadCount} unread`} title="Notifications"
                aria-haspopup="dialog" aria-expanded={open}
                onClick={() => {
                    dialog.current?.showModal();
                    setOpen(true);
                    setRefresh(value => value + 1);
                }}>
                <span aria-hidden="true"><Icon d={IC.bell} size={16} /></span>
                {!collapsed && <span>Notifications</span>}
                {unreadCount > 0 && <span aria-hidden="true"
                    className="rounded-full bg-teal-700 px-1.5 py-0.5 text-white text-[10px] leading-none">
                    {unreadCount > 99 ? "99+" : unreadCount}
                </span>}
            </button>
            <span className="sr-only" role="status">{inbox && `${unreadCount} unread notifications`}</span>

            <dialog ref={dialog} aria-labelledby="notification-title" onClose={() => setOpen(false)}
                className="fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-full max-w-md border-l p-0 shadow-xl backdrop:bg-black/55"
                style={{ background: "var(--surface-1)", color: "var(--text-primary)", borderColor: "var(--border-subtle)" }}>
                <div className="flex h-full flex-col">
                    <header className="flex items-start justify-between gap-4 border-b p-5" style={{ borderColor: "var(--border-subtle)" }}>
                        <div>
                            <h2 id="notification-title" className="text-xl font-semibold">Notifications</h2>
                            <p className="sf-muted mt-1 text-sm">
                                {inbox ? `${unreadCount} unread · Robot and mission alerts` : "Robot and mission alerts"}
                            </p>
                        </div>
                        <button type="button" aria-label="Close notifications" className="sf-button !px-2.5"
                            onClick={() => dialog.current?.close()} autoFocus>
                            <span aria-hidden="true"><Icon d={IC.x} size={17} /></span>
                        </button>
                    </header>

                    <div className="flex flex-wrap items-center gap-2 px-5 py-4">
                        <button type="button" className={`sf-button ${!unreadOnly ? "sf-button-primary" : ""}`}
                            aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>All</button>
                        <button type="button" className={`sf-button ${unreadOnly ? "sf-button-primary" : ""}`}
                            aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>Unread</button>
                        <button type="button" className="sf-button ml-auto" disabled={busy || !unreadCount}
                            onClick={() => void act("/read-all", "All notifications marked as read.", "Could not mark all notifications as read.")}>
                            Mark all as read
                        </button>
                    </div>

                    {loadError && <div className="mx-5 mb-3 flex flex-wrap items-center gap-2 text-sm">
                        <p role="alert">Could not refresh notifications.</p>
                        <button type="button" className="sf-button" onClick={() => setRefresh(value => value + 1)}>Retry</button>
                    </div>}
                    {actionError && <p className="mx-5 mb-3 text-sm" role="alert">{actionError}</p>}
                    {feedback && <p className="mx-5 mb-3 text-sm" role="status">{feedback}</p>}

                    <div className="flex-1 space-y-2 overflow-y-auto px-5 pb-4">
                        {loadedFilter !== unreadOnly && !loadError && <p className="sf-muted py-3 text-sm" role="status">Loading notifications…</p>}
                        {inbox && loadedFilter === unreadOnly && <>
                            {!inbox.items.length && !loadError && <p className="sf-muted py-3 text-sm">
                                {unreadOnly ? "You have no unread notifications." : "Fleet alerts will appear here when they are sent to you."}
                            </p>}
                            {inbox.items.map(item => (
                                <article className="rounded-xl border p-3 text-sm" key={item.notificationId}
                                    style={{
                                        background: item.isRead ? "var(--surface-1)" : "var(--surface-2)",
                                        borderColor: urgentSeverities.has(item.severity) ? "#dc2626" : "var(--border-subtle)",
                                    }}>
                                    <div className="sf-muted mb-1 flex flex-wrap items-center gap-2 text-xs">
                                        <span className="sf-badge">{severityLabels[item.severity] ?? item.severity}</span>
                                        {!item.isRead && <span className="font-semibold" style={{ color: "var(--text-primary)" }}>Unread</span>}
                                        <time dateTime={item.createdAt} className="ml-auto">{new Date(item.createdAt).toLocaleString()}</time>
                                    </div>
                                    <h3 className="break-words font-semibold">{item.title}</h3>
                                    <p className="sf-muted mt-1 break-words">{item.message}</p>
                                    {item.relatedMissionId != null && <Link className="sf-button mt-2 mr-2"
                                        to={missionLink(item.relatedMissionId)} onClick={() => dialog.current?.close()}>Open mission</Link>}
                                    {!item.isRead && <button type="button" className="sf-button mt-2" disabled={busy}
                                        onClick={() => void act(`/${item.notificationId}/read`, "Notification marked as read.", "Could not mark the notification as read.")}>
                                        Mark as read
                                    </button>}
                                </article>
                            ))}
                        </>}
                    </div>

                    {inbox?.testEnabled && <footer className="flex flex-wrap items-center justify-between gap-2 border-t p-5"
                        style={{ borderColor: "var(--border-subtle)" }}>
                        <p className="sf-muted text-xs">Send a sample alert to your inbox.</p>
                        <button type="button" className="sf-button" disabled={busy}
                            onClick={() => void act("/test", "Test notification sent.", "Could not send a test notification.")}>
                            Send test notification
                        </button>
                    </footer>}
                </div>
            </dialog>
        </div>
    );
}
