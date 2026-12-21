import { QRCodeCanvas } from "qrcode.react";
import EnergyEstimateView from "../components/EnergyEstimateView";
import { useFleetRealtime } from "../hooks/useFleetRealtime";
import { useState, useEffect, useId, useRef } from "react";
import { TaskCreateForm } from "./TaskCreationPage";
import { useCatalog } from "../api/modules/catalog";
import { getAvailableRobotsForTask, assignRobotToTask, cancelDeferredAssignment, getTransportTaskDetailsById, updateTransportTask, priorityToLevel,
    requeueCancelledTask, type TransportTaskDetails, type AvailableRobot, type ManualAssignTaskResponse } from "../api/modules/tasks";
import { useData } from "../context/DataContext";
import { Priority, Task } from "../data/mockData";
import { Icon, IC } from "../components/Icons";
import { PageHeader, PrimaryBtn, PriorityBadge, StatusBadge } from "../components/SharedUI";

// ══════════════════════════════════════════════════════════════════════════════
// Tasks Page — Full lifecycle management (list + create + edit + cancel + delete)
// ═══════════════════════════════════════════════════════════════════════════════

interface EditState {
    pickup: string;
    delivery: string;
    priority: Priority;
    packageCode: string;
    description: string;
    weight: string;
    schedule: string;
}

function localSchedule(iso?: string | null) {
    if (!iso) return "";
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return "";
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

const PRIORITY_ORDER: Record<Priority, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
const TASKS_PER_PAGE = 10;
const PRIORITY_FILTER_OPTIONS = [
    { value: "ALL", label: "All" },
    { value: "HIGH", label: "High" },
    { value: "MEDIUM", label: "Medium" },
    { value: "LOW", label: "Low" },
] as const;

export function TasksPage() {
    const { tasks, cancelTask, deleteTask, refreshTasks, isTasksLoading, tasksError, setTaskRobot } = useData();
    const [search, setSearch] = useState("");
    const [statusFilter, setStatusFilter] = useState<string>("ALL");
    const [priorityFilter, setPriorityFilter] = useState<Priority | "ALL">("ALL");
    const priorityFilterId = useId();
    const [pages, setPages] = useState<Record<string, number>>({ queue: 1, completed: 1 });
    const listScrollRef = useRef<HTMLDivElement>(null);
    const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
    const tableScrollRefs = useRef<Record<string, HTMLDivElement | null>>({});
    const [createOpen, setCreateOpen] = useState(false);
    const [assignTarget, setAssignTarget] = useState<Task | null>(null);
    const [packageLabel, setPackageLabel] = useState<{ taskCode: string; packageCode: string } | null>(null);
    const packageQrCanvas = useRef<HTMLCanvasElement>(null);
    const [editTarget, setEditTarget] = useState<Task | null>(null);
    const [editState, setEditState] = useState<EditState>({
        pickup: "", delivery: "", priority: "MEDIUM", packageCode: "", description: "", weight: "", schedule: "",
    });
    const { catalog: editCatalog, error: editCatalogError, reload: reloadEditCatalog } = useCatalog(!!editTarget);
    const [editDetails, setEditDetails] = useState<TransportTaskDetails | null>(null);
    const [editError, setEditError] = useState("");
    const [editBusy, setEditBusy] = useState(false);
    const editInFlight = useRef(false);
    const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);
    const [isDeleting, setIsDeleting] = useState(false);
    const deleteInFlight = useRef(false);
    const [deleteError, setDeleteError] = useState("");
    const [cancelTarget, setCancelTarget] = useState<Task | null>(null);
    const [cancelReason, setCancelReason] = useState("");
    const [cancelBusy, setCancelBusy] = useState(false);
    const [cancelError, setCancelError] = useState("");
    const cancelInFlight = useRef(false);
    const cancelReasonId = useId();
    const [requeueTarget, setRequeueTarget] = useState<Task | null>(null);
    const [requeueReason, setRequeueReason] = useState("");
    const [goodsAtPickup, setGoodsAtPickup] = useState(false);
    const [requeueBusy, setRequeueBusy] = useState(false);
    const [requeueError, setRequeueError] = useState("");
    const requeueInFlight = useRef(false);
    const [toast, setToast] = useState<{ msg: string; type: "success" | "error" | "info" } | null>(null);

    const [isCreating, setIsCreating] = useState(false);
    const autoRefreshInFlight = useRef(false);
    const refreshFromEvent = useRef<(() => Promise<void>) | null>(null);
    const eventRefreshTimer = useRef<number | undefined>(undefined);
    const robotState = useRef(new Map<number, string>());
    const [availabilityVersion, setAvailabilityVersion] = useState(0);
    const invalidateAvailability = () => { if (assignTarget) setAvailabilityVersion(v => v + 1); };
    useFleetRealtime(battery => {
        // Only a change to a dispatch-relevant battery band needs a new availability read.
        const key = -battery.robotId;
        const band = battery.batteryPercent == null ? "unknown" : battery.batteryPercent < 20 ? "low" : "ready";
        if (robotState.current.get(key) === band) return;
        robotState.current.set(key, band);
        invalidateAvailability();
    }, robot => {
        const state = [robot.operationalStatus, robot.connectionStatus, robot.isActive,
            robot.hasActiveAssignment, robot.hasActiveMaintenance, robot.openIncidents?.length].join("|");
        if (robotState.current.get(robot.robotId) === state) return;
        robotState.current.set(robot.robotId, state);
        invalidateAvailability();
    }, async () => {
        invalidateAvailability();
        await refreshFromEvent.current?.();
    }, undefined, () => {
        invalidateAvailability();
        if (eventRefreshTimer.current != null) return;
        eventRefreshTimer.current = window.setTimeout(() => {
            eventRefreshTimer.current = undefined;
            void refreshFromEvent.current?.();
        }, 200);
    }, undefined, true, undefined, invalidateAvailability);

    useEffect(() => {
        const refreshSafely = async () => {
            if (autoRefreshInFlight.current) return;
            autoRefreshInFlight.current = true;
            try {
                await refreshTasks();
            } catch {
                // ignore background refresh failures; UI shows tasksError if needed
            } finally {
                autoRefreshInFlight.current = false;
            }
        };

        refreshFromEvent.current = refreshSafely;
        void refreshSafely();

        const handleWindowFocus = () => {
            void refreshSafely();
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === "visible") {
                void refreshSafely();
            }
        };

        window.addEventListener("focus", handleWindowFocus);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        const refreshTimer = window.setInterval(() => {
            if (document.visibilityState === "visible") void refreshSafely();
        }, 5000);

        return () => {
            refreshFromEvent.current = null;
            window.clearTimeout(eventRefreshTimer.current);
            eventRefreshTimer.current = undefined;
            window.clearInterval(refreshTimer);
            window.removeEventListener("focus", handleWindowFocus);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
        };
    }, [refreshTasks]);

    // ── Filtering ──
    const searchedTasks = tasks.filter((t) => {
        const q = search.trim().toLowerCase();
        const matchSearch = !q
            || t.id.toLowerCase().includes(q)
            || (t.warehouseName ?? "").toLowerCase().includes(q)
            || t.pickup.toLowerCase().includes(q)
            || t.delivery.toLowerCase().includes(q)
            || t.packageInfo.toLowerCase().includes(q)
            || t.priority.toLowerCase().includes(q)
            || (t.robotId || "").toLowerCase().includes(q);
        return matchSearch && (priorityFilter === "ALL" || t.priority === priorityFilter);
    }).sort((a, b) =>
        Number(a.status === "CANCELLED") - Number(b.status === "CANCELLED")
        || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
        || b.id.localeCompare(a.id, undefined, { numeric: true }));

    const queueTasks = searchedTasks.filter((t) => t.status !== "COMPLETED"
        && (statusFilter === "ALL" || t.status === statusFilter));
    const completedTasks = searchedTasks.filter((t) => t.status === "COMPLETED");
    // Keep a valid page after deletion, filtering or a data refresh shrinks the list.
    useEffect(() => {
        setPages(previous => {
            const queue = Math.min(previous.queue, Math.max(1, Math.ceil(queueTasks.length / TASKS_PER_PAGE)));
            const completed = Math.min(previous.completed, Math.max(1, Math.ceil(completedTasks.length / TASKS_PER_PAGE)));
            return queue === previous.queue && completed === previous.completed ? previous : { queue, completed };
        });
    }, [queueTasks.length, completedTasks.length]);

    const sections = [
        {
            id: "queue",
            title: "Task Queue",
            description: "HIGH > MEDIUM > LOW, then highest Task ID first. Cancelled tasks are listed last with the same sorting.",
            items: queueTasks,
            total: tasks.filter((t) => t.status !== "COMPLETED").length,
            color: "#22d3ee",
            empty: search.trim() || statusFilter !== "ALL" || priorityFilter !== "ALL" ? "No queued tasks match your filters." : "No tasks in the queue.",
        },
        {
            id: "completed",
            title: "Completed Tasks",
            description: "Completed transport tasks only. Search and priority filters apply here; queue status filters do not.",
            items: completedTasks,
            total: tasks.filter((t) => t.status === "COMPLETED").length,
            color: "#22c55e",
            empty: search.trim() || priorityFilter !== "ALL" ? "No completed tasks match your filters." : "No completed tasks yet.",
        },
    ].map(section => {
        const pageCount = Math.max(1, Math.ceil(section.items.length / TASKS_PER_PAGE));
        const page = Math.min(pages[section.id], pageCount);
        const offset = (page - 1) * TASKS_PER_PAGE;
        return { ...section, page, pageCount, offset, pageItems: section.items.slice(offset, offset + TASKS_PER_PAGE) };
    });
    const statusOptions = ["ALL", "QUEUED", "ASSIGNED", "REDISPATCHING", "FAILED", "CANCELLED"];
    const changePage = (sectionId: string, page: number) => {
        setPages(previous => ({ ...previous, [sectionId]: page }));
        const table = tableScrollRefs.current[sectionId];
        if (table) table.scrollTop = 0;
        const section = sectionRefs.current[sectionId];
        const list = listScrollRef.current;
        if (section && list) {
            // Scroll only the task list, not the document or the other table.
            list.scrollTop += section.getBoundingClientRect().top - list.getBoundingClientRect().top;
            section.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
        }
    };
    const counts = {
        total: tasks.length,
        pending: tasks.filter((t) => ["PENDING", "QUEUED", "CRITICAL"].includes(t.status)).length,
        executing: tasks.filter((t) => t.status === "EXECUTING" || t.status === "ASSIGNED").length,
        completed: tasks.filter((t) => t.status === "COMPLETED").length,
    };

    // ── Actions ──
    const openEdit = async (task: Task) => {
        setEditTarget(task);
        setEditDetails(null);
        setEditError("");
        setEditBusy(true);
        try {
            if (!task.taskId) throw new Error("Reload this task before editing.");
            const details = await getTransportTaskDetailsById(task.taskId);
            setEditDetails(details);
            const priority = Number(details.priorityLevel);
            setEditState({
                pickup: String(details.pickupStationId ?? ""), delivery: String(details.deliveryStationId ?? ""),
                priority: priority === 3 ? "HIGH" : priority === 2 ? "MEDIUM" : priority === 1 ? "LOW" : task.priority,
                packageCode: details.packageCode ?? "", description: details.itemDescription ?? "",
                weight: details.payloadWeightKg == null ? "" : String(details.payloadWeightKg),
                schedule: localSchedule(details.scheduledTime),
            });
        } catch (error) { setEditError((error as Error).message); }
        finally { setEditBusy(false); }
    };

    const editWarehouse = editDetails?.warehouseId;
    const editStations = editCatalog?.stations.filter(station => station.warehouseId === editWarehouse &&
        ["PICKUP", "DELIVERY", "TRANSFER"].includes(station.type)) ?? [];
    const editPoints = (editCatalog?.transportPoints ?? editStations.map(station => ({
        warehouseId: station.warehouseId, stationId: station.stationId, arucoId: station.arucoId,
        stationName: station.name, unavailableReason: station.unavailableReason,
        pickupEligible: station.usable && station.isActive && station.arucoId != null && station.type !== "DELIVERY",
        deliveryEligible: station.usable && station.isActive && station.arucoId != null && station.type !== "PICKUP",
    }))).filter(point => point.warehouseId === editWarehouse)
        .sort((a, b) => (a.arucoId ?? Infinity) - (b.arucoId ?? Infinity));
    const editEligible = editDetails && (!editDetails.taskStatus ||
        ["PENDING", "QUEUED"].includes(editDetails.taskStatus)) && !editDetails.assignedRobotId && !editDetails.robotId;

    const confirmEdit = async () => {
        if (!editTarget?.taskId || !editEligible || !editWarehouse || editCatalogError || editInFlight.current) return;
        const pickupId = Number(editState.pickup);
        const deliveryId = Number(editState.delivery);
        if (!pickupId || !deliveryId || pickupId === deliveryId ||
            !editPoints.some(point => point.stationId === pickupId && point.pickupEligible) ||
            !editPoints.some(point => point.stationId === deliveryId && point.deliveryEligible)) {
            setEditError("Choose two different eligible pickup and delivery stations in this warehouse.");
            return;
        }
        const weight = Number(editState.weight);
        if (!Number.isFinite(weight) || weight < .01 || weight > 999999.99) {
            setEditError("Payload weight must be between 0.01 and 999999.99 kg.");
            return;
        }
        const changedSchedule = editState.schedule !== localSchedule(editDetails.scheduledTime);
        const schedule = editState.schedule ? new Date(editState.schedule) : null;
        if (schedule && !Number.isFinite(schedule.getTime())) {
            setEditError("Enter a valid local scheduled date and time.");
            return;
        }
        const description = editState.description;
        if (description.length > 500) {
            setEditError("Item description must not exceed 500 characters.");
            return;
        }
        const packageCode = editState.packageCode.trim();
        if (!packageCode || packageCode.length > 80) {
            setEditError("Package code must contain 1 to 80 characters.");
            return;
        }
        editInFlight.current = true;
        setEditBusy(true);
        setEditError("");
        try {
            await updateTransportTask(editTarget.taskId, {
                warehouseId: editWarehouse, pickupStationId: pickupId,
                deliveryStationId: deliveryId, priorityLevel: priorityToLevel(editState.priority),
                packageCode, itemDescription: description === (editDetails.itemDescription ?? "")
                    ? editDetails.itemDescription ?? null : description.trim() || null,
                payloadWeightKg: weight, scheduledTime: changedSchedule ? schedule?.toISOString() ?? null : editDetails.scheduledTime ?? null,
            });
            setEditTarget(null);
            await refreshTasks();
            setToast({ msg: "Task updated in the database.", type: "success" });
        } catch (error) {
            const failure = error as { message: string; errors?: Record<string, string[]> };
            setEditError([failure.message, ...Object.values(failure.errors ?? {}).flat()].join(" "));
        } finally { setEditBusy(false); editInFlight.current = false; }
    };

    const handleCancel = (task: Task) => {
        setCancelReason("");
        setCancelError("");
        setCancelTarget(task);
    };

    const confirmCancel = async () => {
        if (!cancelTarget || cancelInFlight.current || !cancelReason.trim() || cancelReason.trim().length > 400) return;
        cancelInFlight.current = true;
        setCancelBusy(true);
        setCancelError("");
        try {
            await cancelTask(cancelTarget.id, cancelReason.trim());
            setToast({ msg: `${cancelTarget.id}: cancellation saved; check Robot safety for return status.`, type: "info" });
            setCancelTarget(null);
        } catch (error) {
            setCancelError((error as { message?: string })?.message || "Unable to cancel this task. Please try again.");
        } finally {
            cancelInFlight.current = false;
            setCancelBusy(false);
        }
    };

    const handleDelete = (task: Task) => {
        setDeleteError("");
        setDeleteTarget(task);
    };

    const confirmRequeue = async () => {
        if (!requeueTarget?.taskId || requeueInFlight.current) return;
        requeueInFlight.current = true; setRequeueBusy(true); setRequeueError("");
        try {
            const message = await requeueCancelledTask(requeueTarget.taskId, requeueReason.trim(), goodsAtPickup);
            await refreshTasks(); setToast({ msg: message, type: "success" }); setRequeueTarget(null);
        } catch (error) { setRequeueError((error as Error).message); }
        finally { requeueInFlight.current = false; setRequeueBusy(false); }
    };

    const handleReload = async () => {
        try {
            await refreshTasks(true);
            setToast({ msg: "Task list reloaded.", type: "success" });
        } catch {
            setToast({ msg: "Could not reload tasks.", type: "error" });
        }
    };

    const confirmDelete = async () => {
        if (!deleteTarget || deleteInFlight.current) return;
        deleteInFlight.current = true;
        setIsDeleting(true);
        setDeleteError("");
        try {
            await deleteTask(deleteTarget);
            setToast({ msg: `Task ${deleteTarget.id} deleted successfully.`, type: "success" });
            setDeleteTarget(null);
        } catch (error) {
            setDeleteError((error as { message?: string })?.message || "Unable to delete this task. Please try again.");
        } finally {
            deleteInFlight.current = false;
            setIsDeleting(false);
        }
    };

    const canEdit = (s: string) => s === "PENDING" || s === "QUEUED";
    const canCancel = (s: string) => ["PENDING", "QUEUED", "CRITICAL", "ASSIGNED", "EXECUTING"].includes(s);

    return (
        <div
            className="flex flex-col h-full overflow-hidden transition-colors"
            style={{ background: "var(--background)", color: "var(--text-primary)" }}
        >
            {/* Header */}
            <PageHeader
                title="Transport Task Management"
                sub="Create · Edit · Cancel · Track transport tasks across all lifecycle states"
            >
                <button
                    onClick={handleReload}
                    disabled={isTasksLoading}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl text-[13px] font-bold transition-all hover:scale-[1.02] hover:brightness-110 active:scale-95 duration-200 disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:hover:brightness-100"
                    style={{
                        background: "var(--surface-3)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-medium)",
                    }}
                >
                    <Icon d={IC.refresh} size={15} />
                    {isTasksLoading ? "Refreshing..." : "Reload"}
                </button>
                <div className="transition-all hover:scale-[1.02] hover:brightness-110 active:scale-95 duration-200">
                    <PrimaryBtn onClick={() => setCreateOpen(true)}>
                        <Icon d={IC.plus} size={15} /> Create Transport Task
                    </PrimaryBtn>
                </div>
            </PageHeader>

            {/* Stat strip */}
            <div
                className="shrink-0 flex flex-wrap gap-3 px-6 py-3"
                style={{ borderBottom: "1px solid var(--border-subtle)" }}
            >
                {[
                    { label: "Total Tasks", value: counts.total, color: "#94a3b8" },
                    { label: "Pending / Queued", value: counts.pending, color: "#60a5fa" },
                    { label: "Executing", value: counts.executing, color: "#22d3ee" },
                    { label: "Completed", value: counts.completed, color: "#22c55e" },
                ].map((s) => (
                    <div
                        key={s.label}
                        className="rounded-xl px-4 py-2.5 flex items-center gap-3 transition-colors hover:brightness-110 duration-200"
                        style={{ background: "var(--surface-2)", border: "1px solid var(--border-subtle)" }}
                    >
                        <span className="font-mono text-[22px] font-bold" style={{ color: s.color }}>{s.value}</span>
                        <span className="text-[11px]" style={{ color: "var(--text-faint)" }}>{s.label}</span>
                    </div>
                ))}
            </div>

            {/* Toolbar */}
            <div
                className="shrink-0 flex flex-wrap items-center gap-3 px-6 py-3"
                style={{ borderBottom: "1px solid var(--border-subtle)" }}
            >
                <div className="relative w-full sm:w-80">
                    <span
                        className="absolute left-3 top-1/2 -translate-y-1/2"
                        style={{ color: "var(--text-faint)" }}
                    >
                        <Icon d={IC.search} size={14} />
                    </span>
                    <input
                        aria-label="Search transport tasks"
                        value={search}
                        onChange={(e) => { setSearch(e.target.value); setPages({ queue: 1, completed: 1 }); }}
                        placeholder="Search ID, station, robot, priority..."
                        className="w-full pl-9 pr-3 py-2 rounded-lg text-[13px] outline-none transition-colors"
                        style={{
                            background: "var(--surface-3)",
                            border: "1px solid var(--border-medium)",
                            color: "var(--text-primary)",
                        }}
                    />
                </div>
                <fieldset className="task-priority-filter flex min-w-0 w-full sm:w-auto items-center gap-3">
                    <legend className="sr-only">Priority</legend>
                    <span aria-hidden="true" className="text-[11px] font-medium shrink-0" style={{ color: "var(--text-faint)" }}>Priority</span>
                    <div className="grid grid-cols-4 flex-1 sm:flex-none gap-1 rounded-xl border p-1"
                        style={{ background: "var(--surface-3)", borderColor: "var(--border-subtle)" }}>
                        {PRIORITY_FILTER_OPTIONS.map(option => (
                            <label key={option.value} className="min-w-0 cursor-pointer"
                                style={{ "--priority-color": `var(--priority-${option.value.toLowerCase()})` } as React.CSSProperties}>
                                <input type="radio" name={priorityFilterId} value={option.value}
                                    checked={priorityFilter === option.value} className="sr-only"
                                    onChange={() => {
                                        setPriorityFilter(option.value);
                                        setPages({ queue: 1, completed: 1 });
                                    }} />
                                <span className="task-priority-chip">
                                    <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full"
                                        style={{ background: "var(--priority-color)" }} />
                                    {option.label}
                                </span>
                            </label>
                        ))}
                    </div>
                </fieldset>
                <div className="flex flex-wrap items-center gap-1">
                    <span className="mr-2 text-[11px]" style={{ color: "var(--text-faint)" }}>Queue status</span>
                    {statusOptions.map((s) => (
                        <button
                            key={s}
                            type="button"
                            aria-pressed={statusFilter === s}
                            onClick={() => { setStatusFilter(s); setPages(previous => ({ ...previous, queue: 1 })); }}
                            className="font-mono text-[10px] font-bold px-2.5 py-1 rounded-md transition-all hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 active:scale-95 duration-200"
                            style={{
                                background: statusFilter === s ? "rgba(34,211,238,0.15)" : "transparent",
                                color: statusFilter === s ? "#22d3ee" : "var(--text-faint)",
                                border: `1px solid ${statusFilter === s ? "rgba(34,211,238,0.3)" : "var(--border-medium)"}`,
                            }}
                        >
                            {s}
                        </button>
                    ))}
                </div>
            </div>

            {tasksError && (
                <div className="px-6 pt-3">
                    <div
                        className="rounded-xl px-4 py-3 text-[12px]"
                        style={{
                            background: "rgba(239,68,68,0.08)",
                            border: "1px solid rgba(239,68,68,0.2)",
                            color: "#fca5a5",
                        }}
                    >
                        API sync issue: {tasksError}
                    </div>
                </div>
            )}

            {/* Separate queue and completed history, sharing the same task table. */}
            <div ref={listScrollRef} className="flex-1 min-h-0 overflow-auto scroll-auto px-6 pb-6 pt-3 space-y-5"
                style={{ overflowAnchor: "none" }}>
                {sections.map((section) => (
                    <section
                        key={section.id}
                        ref={element => { sectionRefs.current[section.id] = element; }}
                        aria-labelledby={`${section.id}-heading`}
                        aria-busy={isTasksLoading}
                        className="rounded-2xl overflow-hidden flex flex-col transition-colors"
                        style={{ background: "var(--surface-2)", border: `1px solid ${section.color}40` }}
                    >
                        <div className="flex items-center gap-3 px-4 py-4" style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                            <div className="flex-1">
                                <h2 id={`${section.id}-heading`} tabIndex={-1} className="text-[14px] font-bold flex items-center gap-2">
                                    {section.id === "completed" && <Icon d={IC.check} size={15} />}
                                    {section.title}
                                </h2>
                                <p className="mt-1 text-[11px]" style={{ color: "var(--text-faint)" }}>{section.description}</p>
                            </div>
                            <span className="rounded-lg px-3 py-1 font-mono text-[13px] font-bold" style={{ background: `${section.color}15`, color: section.color }}>
                                {section.items.length}
                            </span>
                        </div>
                        <div ref={element => { tableScrollRefs.current[section.id] = element; }}
                            className="overflow-auto h-[clamp(240px,50vh,480px)] shrink-0" style={{ overflowAnchor: "none" }}>
                            <table className="w-full border-collapse" style={{ minWidth: 1000 }}>
                                <thead className="sticky top-0 z-10">
                                    <tr style={{ borderBottom: "1px solid var(--border-subtle)", background: "var(--surface-1)" }}>
                                        {["Task ID", "Warehouse", "Pickup", "Delivery", "Package", "Priority", "Assigned Robot", "Status", "Actions"].map((h) => (
                                            <th
                                                key={h}
                                                className="text-left px-4 py-3 font-mono text-[10px] font-semibold tracking-wider whitespace-nowrap"
                                                style={{ color: "var(--text-faint)" }}
                                            >
                                                {h}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {section.pageItems.map((task) => (
                                        <tr
                                            key={task.id}
                                            className="transition-colors hover:bg-white/[0.02] duration-150"
                                            style={{
                                                borderBottom: "1px solid var(--border-subtle)",
                                                background: task.status === "CANCELLED" ? "rgba(239,68,68,0.04)" : "transparent",
                                            }}
                                        >
                                            <td className="px-4 py-3">
                                                <div className="font-mono text-[12px] font-bold" style={{ color: "#22d3ee" }}>{task.id}</div>
                                                <div className="font-mono text-[10px]" style={{ color: "var(--text-dimmest)" }}>{task.created}</div>
                                            </td>
                                            <td className="px-4 py-3 text-[12px]" style={{ color: "var(--text-muted)" }}>{task.warehouseName || (task.warehouseId ? `Warehouse ${task.warehouseId}` : "—")}</td>
                                            <td className="px-4 py-3 text-[12px]" style={{ color: "var(--text-secondary)" }}>{task.pickup}</td>
                                            <td className="px-4 py-3 text-[12px]" style={{ color: "var(--text-secondary)" }}>{task.delivery}</td>
                                            <td className="px-4 py-3 text-[12px]" style={{ color: "var(--text-muted)" }}>
                                                <div className="break-all">{task.packageInfo}</div>
                                                {task.packageCode?.trim() && <button type="button" className="mt-1 text-xs underline underline-offset-2"
                                                    aria-label={`Show package QR for ${task.id}`}
                                                    onClick={() => setPackageLabel({ taskCode: task.id, packageCode: task.packageCode!.trim() })}>
                                                    View package QR
                                                </button>}
                                            </td>
                                            <td className="px-4 py-3"><PriorityBadge priority={task.priority} /></td>
                                            <td className="px-4 py-3">
                                                {task.robotId ? (
                                                    <span className="flex items-center gap-1.5 font-mono text-[12px]" style={{ color: "var(--text-secondary)" }}>
                                                        <Icon d={IC.robots} size={12} /> {task.robotId}
                                                    </span>
                                                ) : task.status === "ASSIGNED" || task.status === "EXECUTING" ? (
                                                    <span className="font-mono text-[11px]" style={{ color: "var(--text-dimmest)" }}>Assigned (no details)</span>
                                                ) : (
                                                    <span className="font-mono text-[11px]" style={{ color: "var(--text-dimmest)" }}>—</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3"><StatusBadge status={task.status} /></td>
                                            <td className="px-4 py-3">
                                                <div className="flex items-center gap-1.5">
                                                    {["QUEUED", "CRITICAL"].includes(task.status) && task.taskId != null && !task.robotId && (
                                                        <button type="button" onClick={() => setAssignTarget(task)} aria-label={`Assign robot to task ${task.id}`}
                                                            className="px-2.5 py-1 rounded-md text-[10px] font-mono font-bold bg-cyan-400/10 text-cyan-600 dark:text-cyan-300 transition-all hover:-translate-y-0.5 hover:brightness-125 hover:shadow-md active:translate-y-0 active:scale-95 duration-200">
                                                            ASSIGN
                                                        </button>
                                                    )}
                                                    {canEdit(task.status) && (
                                                        <button
                                                            onClick={() => openEdit(task)}
                                                            aria-label={`Edit task ${task.id}`}
                                                            className="px-2.5 py-1 rounded-md text-[10px] font-mono font-bold transition-all hover:-translate-y-0.5 hover:brightness-125 hover:shadow-md active:translate-y-0 active:scale-95 duration-200"
                                                            style={{
                                                                background: "rgba(99,102,241,0.1)",
                                                                color: "#818cf8",
                                                                border: "1px solid rgba(99,102,241,0.3)",
                                                            }}
                                                        >
                                                            EDIT
                                                        </button>
                                                    )}
                                                    {canCancel(task.status) && (
                                                        <button
                                                            onClick={() => handleCancel(task)}
                                                            aria-label={`Cancel task ${task.id}`}
                                                            className="px-2.5 py-1 rounded-md text-[10px] font-mono font-bold transition-all hover:-translate-y-0.5 hover:brightness-125 hover:shadow-md active:translate-y-0 active:scale-95 duration-200"
                                                            style={{
                                                                background: "rgba(239,68,68,0.1)",
                                                                color: "#f87171",
                                                                border: "1px solid rgba(239,68,68,0.3)",
                                                            }}
                                                        >
                                                            CANCEL
                                                        </button>
                                                    )}
                                                    {task.status === "CANCELLED" && task.taskId != null && <button type="button"
                                                        aria-label={`Requeue task ${task.id}`} className="sf-button !px-2.5 !py-1 !text-xs"
                                                        onClick={() => { setRequeueTarget(task); setRequeueReason(""); setGoodsAtPickup(false); setRequeueError(""); }}>Requeue</button>}
                                                    {["PENDING", "CANCELLED"].includes(task.status) && (
                                                        <button
                                                            onClick={() => handleDelete(task)}
                                                            aria-label={`Delete task ${task.id}`}
                                                            className="px-2 py-1 rounded-md flex items-center justify-center gap-1 text-xs transition-all hover:brightness-125"
                                                            style={{
                                                                background: "rgba(239,68,68,0.1)",
                                                                color: "#f87171",
                                                                border: "1px solid rgba(239,68,68,0.3)",
                                                            }}
                                                        >
                                                            <Icon d={IC.trash} size={12} />{task.status === "CANCELLED" && "Delete"}
                                                        </button>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                    {section.items.length === 0 && (
                                        <tr>
                                            <td
                                                colSpan={9}
                                                className="text-center py-12 text-[13px]"
                                                style={{ color: "var(--text-dimmest)" }}
                                            >
                                                {isTasksLoading ? "Loading tasks..." : section.empty}
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                        <div
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 shrink-0"
                            style={{ borderTop: "1px solid var(--border-subtle)", background: "var(--surface-1)" }}
                        >
                            <span className="font-mono text-[11px]" style={{ color: "var(--text-dimmest)" }}>
                                Showing {section.items.length ? section.offset + 1 : 0}–{section.offset + section.pageItems.length} of {section.items.length} tasks
                                {section.items.length !== section.total && ` (${section.total} total)`}
                            </span>
                            <nav aria-label={`${section.title} pagination`} className="flex flex-wrap items-center gap-2">
                                <button type="button" className="sf-button !px-3 !py-1.5 !text-xs"
                                    aria-label={`Previous ${section.title} page`} disabled={section.page === 1}
                                    onClick={() => changePage(section.id, section.page - 1)}>
                                    Previous
                                </button>
                                <span className="font-mono text-[11px]" aria-live="polite" aria-atomic="true">
                                    Page {section.page} of {section.pageCount}
                                </span>
                                <button type="button" className="sf-button !px-3 !py-1.5 !text-xs"
                                    aria-label={`Next ${section.title} page`} disabled={section.page === section.pageCount}
                                    onClick={() => changePage(section.id, section.page + 1)}>
                                    Next
                                </button>
                            </nav>
                        </div>
                    </section>
                ))}
            </div>

            {cancelTarget && (
                <ModalShell title={`Cancel Task / ${cancelTarget.id}`} sub="Review the task and provide a cancellation reason."
                    onClose={() => setCancelTarget(null)} busy={cancelBusy} width={560} bounded initialFocusId={cancelReasonId}>
                    <form className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-busy={cancelBusy}
                        onSubmit={event => { event.preventDefault(); void confirmCancel(); }}>
                        <div className="min-h-0 overflow-y-auto p-4 sm:p-6 space-y-4">
                            <div className="rounded-xl border p-4 space-y-3" style={{ background: "var(--surface-3)", borderColor: "var(--border-subtle)" }}>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <strong className="text-sm">{cancelTarget.id}</strong>
                                    <StatusBadge status={cancelTarget.status} />
                                </div>
                                <p className="text-sm break-words">{cancelTarget.pickup} → {cancelTarget.delivery}</p>
                                <p className="text-xs" style={{ color: "var(--text-muted)" }}>Robot: {cancelTarget.robotId || "Unassigned"}</p>
                            </div>
                            <div className="sf-notice sf-notice-danger">
                                <strong className="block mb-1">Check robot safety before cancelling</strong>
                                <p>If the robot is carrying a load or is faulted, use Robot safety → Request Maintenance cancel.
                                    Cancelling this task does not confirm that the robot has safely returned or released its load.</p>
                            </div>
                            <div>
                                <label htmlFor={cancelReasonId} className="sf-label mb-2">Cancellation reason <span aria-hidden="true">*</span></label>
                                <textarea id={cancelReasonId} autoFocus required maxLength={400} rows={3} disabled={cancelBusy}
                                    value={cancelReason} onChange={event => setCancelReason(event.target.value)}
                                    placeholder="For example: the delivery is no longer required."
                                    aria-describedby={`${cancelReasonId}-hint${cancelError ? ` ${cancelReasonId}-error` : ""}`}
                                    className="sf-input resize-y min-h-24 max-h-48" />
                                <p id={`${cancelReasonId}-hint`} className="mt-2 flex justify-between gap-3 text-xs" style={{ color: "var(--text-muted)" }}>
                                    <span>A reason is required for the audit history.</span>
                                    <span className="shrink-0 tabular-nums">{cancelReason.length}/400</span>
                                </p>
                            </div>
                            {cancelError && <p id={`${cancelReasonId}-error`} role="alert" className="sf-notice sf-notice-danger break-words">{cancelError}</p>}
                        </div>
                        <div className="shrink-0 flex flex-wrap justify-end gap-3 border-t p-4 sm:px-6"
                            style={{ background: "var(--surface-1)", borderColor: "var(--border-subtle)" }}>
                            <button type="button" className="sf-button" disabled={cancelBusy} onClick={() => setCancelTarget(null)}>Keep task</button>
                            <button type="submit" className="sf-button sf-button-danger" disabled={cancelBusy || !cancelReason.trim()}>
                                {cancelBusy ? "Cancelling..." : "Confirm cancellation"}
                            </button>
                        </div>
                    </form>
                </ModalShell>
            )}

            {/* ══ Create Task Modal ══ */}
            <ModalShell title="Create Transport Task" sub="Set the route, package details and scheduling preferences." open={createOpen} busy={isCreating} onClose={() => setCreateOpen(false)} width={680}>
                <TaskCreateForm onBusyChange={setIsCreating} onCancel={() => setCreateOpen(false)} onCreated={(task) => {
                    setCreateOpen(false);
                    setToast({ msg: `Task ${task.id} created successfully.`, type: "success" });
                }} />
            </ModalShell>

            {editTarget && (
                <ModalShell title="Edit Transport Task" sub={editTarget.id} busy={editBusy}
                    onClose={() => setEditTarget(null)} width={720} bounded>
                    <form className="flex min-h-0 flex-col" onSubmit={event => { event.preventDefault(); void confirmEdit(); }}>
                        <div className="overflow-y-auto px-5 py-4 space-y-4">
                            {editError && <p role="alert" className="sf-notice sf-notice-danger">{editError}</p>}
                            {editCatalogError && <div role="alert" className="sf-notice sf-notice-danger">{editCatalogError}
                                <button type="button" className="sf-button ml-2" onClick={() => void reloadEditCatalog()}>Reload stations</button>
                            </div>}
                            {editBusy && !editDetails && <p role="status">Loading task details…</p>}
                            {editDetails && <>
                                <fieldset className="border rounded-lg p-3">
                                    <legend className="px-1 font-semibold">Task overview</legend>
                                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                                        <ReadOnlyField label="Tracking code" value={editDetails.taskTrackingCode || editTarget.id} />
                                        <ReadOnlyField label="Status" value={editDetails.taskStatus || editTarget.status} />
                                        <ReadOnlyField label="Assigned robot" value={editDetails.assignedRobotId || editDetails.robotId || editTarget.robotId || "Unassigned"} />
                                        <ReadOnlyField label="Warehouse" value={editDetails.warehouseName ||
                                            editCatalog?.warehouses.find(w => w.warehouseId === editWarehouse)?.name || editTarget.warehouseName || "Unavailable"} />
                                        <ReadOnlyField label="Dispatch mode" value={editDetails.dispatchMode || editTarget.dispatchMode || "Unavailable"} />
                                    </div>
                                </fieldset>
                                {!editEligible && <p role="alert" className="sf-notice">Only an unassigned pending or queued task can be edited.</p>}
                                <fieldset disabled={editBusy || !editEligible} className="border rounded-lg p-3">
                                    <legend className="px-1 font-semibold">Transportation route</legend>
                                    <div className="grid sm:grid-cols-2 gap-3">
                                        {(["pickup", "delivery"] as const).map(stage => {
                                            const eligible = stage === "pickup" ? "pickupEligible" : "deliveryEligible";
                                            const other = stage === "pickup" ? editState.delivery : editState.pickup;
                                            const selected = editState[stage];
                                            const originalName = stage === "pickup" ? editDetails.pickupStationName : editDetails.deliveryStationName;
                                            return <label key={stage} className="block text-sm">
                                                {stage === "pickup" ? "Pickup station" : "Delivery station"}
                                                <select aria-label={stage === "pickup" ? "Pickup station" : "Delivery station"}
                                                    className="sf-input mt-1 block w-full" disabled={!editCatalog || !!editCatalogError}
                                                    required value={selected} onChange={event => setEditState(state => ({ ...state, [stage]: event.target.value }))}>
                                                    <option value="">Select a station</option>
                                                    {selected && !editPoints.some(point => String(point.stationId) === selected) &&
                                                        <option value={selected} disabled>{originalName || "Saved station"} · unavailable</option>}
                                                    {editPoints.map(point => <option key={point.stationId ?? 'QR' + point.arucoId}
                                                        disabled={!point.stationId || !point[eligible] || String(point.stationId) === other}
                                                        value={point.stationId ?? 'blocked-' + point.arucoId}>
                                                        {point.stationName || "Navigation checkpoint"}{point.arucoId != null ? " · QR" + point.arucoId : ""}
                                                        {!point[eligible] && " — " + (point.unavailableReason || "Unavailable for this stage")}
                                                    </option>)}
                                                </select>
                                            </label>;
                                        })}
                                    </div>
                                </fieldset>
                                <fieldset disabled={editBusy || !editEligible} className="border rounded-lg p-3">
                                    <legend className="px-1 font-semibold">Package information</legend>
                                    <div className="grid sm:grid-cols-2 gap-3">
                                        <label className="text-sm">Package code
                                            <input className="sf-input mt-1 block w-full" required maxLength={80} value={editState.packageCode}
                                                onChange={event => setEditState(state => ({ ...state, packageCode: event.target.value }))} />
                                        </label>
                                        <label className="text-sm">Payload weight (kg)
                                            <input className="sf-input mt-1 block w-full" type="number" required min=".01" max="999999.99"
                                                step=".01" value={editState.weight}
                                                onChange={event => setEditState(state => ({ ...state, weight: event.target.value }))} />
                                        </label>
                                        <label className="text-sm sm:col-span-2">Item description (optional)
                                            <textarea className="sf-input mt-1 block w-full" rows={2} maxLength={500} value={editState.description}
                                                onChange={event => setEditState(state => ({ ...state, description: event.target.value }))} />
                                        </label>
                                    </div>
                                </fieldset>
                                <fieldset disabled={editBusy || !editEligible} className="border rounded-lg p-3">
                                    <legend className="px-1 font-semibold">Scheduling</legend>
                                    <div className="grid sm:grid-cols-2 gap-3">
                                        <PriorityPicker label="Priority" value={editState.priority}
                                            onChange={priority => setEditState(state => ({ ...state, priority }))} />
                                        <label className="text-sm">Scheduled time (local)
                                            <input className="sf-input mt-1 block w-full" type="datetime-local" value={editState.schedule}
                                                onChange={event => setEditState(state => ({ ...state, schedule: event.target.value }))} />
                                        </label>
                                    </div>
                                </fieldset>
                                {(editDetails.dispatchMode ?? editTarget.dispatchMode) === "MANUAL" && <p className="sf-muted text-xs">
                                    Saving clears any pending Assign when clear request. Select a robot again after editing.
                                </p>}
                            </>}
                        </div>
                        <footer className="flex justify-end flex-wrap gap-2 px-5 py-3 border-t border-[var(--border-subtle)]">
                            <button type="button" className="sf-button" disabled={editBusy} onClick={() => setEditTarget(null)}>Cancel</button>
                            <button type="submit" className="sf-button sf-button-primary"
                                disabled={editBusy || !editEligible || !editCatalog || !!editCatalogError}>
                                {editBusy && editDetails ? "Saving…" : "Save changes"}
                            </button>
                        </footer>
                    </form>
                </ModalShell>
            )}

            {packageLabel && <ModalShell title="Package QR" sub={packageLabel.taskCode} onClose={() => setPackageLabel(null)} width={400}>
                <div className="p-6 flex flex-col items-center gap-3">
                    <QRCodeCanvas ref={packageQrCanvas} value={packageLabel.packageCode} size={248} marginSize={4} level="M"
                        role="img" aria-label="Package QR code" style={{ maxWidth: "100%", height: "auto" }} />
                    <p className="text-sm font-mono break-all">{packageLabel.packageCode}</p>
                    <button type="button" className="sf-button sf-button-primary" onClick={() => {
                        const canvas = packageQrCanvas.current;
                        if (!canvas) return;
                        const link = document.createElement("a");
                        link.download = `${packageLabel.taskCode}-package-qr.png`;
                        link.href = canvas.toDataURL("image/png");
                        link.click();
                    }}>Download PNG</button>
                </div>
            </ModalShell>}

            {requeueTarget && <ModalShell title="Requeue cancelled task" sub={`${requeueTarget.id} · ${requeueTarget.pickup} → ${requeueTarget.delivery}`}
                busy={requeueBusy} onClose={() => setRequeueTarget(null)} width={520}>
                <form className="p-6 space-y-4" onSubmit={event => { event.preventDefault(); void confirmRequeue(); }}>
                    <p className="sf-muted text-sm">This returns the task to QUEUED after cancellation is safely completed. AUTO may assign after a minimum 30-second wait; MANUAL waits for your selection. Existing future schedules are kept. Robot return and charging continue independently.</p>
                    <InputField label="Requeue reason" value={requeueReason} onChange={setRequeueReason} placeholder="For example: goods are ready for another delivery attempt" autoFocus />
                    <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={goodsAtPickup} onChange={e => setGoodsAtPickup(e.target.checked)} className="mt-1" />
                        I confirm the goods are available at the original pickup point: {requeueTarget.pickup}.</label>
                    {requeueError && <p role="alert" className="sf-notice sf-notice-danger">{requeueError}</p>}
                    <div className="flex justify-end gap-3"><button type="button" className="sf-button" disabled={requeueBusy} onClick={() => setRequeueTarget(null)}>Back</button>
                        <button type="submit" className="sf-button sf-button-primary" disabled={requeueBusy || !goodsAtPickup || !requeueReason.trim() || requeueReason.trim().length > 400}>{requeueBusy ? "Requeuing…" : "Confirm requeue"}</button></div>
                </form>
            </ModalShell>}

            {/* ══ Delete Confirm ══ */}
            {deleteTarget && (
                <ModalShell title="Confirm Deletion" sub={deleteTarget.status === "CANCELLED" ? "Remove from the operations list; mission and audit history stay available." : "This action cannot be undone."} busy={isDeleting} onClose={() => { setDeleteTarget(null); setDeleteError(""); }} width={440}>
                    <div className="p-6 text-center">
                        <div
                            className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4"
                            style={{
                                background: "rgba(239,68,68,0.12)",
                                border: "1px solid rgba(239,68,68,0.3)",
                                color: "#f87171",
                            }}
                        >
                            <Icon d={IC.trash} size={24} />
                        </div>
                        <p className="text-[13px] leading-relaxed mb-6" style={{ color: "var(--text-muted)" }}>
                            {deleteTarget.status === "CANCELLED" ? "Remove this cancelled task from the operations list?" : "You are about to permanently delete"} <br />
                            <strong style={{ color: "var(--text-primary)" }}>{deleteTarget.id}</strong>.
                        </p>
                        {deleteError && <p role="alert" className="mb-4 rounded-lg p-3 text-[12px] text-red-400 bg-red-500/10">{deleteError}</p>}
                        <div className="flex gap-3">
                            <button
                                autoFocus
                                type="button"
                                disabled={isDeleting}
                                onClick={() => { setDeleteTarget(null); setDeleteError(""); }}
                                className="flex-1 py-2.5 rounded-lg text-[13px] font-semibold transition-all hover:-translate-y-0.5 hover:shadow-md hover:brightness-110 active:scale-95 active:translate-y-0 duration-200 disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:scale-100 disabled:hover:shadow-none"
                                style={{
                                    background: "var(--surface-3)",
                                    color: "var(--text-muted)",
                                    border: "1px solid var(--border-medium)",
                                }}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={isDeleting}
                                onClick={confirmDelete}
                                className="flex-1 py-2.5 rounded-lg text-[13px] font-bold transition-all hover:-translate-y-0.5 hover:shadow-lg hover:brightness-110 active:scale-95 active:translate-y-0 duration-200 disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:scale-100 disabled:hover:shadow-none"
                                style={{
                                    background: "rgba(239,68,68,0.15)",
                                    color: "#f87171",
                                    border: "1px solid rgba(239,68,68,0.4)",
                                }}
                            >
                                {isDeleting ? "Deleting..." : deleteTarget.status === "CANCELLED" ? "Delete cancelled task" : "Delete Permanently"}
                            </button>
                        </div>
                    </div>
                </ModalShell>
            )}

            {assignTarget && (
                <TaskAssignmentModal task={assignTarget} availabilityVersion={availabilityVersion} onClose={() => setAssignTarget(null)} onAssigned={async (result) => {
                    const display = result.robotCode || `R${result.robotId}`;
                    if (!result.deferred) setTaskRobot(result.taskId, display);
                    setAssignTarget(null);
                    setToast({ msg: result.deferred ? `Task stays queued for ${display} until the stations are clear.` :
                        `Assigned ${display} successfully.`, type: "success" });
                }} />
            )}
            {/* ══ Toast ══ */}
            {toast && <ToastEl msg={toast.msg} type={toast.type} onDone={() => setToast(null)} />}
        </div>
    );
}

// ─── Reusable theme-aware form components ────────────────────────────────────

function TaskAssignmentModal({ task, onClose, onAssigned, availabilityVersion }: {
    task: Task; availabilityVersion: number; onClose: () => void; onAssigned: (result: ManualAssignTaskResponse) => Promise<void>;
}) {
    const reloadAvailability = useRef<(() => Promise<void>) | null>(null);
    const versionSeen = useRef(availabilityVersion);
    const [robots, setRobots] = useState<AvailableRobot[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const inFlight = useRef(false);
    const [error, setError] = useState("");
    const [selected, setSelected] = useState("");
    const [retry, setRetry] = useState(0);
    const id = useId();
    const selectedRobot = robots.find(robot => String(robot.robotId) === selected);
    const pendingRobot = robots.find(robot => robot.assignWhenClearPending);
    const canSelect = (robot: AvailableRobot) => robot.isEligible || robot.canAssignWhenClear;
    const visibleRobots = robots.filter(robot => robot.robotId != null);
    const eligibleCount = visibleRobots.filter(robot => robot.isEligible).length;
    const waitingCount = visibleRobots.filter(robot => !robot.isEligible && robot.canAssignWhenClear).length;
    const reasonsFor = (robot: AvailableRobot) =>
        (robot.ineligibilityReason || "").split(";").map(reason => reason.trim()).filter(Boolean);
    // Show shared blockers once instead of repeating long backend messages on every card.
    const commonReasons = visibleRobots.length > 1 && visibleRobots.every(robot => !robot.isEligible)
        ? [...new Set(reasonsFor(visibleRobots[0]))].filter(reason =>
            visibleRobots.every(robot => reasonsFor(robot).includes(reason)))
        : [];
    const sortedRobots = [...visibleRobots].sort((a, b) =>
        Number(b.isEligible) - Number(a.isEligible) ||
        Number(!!b.canAssignWhenClear) - Number(!!a.canAssignWhenClear) ||
        a.id.localeCompare(b.id, undefined, { numeric: true }));

    const previewRobot = selectedRobot ?? sortedRobots.find(canSelect) ?? sortedRobots.find(robot =>
        robot.energyEstimate?.decision === "INSUFFICIENT" || robot.energyEstimate?.decision === "RECHARGE_PENDING");

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError("");
        if (task.taskId == null) {
            setError("Missing backend task ID. Reload the task list.");
            setLoading(false);
            return;
        }
        let fetching = false;
        const load = async () => {
            if (fetching || inFlight.current) return;
            fetching = true;
            try {
                const items = await getAvailableRobotsForTask(task.taskId!, true);
                if (active && !inFlight.current) {
                    setRobots(items);
                    setError("");
                    setSelected(previous => items.some(r => canSelect(r) && String(r.robotId) === previous) ? previous : "");
                }
            } catch (err) {
                if (active && !inFlight.current) {
                    setRobots([]);
                    setSelected("");
                    setError((err as Error).message || "Unable to load available robots.");
                }
            } finally { fetching = false; if (active) setLoading(false); }
        };
        reloadAvailability.current = load;
        void load();
        return () => { active = false; reloadAvailability.current = null; };
    }, [task.taskId, retry]);

    useEffect(() => {
        if (versionSeen.current === availabilityVersion) return;
        const timer = window.setTimeout(() => {
            versionSeen.current = availabilityVersion;
            void reloadAvailability.current?.();
        }, 300);
        return () => window.clearTimeout(timer);
    }, [availabilityVersion]);

    return (
        <ModalShell title="Assign Robot" sub={`Task ${task.id}`} onClose={onClose} busy={busy} width={720} bounded>
            <form className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-busy={loading || busy} onSubmit={async event => {
                event.preventDefault();
                const robotId = Number(selected);
                if (inFlight.current || task.taskId == null || !selectedRobot || !canSelect(selectedRobot)) return;
                const defer = !selectedRobot.isEligible;
                inFlight.current = true;
                setBusy(true);
                setError("");
                try {
                    const latest = await getAvailableRobotsForTask(task.taskId, true);
                    setRobots(latest);
                    if (!latest.some(robot => robot.robotId === robotId && (robot.isEligible || (defer && robot.canAssignWhenClear)))) {
                        setSelected("");
                        throw new Error("Selected robot is no longer eligible or connected. Select another robot.");
                    }
                    const result = await assignRobotToTask(task.taskId, robotId, defer);
                    inFlight.current = false;
                    setBusy(false);
                    await onAssigned(result);
                    return;
                } catch (err) {
                    setSelected("");
                    setError((err as { message?: string })?.message || "Assignment failed. Reload available robots and try again.");
                    inFlight.current = false;
                    setBusy(false);
                    return;
                }
            }}>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6 space-y-4">
                <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 rounded-xl border p-4"
                    style={{ borderColor: "var(--border-subtle)", background: "var(--surface-3)" }}>
                    <div className="min-w-0"><span className="sf-muted block text-xs">Pickup</span><strong className="block break-words text-sm">{task.pickup}</strong></div>
                    <span className="sf-muted" aria-hidden="true">→</span>
                    <div className="min-w-0 text-right"><span className="sf-muted block text-xs">Delivery</span><strong className="block break-words text-sm">{task.delivery}</strong></div>
                </div>
                <dl className="grid grid-cols-3 gap-2" aria-label="Robot availability summary">
                    {[{ label: "Available now", count: eligibleCount }, { label: "When clear", count: waitingCount },
                        { label: "Unavailable", count: visibleRobots.length - eligibleCount - waitingCount }].map(stat => (
                        <div key={stat.label} className="rounded-lg border px-3 py-2" style={{ borderColor: "var(--border-subtle)", background: "var(--surface-3)" }}>
                            <dt className="sf-muted text-xs">{stat.label}</dt>
                            <dd className={`mt-0.5 text-lg font-semibold tabular-nums ${stat.label === "Available now" && stat.count ? "text-[var(--primary)]" : ""}`}>{loading ? "—" : stat.count}</dd>
                        </div>
                    ))}
                </dl>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3 className="text-sm font-semibold">Choose a robot</h3>
                    <button autoFocus type="button" disabled={busy || loading} onClick={() => setRetry(value => value + 1)} className="sf-button text-xs" aria-label="Reload robots">
                        <Icon d={IC.refresh} size={14} />{loading ? "Loading..." : "Reload Robots"}
                    </button>
                </div>
                {commonReasons.length > 0 && <div className="sf-notice text-xs break-words" role="status">
                    <strong className="block mb-1">Shared availability blockers</strong>
                    <ul className="space-y-1">{commonReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
                </div>}
                {pendingRobot && <div className="rounded-lg border p-3 text-sm" role="status">
                    Waiting for {pendingRobot.id}{pendingRobot.ineligibilityReason ? ` · ${pendingRobot.ineligibilityReason}` : ""}.
                    <button type="button" disabled={busy || task.taskId == null} className="sf-button mt-2" onClick={async () => {
                        if (inFlight.current || task.taskId == null) return;
                        inFlight.current = true;
                        setBusy(true);
                        setError("");
                        try {
                            await cancelDeferredAssignment(task.taskId);
                            setRetry(value => value + 1);
                        } catch (err) {
                            setError((err as Error).message || "Could not cancel the waiting assignment.");
                        } finally {
                            inFlight.current = false;
                            setBusy(false);
                        }
                    }}>Cancel waiting assignment</button>
                </div>}
                {error && <p role="alert" className="text-[12px] text-red-400">{error}</p>}
                {loading && <p role="status" className="text-xs">Loading available robots...</p>}
                {!loading && !error && !visibleRobots.some(canSelect) && <p className="sf-notice text-xs" role="status">No available robots for this task. Resolve the blockers, then reload the robot list.</p>}
                <fieldset disabled={busy || loading} className="min-w-0 space-y-3">
                    <legend className="sr-only">Available Robot</legend>
                    {sortedRobots.map(robot => {
                        const selectable = canSelect(robot);
                        const checked = String(robot.robotId) === selected;
                        const reasons = reasonsFor(robot).filter(reason => !commonReasons.includes(reason));
                        const status = robot.isEligible ? "Available now" : robot.canAssignWhenClear ? "When clear" : "Unavailable";
                        const showForecast = robot === previewRobot;
                        return <div key={robot.robotId} className="min-w-0 overflow-hidden rounded-xl border transition-colors"
                            style={{ borderColor: checked ? "var(--primary)" : "var(--border-medium)", background: "var(--surface-2)" }}>
                            <label className={`flex min-w-0 items-start gap-3 px-4 py-3 ${selectable ? "cursor-pointer hover:bg-[var(--surface-3)]" : "cursor-not-allowed"}`}>
                                <input type="radio" name={id} value={robot.robotId!} checked={checked} disabled={!selectable}
                                    onChange={() => setSelected(String(robot.robotId))} aria-label={`Select robot ${robot.id}`}
                                    className="mt-1 h-4 w-4 shrink-0 accent-[var(--primary)]" />
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="break-words text-base font-bold">{robot.id}</span>
                                        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${robot.isEligible
                                            ? "bg-emerald-500/15 text-emerald-300 [.light_&]:text-emerald-800"
                                            : robot.canAssignWhenClear ? "bg-amber-500/15 text-amber-200 [.light_&]:text-amber-800"
                                                : "sf-muted bg-[var(--surface-3)]"}`}>{status}</span>
                                    </div>
                                    {(!robot.energyEstimate || !showForecast) && <p className="sf-muted mt-1 text-xs">
                                        {robot.battery == null ? "Battery unknown" : `Battery ${Math.round(robot.battery)}%`}
                                        {robot.energyEstimate?.decision === "SUFFICIENT" && " · Enough for this task"}
                                    </p>}
                                </div>
                            </label>
                            {!robot.isEligible && <div className="px-4 pb-3 text-xs break-words">
                                <p className="sf-muted">{reasons[0] ?? (commonReasons.length ? "The shared reason above applies to this robot." : "Robot is currently unavailable for this task.")}</p>
                                {reasons.length > 1 && <details className="mt-1">
                                    <summary className="cursor-pointer font-medium">More reasons for {robot.id}</summary>
                                    <ul className="sf-muted mt-1 list-disc space-y-1 pl-4">{reasons.slice(1).map(reason => <li key={reason}>{reason}</li>)}</ul>
                                </details>}
                            </div>}
                            {robot.energyEstimate && (showForecast ? <EnergyEstimateView estimate={robot.energyEstimate} /> : selectable &&
                                <details className="border-t px-4 py-2.5 text-xs" style={{ borderColor: "var(--border-subtle)" }}>
                                    <summary className="cursor-pointer font-medium">View task estimate</summary>
                                    <EnergyEstimateView estimate={robot.energyEstimate} />
                                </details>)}
                            {showForecast && !robot.energyEstimate && selectable && <p className="sf-muted px-4 pb-3 text-xs">Battery and time estimate unavailable.</p>}
                        </div>;
                    })}
                </fieldset>
                </div>
                <div className="shrink-0 border-t p-4 sm:px-6 space-y-3" style={{ borderColor: "var(--border-subtle)", background: "var(--surface-1)" }}>
                    <p className="text-xs break-words" style={{ color: "var(--text-muted)" }}>
                        {selectedRobot ? selectedRobot.isEligible ? `Assign this task to ${selectedRobot.id}.` :
                            `${selectedRobot.id} selected. Task stays queued until stations are clear and the robot is eligible.` : "Select an available robot to continue."}
                    </p>
                    <div className="flex flex-wrap justify-end gap-3">
                    <button type="button" disabled={busy} onClick={onClose} className="sf-button">Cancel</button>
                    <button type="submit" disabled={busy || loading || !selectedRobot || !canSelect(selectedRobot)} className="sf-button sf-button-primary">
                        {busy ? "Saving..." : selectedRobot && !selectedRobot.isEligible && selectedRobot.canAssignWhenClear ? "Assign when clear" : "Confirm Assignment"}
                    </button>
                    </div>
                </div>
            </form>
        </ModalShell>
    );
}

// ─── Modal Shell with CSS Animation State ────────────────────────────────────

function ModalShell({
    title, sub, onClose, children, width = 480, open = true, busy = false, bounded = false, initialFocusId,
}: { title: string; sub?: string; onClose: () => void; children: React.ReactNode; width?: number; open?: boolean; busy?: boolean; bounded?: boolean; initialFocusId?: string }) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const titleId = useId();
    const descriptionId = useId();

    // Manage animation state independent of actual DOM mounting
    const [show, setShow] = useState(false);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (open) {
            dialog.showModal();
            const initialFocus = initialFocusId ? document.getElementById(initialFocusId) : dialog.querySelector<HTMLElement>("[autofocus]");
            if (initialFocus && dialog.contains(initialFocus)) initialFocus.focus();
            // Double rAF ensures the display block applies before transitioning scale/opacity
            let secondFrame = 0;
            const firstFrame = requestAnimationFrame(() => {
                secondFrame = requestAnimationFrame(() => setShow(true));
            });
            return () => {
                cancelAnimationFrame(firstFrame);
                cancelAnimationFrame(secondFrame);
                if (!dialog.isConnected && trigger?.isConnected) trigger.focus();
            };
        } else {
            setShow(false);
            // Wait for transition to complete before actually closing the native dialog
            const timer = setTimeout(() => {
                dialog.close();
                if (trigger?.isConnected) trigger.focus();
            }, 200);
            return () => clearTimeout(timer);
        }
    }, [open, initialFocusId]);

    return (
        <dialog
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={sub ? descriptionId : undefined}
            onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
            onKeyDown={event => {
                if (event.key !== "Tab") return;
                const dialog = event.currentTarget;
                const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
                    'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])'
                )).filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0);
                const first = controls[0], last = controls[controls.length - 1];
                if (!first) {
                    event.preventDefault();
                    dialog.focus();
                } else if (event.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement as HTMLElement))) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement as HTMLElement))) {
                    event.preventDefault();
                    first.focus();
                }
            }}
            className="m-auto p-0 bg-transparent backdrop:bg-black/75 backdrop:backdrop-blur-sm outline-none"
            style={{ width: `min(${width}px, calc(100vw - 32px))`, color: "var(--text-primary)" }}
        >
            <div
                className={`w-full rounded-2xl overflow-hidden transition-all duration-200 ease-out ${bounded ? "flex flex-col max-h-[calc(100dvh-64px)]" : ""}`}
                style={{
                    background: "var(--surface-2)",
                    border: "1px solid var(--border-medium)",
                    boxShadow: "0 32px 80px rgba(0,0,0,0.6)",
                    opacity: show ? 1 : 0,
                    transform: show ? "scale(1) translateY(0)" : "scale(0.95) translateY(10px)",
                }}
                onClick={(e) => e.stopPropagation()}
            >
                <div
                    className="flex shrink-0 items-start justify-between gap-3 px-6 py-5"
                    style={{ borderBottom: "1px solid var(--border-subtle)", background: "var(--surface-1)" }}
                >
                    <div className="min-w-0 break-words">
                        <h2 id={titleId} className="text-[15px] font-bold" style={{ color: "var(--text-primary)" }}>{title}</h2>
                        {sub && <p id={descriptionId} className="font-mono text-[11px] mt-0.5" style={{ color: "var(--text-muted)" }}>{sub}</p>}
                    </div>
                    <button
                        type="button"
                        aria-label="Close"
                        disabled={busy}
                        onClick={onClose}
                        className="w-7 h-7 shrink-0 rounded-lg flex items-center justify-center transition-all hover:scale-110 hover:brightness-125 active:scale-95 duration-200 disabled:opacity-50"
                        style={{
                            background: "var(--surface-3)",
                            color: "var(--text-muted)",
                            border: "1px solid var(--border-medium)",
                        }}
                    >
                        <Icon d={IC.x} size={14} />
                    </button>
                </div>
                {children}
            </div>
        </dialog>
    );
}

function InputField({
    label, value, onChange, placeholder, autoFocus = false,
}: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean }) {
    const id = useId();
    return (
        <div>
            <label
                htmlFor={id}
                className="block font-mono text-[10px] font-bold uppercase tracking-wider mb-1.5"
                style={{ color: "var(--text-faint)" }}
            >
                {label}
            </label>
            <input
                id={id}
                autoFocus={autoFocus}
                type="text"
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder={placeholder}
                className="w-full px-3 py-2.5 rounded-lg text-[13px] focus-visible:outline-2 focus-visible:outline-cyan-400 transition-colors"
                style={{
                    background: "var(--surface-3)",
                    border: "1px solid var(--border-medium)",
                    color: "var(--text-primary)",
                }}
            />
        </div>
    );
}

function ReadOnlyField({ label, value }: { label: string; value: string }) {
    return (
        <div>
            <p
                className="block font-mono text-[10px] font-bold uppercase tracking-wider mb-1.5"
                style={{ color: "var(--text-faint)" }}
            >
                {label}
            </p>
            <div
                className="px-3 py-2.5 rounded-lg text-[13px]"
                style={{
                    background: "var(--surface-3)",
                    border: "1px dashed var(--border-medium)",
                    color: "var(--text-muted)",
                }}
            >
                {value}
            </div>
        </div>
    );
}

function PriorityPicker({
    value, onChange, label,
}: { value: Priority; onChange: (p: Priority) => void; label: string }) {
    const colors: Record<Priority, string> = { HIGH: "#f87171", MEDIUM: "#fbbf24", LOW: "#94a3b8" };
    const name = useId();
    return (
        <fieldset>
            <legend
                className="block font-mono text-[10px] font-bold uppercase tracking-wider mb-2"
                style={{ color: "var(--text-faint)" }}
            >
                {label}
            </legend>
            <div className="flex gap-2.5">
                {(["HIGH", "MEDIUM", "LOW"] as Priority[]).map((p) => {
                    const selected = value === p;
                    const color = colors[p];
                    return (
                        <label
                            key={p}
                            className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg text-[11px] font-mono font-bold transition-all cursor-pointer hover:brightness-110 active:scale-95 duration-200"
                            style={{
                                background: selected ? `${color}20` : "var(--surface-3)",
                                border: `2px solid ${selected ? color : "var(--border-medium)"}`,
                                color: selected ? color : "var(--text-faint)",
                            }}
                        >
                            <input type="radio" name={name} value={p} checked={selected} onChange={() => onChange(p)} className="accent-cyan-400" />
                            {p}
                        </label>
                    );
                })}
            </div>
        </fieldset>
    );
}

function ToastEl({
    msg, type, onDone,
}: { msg: string; type: "success" | "error" | "info"; onDone: () => void }) {
    const [visible, setVisible] = useState(true);
    useEffect(() => {
        const t = setTimeout(() => { setVisible(false); setTimeout(onDone, 200); }, 3000);
        return () => clearTimeout(t);
    }, [onDone]);

    const colors = {
        success: { bg: "rgba(34,197,94,0.12)", border: "rgba(34,197,94,0.4)", color: "#22c55e", icon: IC.check },
        error: { bg: "rgba(239,68,68,0.12)", border: "rgba(239,68,68,0.4)", color: "#ef4444", icon: IC.x },
        info: { bg: "rgba(99,102,241,0.12)", border: "rgba(99,102,241,0.4)", color: "#818cf8", icon: IC.info },
    };
    const c = colors[type];

    return (
        <div
            className="fixed bottom-6 right-6 z-[200] flex items-center gap-2.5 px-4 py-3 rounded-xl transition-all duration-300"
            style={{
                background: "var(--surface-2)",
                border: `1px solid ${c.border}`,
                boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
                opacity: visible ? 1 : 0,
                transform: visible ? "translateY(0)" : "translateY(20px)",
                minWidth: 280,
            }}
        >
            <span
                className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                style={{ background: c.bg, color: c.color }}
            >
                <Icon d={c.icon} size={14} />
            </span>
            <span className="text-[13px]" style={{ color: "var(--text-primary)" }}>{msg}</span>
        </div>
    );
}
