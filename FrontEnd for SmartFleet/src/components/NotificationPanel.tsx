import { useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { IC, Icon } from "./Icons";

interface Notice {
    notificationId: number;
    isRead: boolean;
    title: string;
    message: string;
    severity: string;
    createdAt: string;
}

interface Inbox {
    items: Notice[];
    unreadCount: number;
    testEnabled: boolean;
}

const inboxPath = "/api/v1/notifications";
const severityLabels: Record<string, string> = {
    INFO: "Info",
    WARNING: "Warning",
    ERROR: "Error",
    FATAL: "Critical",
};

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
    const unreadCount = inbox?.unreadCount ?? 0;

    useEffect(() => {
        const request = new AbortController();
        let loading = false;
        async function load() {
            if (loading) return;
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
                    setInbox(data);
                    setLoadedFilter(unreadOnly);
                    setLoadError(false);
                }
            } catch {
                if (!request.signal.aborted) setLoadError(true);
            } finally {
                loading = false;
            }
        }
        void load();
        const timer = window.setInterval(() => void load(), 10000);
        return () => {
            request.abort();
            window.clearInterval(timer);
        };
    }, [unreadOnly, refresh]);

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

    return (
        <div className="px-3 pb-3">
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
                                        borderColor: "var(--border-subtle)",
                                    }}>
                                    <div className="sf-muted mb-1 flex flex-wrap items-center gap-2 text-xs">
                                        <span className="sf-badge">{severityLabels[item.severity] ?? item.severity}</span>
                                        {!item.isRead && <span className="font-semibold" style={{ color: "var(--text-primary)" }}>Unread</span>}
                                        <time dateTime={item.createdAt} className="ml-auto">{new Date(item.createdAt).toLocaleString()}</time>
                                    </div>
                                    <h3 className="break-words font-semibold">{item.title}</h3>
                                    <p className="sf-muted mt-1 break-words">{item.message}</p>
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
