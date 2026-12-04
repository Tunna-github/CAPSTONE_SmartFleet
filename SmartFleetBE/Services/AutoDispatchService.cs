
using System.Data;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using SmartFleetBE.Constants;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

// Select the best eligible robot when a new task is created.
// Assignment, Mission and MQTT Outbox are saved atomically.
public sealed class AutoDispatchService(
    IServiceScopeFactory scopeFactory,
    IConfiguration configuration,
    FleetRealtimePublisher realtime,
    ILogger<AutoDispatchService> logger, TimeProvider? clock = null)
{
    private const decimal MinimumBatteryPercent = 20m;
    private const int MaxAttempts = 3;

    public async Task<bool> TryAssignNextAsync(CancellationToken cancellationToken = default)
    {
        using var scope = scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<SmartFleetDbContext>();
        var now = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime;
        var due = await db.TransportTasks.AsNoTracking().Where(t => t.DispatchMode == "AUTO" &&
            (t.TaskStatus == TransportTaskStatuses.Queued || t.TaskStatus == TransportTaskStatuses.Critical) &&
            (t.ScheduledTime == null || t.ScheduledTime <= now))
            .OrderByDescending(t => t.TaskStatus == TransportTaskStatuses.Critical)
            .ThenByDescending(t => t.PriorityLevel).ThenBy(t => t.ScheduledTime)
            .ThenBy(t => t.CreatedAt).ThenBy(t => t.TaskId).Select(t => t.TaskId).ToListAsync(cancellationToken);
        foreach (var id in due)
            if (await TryAssignAsync(id, cancellationToken)) return true;
        return false;
    }

    public async Task<bool> TryAssignAsync(
        long taskId,
        CancellationToken cancellationToken = default)
    {
        // DB payload limits may contain placeholder values.
        // Require an additional verified physical safety limit.                     
        var verifiedPayloadLimitKg =
            configuration.GetValue<decimal>(
                "AutoDispatch:VerifiedPayloadLimitKg");

        if (verifiedPayloadLimitKg <= 0m)
        {
            logger.LogWarning(
                "AUTO DISPATCH skipped Task {TaskId}: " +
                "AutoDispatch:VerifiedPayloadLimitKg " +
                "is not configured.",
                taskId);

            return false;
        }

        // Retry conflicts if multiple Tasks try to
        // reserve the same robot simultaneously.
        for (var attempt = 1;
             attempt <= MaxAttempts;
             attempt++)
        {
            cancellationToken.ThrowIfCancellationRequested();

            try
            {
                // Each attempt uses a fresh DbContext.
                using var scope = scopeFactory.CreateScope();

                var db = scope.ServiceProvider
                    .GetRequiredService<SmartFleetDbContext>();

                await using var transaction =
                    await db.Database.BeginTransactionAsync(
                        IsolationLevel.Serializable,
                        cancellationToken);

                if (!await MapSwitchGate.AllowsDispatch(db, configuration, cancellationToken)) return false;
                if (configuration.GetValue<bool>("Charging:Enabled"))
                    await DispatchChargingReservation.LockReadyAsync(db, taskId, null, cancellationToken);

                // ======================================
                // STEP 1: LOAD TASK
                // ======================================

                var task = await db.TransportTasks
                    .SingleOrDefaultAsync(
                        t => t.TaskId == taskId,
                        cancellationToken);

                if (task is null ||
                    task.TaskStatus is not (TransportTaskStatuses.Queued or TransportTaskStatuses.Critical))
                {
                    logger.LogInformation(
                        "AUTO DISPATCH skipped Task {TaskId}: " +
                        "task does not exist or is not QUEUED.",
                        taskId);

                    return false;
                }

                if (task.PayloadWeightKg is not > 0m)
                {
                    logger.LogInformation(
                        "AUTO DISPATCH skipped Task {TaskId}: " +
                        "payload weight must be greater than zero.",
                        taskId);

                    return false;
                }
                if (!await TaskLocationPolicy.IsValidAsync(db, taskId, cancellationToken)) return false;
                if (configuration.GetValue<bool>("DemoRoute:Enabled") && !await TaskLocationPolicy.HasVerificationQrAsync(db, taskId, cancellationToken)) return false;

                if (task.DispatchMode != "AUTO" || await db.TaskInterventions.AnyAsync(c =>
                    c.TaskId == taskId && (c.Paused || c.State != "NORMAL"), cancellationToken))
                    return false;

                var now = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime;
                var weightKg = task.PayloadWeightKg.Value;
                var presenceCutoff = now.AddSeconds(-RobotPresencePolicy.TimeoutSeconds(configuration));
                var presenceFuture = now.AddSeconds(5);

                // Do not dispatch future scheduled tasks.
                if (task.ScheduledTime is { } scheduled &&
                    scheduled > now)
                {
                    logger.LogInformation(
                        "AUTO DISPATCH skipped Task {TaskId}: " +
                        "scheduled time is in the future.",
                        taskId);

                    return false;
                }

                // Check verified physical payload limit.
                if (weightKg > verifiedPayloadLimitKg)
                {
                    logger.LogInformation(
                        "AUTO DISPATCH skipped Task {TaskId}: " +
                        "weight {Weight} kg exceeds " +
                        "verified limit {Limit} kg.",
                        taskId,
                        weightKg,
                        verifiedPayloadLimitKg);

                    return false;
                }

                // ======================================
                // STEP 2: PREVENT DUPLICATE ASSIGNMENT
                // ======================================

                var taskHasActiveAssignment =
                    await db.TaskAssignments.AnyAsync(
                        a => a.TaskId == taskId &&
                             a.AssignmentStatus == "ACTIVE",
                        cancellationToken);

                if (taskHasActiveAssignment)
                {
                    logger.LogInformation(
                        "AUTO DISPATCH skipped Task {TaskId}: " +
                        "Task already has an ACTIVE assignment.",
                        taskId);

                    return false;
                }

                // ======================================
                // STEP 3: FIND THE BEST ELIGIBLE ROBOT
                // ======================================

                var allowedTypes = DispatchRobotTypePolicy.AllowedTypes(configuration,await DemoFleetModePolicy.Read(db,configuration,cancellationToken));
                var chargingEnabled = configuration.GetValue<bool>("Charging:Enabled");
                var candidates = await db.Robots
                    .Where(r => (!db.StationBerths.Any(b => b.RobotId == r.RobotId) ||
                        (chargingEnabled && db.ChargingJobs.Any(j => j.RobotId == r.RobotId && j.State == "READY"))) &&
                        // Same warehouse
                        r.WarehouseId == task.WarehouseId &&

                        // Physical and enabled robot
                        allowedTypes.Contains(r.RobotType) &&
                        r.IsActive &&

                        // Robot must be online and free
                        r.ConnectionStatus == "ONLINE" &&
                        r.OperationalStatus == "AVAILABLE" &&
                        r.LastHeartbeatTime >= presenceCutoff && r.LastHeartbeatTime <= presenceFuture &&
                        r.LastTelemetryTime >= presenceCutoff && r.LastTelemetryTime <= presenceFuture &&

                        // A recovered task must move to another robot, even if a failed one was restored.
                        !db.TaskAssignments.Any(a => a.TaskId == taskId && a.RobotId == r.RobotId &&
                            a.AssignmentStatus == "FAILED") &&

                        // Minimum battery
                        r.BatteryPercent != null &&
                        r.BatteryPercent >=
                            MinimumBatteryPercent &&

                        // Robot-specific payload capacity
                        r.MaxPayloadWeightKg >= weightKg &&

                        // Robot must not have active tasks
                        !db.TaskAssignments.Any(a =>
                            a.RobotId == r.RobotId &&
                            a.AssignmentStatus == "ACTIVE") &&

                        // Robot must not be under maintenance
                        !db.RobotMaintenanceRecords.Any(m =>
                            m.RobotId == r.RobotId &&
                            (
                                m.MaintenanceStatus ==
                                    "SCHEDULED" ||
                                m.MaintenanceStatus ==
                                    "IN_PROGRESS"
                            )) &&

                        // No unresolved severe incidents
                        !db.RobotIncidents.Any(i =>
                            i.RobotId == r.RobotId &&
                            !i.IsResolved &&
                            (
                                i.Severity == "ERROR" || i.Severity == "FATAL" || i.Severity == "HIGH" ||
                                i.Severity == "CRITICAL"
                            )))
                    .OrderByDescending(r => r.BatteryPercent)
                    .ThenBy(r => r.RobotId)
                    .ToListAsync(cancellationToken);

                var routes = configuration.GetValue<bool>("DemoRoute:Enabled")
                    ? scope.ServiceProvider.GetService<QrDemoRouteService>() : null;
                if (routes != null && await TaskLocationPolicy.SynchronizeRouteAsync(db, taskId, routes, cancellationToken) != null) return false;
                var reservations = routes != null ? await DispatchStationAvailability.Reservations(db, task, cancellationToken) : [];
                var energy=new EnergyPlanningService(db,configuration,routes);
                Robot? robot=null; TaskEnergyEstimate? energyEstimate=null;
                foreach(var candidate in candidates) {
                    if(configuration.GetValue<bool>("DemoRoute:Enabled") &&
                        (routes==null || DispatchStationAvailability.BlockReason(routes, task, candidate.RobotCode, reservations) != null ||
                         !routes.CanDispatchTask(taskId,candidate.RobotCode,out _,task.WarehouseId)))continue;
                    var estimate=await energy.Estimate(task,candidate,cancellationToken);
                    if(energy.Blocks(candidate,estimate)) { await energy.Alert(task,candidate,estimate,cancellationToken);continue; }
                    robot=candidate;energyEstimate=estimate;break;
                }

                if (robot is null)
                {
                    if(energy.Enabled) { await db.SaveChangesAsync(cancellationToken); await transaction.CommitAsync(cancellationToken); }
                    logger.LogInformation(
                        "AUTO DISPATCH: no eligible robot " +
                        "for Task {TaskId}. " +
                        "Task remains QUEUED.",
                        taskId);

                    return false;
                }

                // ======================================
                // STEP 4: CREATE AUTO ASSIGNMENT
                // ======================================

                var assignment = new TaskAssignment
                {
                    TaskId = task.TaskId,
                    RobotId = robot.RobotId,

                    AssignmentType = "AUTO",
                    AssignedBy = null,

                    AssignmentStatus = "ACTIVE",

                    BatteryPercentAtAssignment =
                        robot.BatteryPercent,

                    WorkloadAtAssignment = 0,

                    AssignmentReason =
                        $"Automatically assigned " +
                        $"{task.TaskTrackingCode} to " +
                        $"{robot.RobotCode} " +
                        $"(highest eligible battery).",

                    AssignedAt = now
                };

                db.TaskAssignments.Add(assignment);

                // ======================================
                // STEP 5: TASK QUEUED -> ASSIGNED
                // ======================================

                var previousTaskStatus = task.TaskStatus;

                task.TaskStatus =
                    TransportTaskStatuses.Assigned;

                task.AssignedAt = now;

                db.TaskStatusHistories.Add(
                    new TaskStatusHistory
                    {
                        TaskId = task.TaskId,

                        PreviousStatus = previousTaskStatus,

                        NewStatus =
                            TransportTaskStatuses.Assigned,

                        ChangedBy = null,

                        Reason =
                            $"AUTO assignment to " +
                            $"{robot.RobotCode}.",

                        ChangedAt = now
                    });

                // ======================================
                // STEP 6: ROBOT AVAILABLE -> BUSY
                // ======================================

                var previousRobotStatus =
                    robot.OperationalStatus;

                robot.OperationalStatus = "BUSY";
                robot.UpdatedAt = now;

                db.RobotStatusHistories.Add(
                    new RobotStatusHistory
                    {
                        RobotId = robot.RobotId,

                        PreviousOperationalStatus =
                            previousRobotStatus,

                        NewOperationalStatus = "BUSY",

                        Reason =
                            $"AUTO assignment to " +
                            $"{task.TaskTrackingCode}.",

                        ChangedAt = now
                    });

                // ======================================
                // STEP 7: CREATE MISSION
                // ======================================

                var mission = new Mission
                {
                    MissionCode =
                        $"TMP-{Guid.NewGuid():N}",

                    Assignment = assignment,

                    MissionStatus = "INITIALIZING",

                    TotalDistanceMeters = 0m,
                    TotalDurationSeconds = 0,

                    CreatedAt = now
                };

                db.Missions.Add(mission);

                // Obtain generated IDs inside transaction.
                await db.SaveChangesAsync(
                    cancellationToken);

                // Same mission-code convention as main.
                mission.MissionCode =
                    $"M{mission.MissionId:000}";

                db.MissionStatusHistories.Add(
                    new MissionStatusHistory
                    {
                        MissionId = mission.MissionId,

                        PreviousStatus = null,
                        NewStatus = "INITIALIZING",

                        Source = "SYSTEM",
                        ChangedBy = null,

                        Reason =
                            $"Created by AUTO dispatch of " +
                            $"{task.TaskTrackingCode}.",

                        ChangedAt = now
                    });

                // ======================================
                // STEP 8: CREATE MQTT OUTBOX COMMAND
                // ======================================

                // The existing Outbox Worker publishes
                // this command AFTER transaction commit.

                var topic =
                    $"smartfleet/robot/" +
                    $"{robot.RobotCode}/command";

                var payload = JsonSerializer.Serialize(
                    new
                    {
                        command = "EXECUTE_TASK",

                        taskId = task.TaskId,

                        assignmentId =
                            assignment.AssignmentId,

                        missionId = mission.MissionId,

                        // Existing JetRacer test movement
                        pattern = "CIRCLE"
                    });

                if (routes != null)
                {
                    try { payload = await MissionExecutionService.PrepareAsync(db, routes, assignment, cancellationToken); }
                    catch (InvalidOperationException ex) when (!IsRetryablePostgresConflict(ex))
                    { logger.LogWarning("Task {TaskId} route/verification setup is not ready: {Reason}", taskId, ex.Message); return false; }
                }
                try { await energy.Freeze(mission.MissionId,robot,energyEstimate,cancellationToken); }
                catch(InvalidOperationException ex) { logger.LogWarning("Task energy changed before dispatch: {Reason}",ex.Message);return false; }
                db.RobotCommandOutbox.Add(
                    new RobotCommandOutbox
                    {
                        AssignmentId =
                            assignment.AssignmentId,

                        Topic = topic,
                        Payload = payload,

                        CreatedAt = now
                    });

                // ======================================
                // STEP 9: SAVE AND COMMIT
                // ======================================

                if (chargingEnabled) await ChargingService.BeginDeparture(db, robot.RobotId, cancellationToken, routes);
                await OperationalAlertService.TaskMilestoneAsync(db, robot, task, mission.MissionId, false, now, cancellationToken);
                await db.SaveChangesAsync(
                    cancellationToken);

                await transaction.CommitAsync(
                    cancellationToken);

                logger.LogInformation(
                    "AUTO DISPATCH SUCCESS: " +
                    "TaskId={TaskId}, " +
                    "Robot={RobotCode}, " +
                    "Battery={Battery}%, " +
                    "AssignmentId={AssignmentId}, " +
                    "MissionId={MissionId}",
                    task.TaskId,
                    robot.RobotCode,
                    robot.BatteryPercent,
                    assignment.AssignmentId,
                    mission.MissionId);

                try
                {
                    await realtime.MissionUpdatedAsync(assignment.AssignmentId, cancellationToken);
                }
                catch (Exception publishError) when (publishError is not OperationCanceledException)
                {
                    logger.LogWarning(publishError,
                        "AUTO dispatch committed, SignalR broadcast failed.");
                }

                return true;
            }
            catch (Exception ex) when (
                IsRetryablePostgresConflict(ex) &&
                attempt < MaxAttempts)
            {
                logger.LogWarning(
                    ex,
                    "AUTO DISPATCH conflict for Task {TaskId}; " +
                    "retrying attempt {NextAttempt}/{MaxAttempts}.",
                    taskId,
                    attempt + 1,
                    MaxAttempts);
            }
        }

        return false;
    }

    private static bool IsRetryablePostgresConflict(
        Exception exception)
    {
        for (Exception? current = exception;
             current is not null;
             current = current.InnerException)
        {
            if (current is PostgresException pg &&
                (
                    pg.SqlState == "40001" ||
                    pg.SqlState == "40P01" ||
                    pg.SqlState == "23505"
                ))
            {
                return true;
            }
        }

        return false;
    }
}
