
using System.Data;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Constants;
using SmartFleetBE.DTOs.TransportTasks;
using SmartFleetBE.Model;
using SmartFleetBE.Services.Interfaces;
using SmartFleetBE.Services.Results;

namespace SmartFleetBE.Services;

public sealed class TaskDispatchService : ITaskDispatchService
{
    private const decimal MinimumBatteryPercent = 20m;

    private readonly SmartFleetDbContext _db;
    private readonly IConfiguration _configuration;
    private readonly QrDemoRouteService? _routes;
    private readonly ILogger<TaskDispatchService> _logger;
    private readonly FleetRealtimePublisher? _realtime;

    public TaskDispatchService(
        SmartFleetDbContext db,
        IConfiguration configuration,
        ILogger<TaskDispatchService> logger, QrDemoRouteService? routes = null, FleetRealtimePublisher? realtime = null)
    {
        _db = db;
        _configuration = configuration;
        _routes = routes;
        _logger = logger;
        _realtime = realtime;
    }

    // =====================================================
    // GET ROBOTS AVAILABLE FOR MANUAL ASSIGNMENT
    // =====================================================

    private IQueryable<TaskAssignment> FailedWithoutSafeReturn(long taskId)
    {
        var failures = _db.TaskAssignments.Where(a => a.TaskId == taskId && a.AssignmentStatus == "FAILED");
        if (!_configuration.GetValue<bool>("Charging:Enabled")) return failures;
        // Manual selection is an explicit retry, after a NEW camera-confirmed
        // recovery/docking cycle. An old READY cycle or AVAILABLE flag is insufficient.
        // AUTO keeps its independent rule excluding all robots that failed this task.
        return failures.Where(a => a.EndedAt == null || !_db.ChargingJobs.Any(j =>
            j.RobotId == a.RobotId && j.State == "READY" && j.StationId != null &&
            j.CreatedAt >= a.EndedAt && j.LastStoppedAt >= a.EndedAt &&
            _db.StationBerths.Any(b => b.RobotId == j.RobotId && b.StationId == j.StationId)));
    }

    public async Task<
        TransportTaskServiceResult<
            IReadOnlyCollection<AvailableRobotResponse>>>
        GetAvailableRobotsAsync(
            long taskId,
            CancellationToken cancellationToken = default, bool includeIneligible = false)
    {
        var task = await _db.TransportTasks
            .AsNoTracking()
            .FirstOrDefaultAsync(
                t => t.TaskId == taskId,
                cancellationToken);

        if (task is null)
        {
            return TransportTaskServiceResult<
                IReadOnlyCollection<AvailableRobotResponse>>
                .NotFound($"Task {taskId} was not found.");
        }
        if (!await TaskLocationPolicy.IsValidAsync(_db, taskId, cancellationToken))
            return TransportTaskServiceResult<IReadOnlyCollection<AvailableRobotResponse>>
                .Conflict("Warehouse, zones or pickup/delivery stations are invalid or inactive.");
        if (_configuration.GetValue<bool>("DemoRoute:Enabled") && !await TaskLocationPolicy.HasVerificationQrAsync(_db, taskId, cancellationToken))
            return TransportTaskServiceResult<IReadOnlyCollection<AvailableRobotResponse>>.Conflict("Configure distinct station QR payloads for pickup/delivery verification before assignment.");

        if (task.TaskStatus is not (TransportTaskStatuses.Queued or TransportTaskStatuses.Critical))
        {
            return TransportTaskServiceResult<
                IReadOnlyCollection<AvailableRobotResponse>>
                .Conflict(
                    $"Task must be QUEUED. Current status: {task.TaskStatus}.");
        }

        if (task.ScheduledTime > DateTime.UtcNow || await _db.TaskInterventions.AnyAsync(c =>
            c.TaskId == taskId && (c.Paused || c.State != "NORMAL"), cancellationToken))
            return TransportTaskServiceResult<IReadOnlyCollection<AvailableRobotResponse>>
                .Conflict("Task is waiting for its scheduled/recovery time or has a safety hold.");

        if (task.PayloadWeightKg is not > 0m)
        {
            return TransportTaskServiceResult<
                IReadOnlyCollection<AvailableRobotResponse>>
                .Conflict("Task payload weight must be greater than zero.");
        }

        decimal weightKg = task.PayloadWeightKg.Value;

        decimal verifiedLimitKg =
            _configuration.GetValue<decimal>(
                "AutoDispatch:VerifiedPayloadLimitKg");

        if (verifiedLimitKg <= 0m ||
            weightKg > verifiedLimitKg)
        {
            return TransportTaskServiceResult<
                IReadOnlyCollection<AvailableRobotResponse>>
                .Conflict(
                    "Task exceeds the verified payload safety limit, " +
                    "or the limit has not been configured.");
        }

        _logger.LogInformation("Task {TaskId}: warehouseId={WarehouseId}, payloadKg={PayloadKg}", 
            taskId, task.WarehouseId, weightKg);

        // Show exclusion reasons when requested; never silently treat a DB row as a live robot.
        var allRobots = await _db.Robots.AsNoTracking().OrderBy(r => r.RobotCode).ToListAsync(cancellationToken);
        var busy = (await _db.TaskAssignments.Where(a => a.AssignmentStatus == "ACTIVE")
            .Select(a => a.RobotId).Distinct().ToListAsync(cancellationToken)).ToHashSet();
        var failed = (await FailedWithoutSafeReturn(taskId)
            .Select(a => a.RobotId).Distinct().ToListAsync(cancellationToken)).ToHashSet();
        var maintenance = (await _db.RobotMaintenanceRecords.Where(m =>
            m.MaintenanceStatus == "SCHEDULED" || m.MaintenanceStatus == "IN_PROGRESS")
            .Select(m => m.RobotId).Distinct().ToListAsync(cancellationToken)).ToHashSet();
        var incidents = (await _db.RobotIncidents.Where(i => !i.IsResolved &&
            (i.Severity == "ERROR" || i.Severity == "FATAL" || i.Severity == "HIGH" || i.Severity == "CRITICAL"))
            .Select(i => i.RobotId).Distinct().ToListAsync(cancellationToken)).ToHashSet();
        var now = DateTime.UtcNow;
        var mappingError = _configuration.GetValue<bool>("DemoRoute:Enabled") && _routes != null
            ? await TaskLocationPolicy.SynchronizeRouteAsync(_db, taskId, _routes, cancellationToken) : null;
        var berthed = (await _db.StationBerths.Select(b => b.RobotId).ToListAsync(cancellationToken)).ToHashSet();
        var chargeReady = _configuration.GetValue<bool>("Charging:Enabled") ?
            (await _db.ChargingJobs.Where(j => j.State == "READY").Select(j => j.RobotId).ToListAsync(cancellationToken)).ToHashSet() : [];
        var robots = new List<AvailableRobotResponse>();
        var energy = new EnergyPlanningService(_db,_configuration,_routes);
        var fleetMode=await DemoFleetModePolicy.Read(_db,_configuration,cancellationToken);
        var navigationEnabled = _configuration.GetValue<bool>("DemoRoute:Enabled");
        var reservations = navigationEnabled && _routes != null && mappingError == null
            ? await DispatchStationAvailability.Reservations(_db, task, cancellationToken) : [];
        var pending = includeIneligible && navigationEnabled
            ? await _db.DeferredManualAssignments.AsNoTracking().SingleOrDefaultAsync(x => x.TaskId == taskId, cancellationToken) : null;
        foreach (var robot in allRobots)
        {
            var reasons = new List<string>();
            if (mappingError != null) reasons.Add(mappingError);
            if (berthed.Contains(robot.RobotId) && !chargeReady.Contains(robot.RobotId)) reasons.Add("Robot must finish safe return/docking before assignment");
            if (robot.WarehouseId != task.WarehouseId) reasons.Add("Different warehouse");
            if (!robot.IsActive) reasons.Add("Robot inactive");
            if (!DispatchRobotTypePolicy.Allows(_configuration, robot.RobotType,fleetMode)) reasons.Add("Robot type is excluded by the current fleet mode or deployment configuration");
            if (robot.ConnectionStatus != "ONLINE") reasons.Add("Robot OFFLINE");
            if (robot.OperationalStatus != "AVAILABLE") reasons.Add($"Robot status: {robot.OperationalStatus}");
            if (!RobotPresencePolicy.IsFresh(robot, now, _configuration)) reasons.Add("Heartbeat/telemetry missing or stale");
            string? stationBlock = null;
            if (navigationEnabled)
            {
                if (_routes != null && mappingError == null)
                    stationBlock = DispatchStationAvailability.BlockReason(_routes, task, robot.RobotCode, reservations);
                var routeReason = "Camera/IMU localization is unavailable.";
                if (_routes == null || !_routes.CanDispatchTask(taskId, robot.RobotCode, out routeReason, task.WarehouseId,
                        ignoreOccupancyForPreview: stationBlock != null))
                    reasons.Add(routeReason);
            }
            if (robot.BatteryPercent == null || robot.BatteryPercent < MinimumBatteryPercent) reasons.Add("Battery must be at least 20%");
            if (robot.MaxPayloadWeightKg < weightKg) reasons.Add("Insufficient payload capacity");
            if (busy.Contains(robot.RobotId)) reasons.Add("Has ACTIVE assignment");
            if (failed.Contains(robot.RobotId)) reasons.Add("Previously failed this task; recover the robot and finish safe return to charging before manual retry");
            if (maintenance.Contains(robot.RobotId)) reasons.Add("Maintenance scheduled or in progress");
            if (incidents.Contains(robot.RobotId)) reasons.Add("Unresolved serious incident");
            var estimate=await energy.Estimate(task,robot,cancellationToken);
            if (stationBlock == null && energy.Blocks(robot, estimate)) reasons.Add(estimate!.Reason);
            var canDefer = reasons.Count == 0 && stationBlock != null &&
                task.DispatchMode == "MANUAL" && task.TaskStatus == TransportTaskStatuses.Queued;
            if (stationBlock != null) reasons.Insert(0, stationBlock);
            var eligible = reasons.Count == 0;
            if (!includeIneligible && !eligible) continue;
            robots.Add(new AvailableRobotResponse {
                RobotId = robot.RobotId, RobotCode = robot.RobotCode,
                BatteryPercent = robot.BatteryPercent, ConnectionStatus = robot.ConnectionStatus,
                EnergyEstimate = estimate,
                OperationalStatus = robot.OperationalStatus, IsEligible = eligible,
                CanAssignWhenClear = canDefer,
                AssignWhenClearPending = pending?.RobotId == robot.RobotId && pending.Matches(task),
                IneligibilityReason = eligible ? null : string.Join("; ", reasons),
                LastHeartbeatTime = robot.LastHeartbeatTime, LastTelemetryTime = robot.LastTelemetryTime
            });
        }
        robots = robots.OrderByDescending(r => r.IsEligible).ThenByDescending(r => r.BatteryPercent)
            .ThenBy(r => r.RobotId).ToList();
        return TransportTaskServiceResult<
            IReadOnlyCollection<AvailableRobotResponse>>
            .Success(robots);
    }

    // =====================================================
    // ASSIGN TASK MANUALLY
    // =====================================================

    // Retry the ENTIRE manual assignment transaction after a PostgreSQL
    // serialization failure, not just SaveChangesAsync. The inner method owns
    // one Serializable transaction; on failure it is disposed/rolled back
    // before the next attempt. No DB schema change is required.
    public async Task<TransportTaskServiceResult<ManualAssignTaskResponse>>
        AssignManualAsync(
            long taskId,
            int robotId,
            int operatorUserId,
            CancellationToken cancellationToken = default) =>
        await AssignWithRetry(taskId, robotId, operatorUserId, cancellationToken);

    public Task<TransportTaskServiceResult<ManualAssignTaskResponse>> QueueManualAssignmentAsync(
        long taskId, int robotId, int operatorUserId, CancellationToken ct = default) =>
        AssignWithRetry(taskId, robotId, operatorUserId, ct, defer: true);

    public Task<TransportTaskServiceResult<ManualAssignTaskResponse>> DispatchDeferredAsync(
        DeferredManualAssignment request, CancellationToken ct) =>
        AssignWithRetry(request.TaskId, request.RobotId, request.RequestedBy, ct, expectedRequest: request.RequestId);

    public async Task<bool> CancelDeferredManualAssignmentAsync(long taskId, CancellationToken ct = default) =>
        await _db.DeferredManualAssignments.Where(p => p.TaskId == taskId).ExecuteDeleteAsync(ct) > 0;

    private async Task<TransportTaskServiceResult<ManualAssignTaskResponse>> AssignWithRetry(
        long taskId, int robotId, int operatorUserId, CancellationToken cancellationToken,
        bool defer = false, Guid? expectedRequest = null)
    {
        const int maxAttempts = 5;
        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                return await AssignManualCoreAsync(
                    taskId, robotId, operatorUserId, cancellationToken, defer, expectedRequest);
            }
            catch (Exception ex) when (
                !cancellationToken.IsCancellationRequested &&
                IsManualAssignmentSerializationConflict(ex))
            {
                // Core method's await using has rolled back and disposed the
                // transaction by the time control reaches this catch block.
                // Detached entities prevent replaying changes from a failed try.
                _db.ChangeTracker.Clear();

                if (attempt == maxAttempts)
                {
                    _logger.LogWarning(ex,
                        "Manual assignment of Task {TaskId} to Robot {RobotId} " +
                        "failed after {Attempts} serialization retries",
                        taskId, robotId, attempt);
                    return TransportTaskServiceResult<ManualAssignTaskResponse>
                        .Conflict("Robot telemetry or another transaction updated " +
                                  "the robot concurrently. Please retry assignment.");
                }

                _logger.LogWarning(
                    "PostgreSQL concurrency conflict while assigning Task {TaskId} " +
                    "to Robot {RobotId} (attempt {Attempt}/{MaxAttempts}); " +
                    "retrying the entire transaction",
                    taskId, robotId, attempt, maxAttempts);

                await Task.Delay(
                    TimeSpan.FromMilliseconds(
                        125 * attempt + Random.Shared.Next(75, 250)),
                    cancellationToken);
            }
        }

        return TransportTaskServiceResult<ManualAssignTaskResponse>
            .Conflict("Could not assign robot after retrying the transaction.");
    }

    private static bool IsManualAssignmentSerializationConflict(Exception ex)
    {
        for (Exception? current = ex; current != null;
             current = current.InnerException)
        {
            if (current is Npgsql.PostgresException pg &&
                (pg.SqlState == "40001" || pg.SqlState == "40P01" || pg.SqlState == "23505"))
                return true;
        }
        return false;
    }

    private async Task<
        TransportTaskServiceResult<ManualAssignTaskResponse>>
        AssignManualCoreAsync(
            long taskId,
            int robotId,
            int operatorUserId,
            CancellationToken cancellationToken, bool defer, Guid? expectedRequest)
    {
        await using var transaction =
            await _db.Database.BeginTransactionAsync(
                IsolationLevel.Serializable,
                cancellationToken);

        if (!await MapSwitchGate.AllowsDispatch(_db, _configuration, cancellationToken))
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict("Map change in progress. Dispatch will resume after the new world is verified.");
        if (_configuration.GetValue<bool>("Charging:Enabled"))
            await DispatchChargingReservation.LockReadyAsync(_db, taskId, robotId, cancellationToken);

        // STEP 1: GET TASK

        var task = await _db.TransportTasks
            .SingleOrDefaultAsync(
                t => t.TaskId == taskId,
                cancellationToken);

        if (task is null)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .NotFound($"Task {taskId} was not found.");
        }
        var navigationEnabled = _configuration.GetValue<bool>("DemoRoute:Enabled");
        var pending = navigationEnabled || defer || expectedRequest.HasValue
            ? await _db.DeferredManualAssignments.SingleOrDefaultAsync(p => p.TaskId == taskId, cancellationToken) : null;
        if (defer && (!navigationEnabled || task.TaskStatus != TransportTaskStatuses.Queued || task.DispatchMode != "MANUAL"))
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict("Assign when clear requires a queued MANUAL task on a navigation map.");
        if (expectedRequest.HasValue && (pending == null || pending.RequestId != expectedRequest ||
            !pending.Matches(task) || task.TaskStatus != TransportTaskStatuses.Queued ||
            !await _db.UserRoles.AnyAsync(ur => ur.UserId == operatorUserId && ur.User.IsActive &&
                ur.Role.RoleName == AppRoles.WarehouseOperator, cancellationToken)))
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict("The waiting assignment is no longer valid.");
        if (!await TaskLocationPolicy.IsValidAsync(_db, taskId, cancellationToken))
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Warehouse, zones or pickup/delivery stations are invalid or inactive.");
        if (_configuration.GetValue<bool>("DemoRoute:Enabled") && !await TaskLocationPolicy.HasVerificationQrAsync(_db, taskId, cancellationToken))
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict("Configure distinct station QR payloads before assignment.");

        if (task.TaskStatus is not (TransportTaskStatuses.Queued or TransportTaskStatuses.Critical))
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    $"Task must be QUEUED. Current status: {task.TaskStatus}.");
        }

        if (task.PayloadWeightKg is not > 0m)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    "Task payload weight must be greater than zero.");
        }

        decimal weightKg = task.PayloadWeightKg.Value;

        decimal verifiedLimitKg =
            _configuration.GetValue<decimal>(
                "AutoDispatch:VerifiedPayloadLimitKg");

        if (verifiedLimitKg <= 0m ||
            weightKg > verifiedLimitKg)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    "Payload exceeds the verified safety limit, " +
                    "or the limit has not been configured.");
        }

        if (task.ScheduledTime > DateTime.UtcNow || await _db.TaskInterventions.AnyAsync(c =>
            c.TaskId == taskId && (c.Paused || c.State != "NORMAL"), cancellationToken))
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Task is waiting for its scheduled/recovery time or has a safety hold.");

        if (await FailedWithoutSafeReturn(taskId).AnyAsync(a => a.RobotId == robotId, cancellationToken))
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("This robot previously failed this task. Recover it and finish safe return to charging before manual retry, or select another robot.");

        // STEP 2: CHECK TASK IS NOT ALREADY ASSIGNED

        bool taskBusy = await _db.TaskAssignments.AnyAsync(
            a => a.TaskId == taskId &&
                 a.AssignmentStatus == "ACTIVE",
            cancellationToken);

        if (taskBusy)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Task already has an ACTIVE assignment.");
        }

        // STEP 3: GET REQUESTED ROBOT

        var robot = await _db.Robots
            .SingleOrDefaultAsync(
                r => r.RobotId == robotId,
                cancellationToken);

        if (robot is null)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .NotFound($"Robot {robotId} was not found.");
        }

        if (_configuration.GetValue<bool>("DemoRoute:Enabled") && _routes != null &&
            await TaskLocationPolicy.SynchronizeRouteAsync(_db, taskId, _routes, cancellationToken) is { } routeError)
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(routeError);
        if (await _db.StationBerths.AnyAsync(b => b.RobotId == robotId, cancellationToken) &&
            !(_configuration.GetValue<bool>("Charging:Enabled") && await _db.ChargingJobs.AnyAsync(j => j.RobotId == robotId && j.State == "READY", cancellationToken)))
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict("Release robot berth reservation before dispatch.");
        string? stationBlock = null;
        if (navigationEnabled)
        {
            var reason = "Camera/IMU localization is unavailable.";
            if (_routes != null)
            {
                var reservations = await DispatchStationAvailability.Reservations(_db, task, cancellationToken);
                stationBlock = DispatchStationAvailability.BlockReason(_routes, task, robot.RobotCode, reservations);
            }
            if (!defer && stationBlock != null)
                return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(stationBlock);
            if (_routes == null || !_routes.CanDispatchTask(taskId, robot.RobotCode, out reason, task.WarehouseId,
                    ignoreOccupancyForPreview: defer && stationBlock != null))
                return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(reason);
        }

        // STEP 4: VALIDATE ROBOT

        if (!RobotPresencePolicy.IsFresh(robot, DateTime.UtcNow, _configuration))
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Robot heartbeat/telemetry is missing or stale. Wait for fresh robot data and reload the robot list.");

        if (!robot.IsActive)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Robot is inactive.");
        }

        if (!DispatchRobotTypePolicy.Allows(_configuration, robot.RobotType,await DemoFleetModePolicy.Read(_db,_configuration,cancellationToken)))
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Robot type is excluded by the selected fleet mode or deployment configuration.");
        }

        if (robot.WarehouseId != task.WarehouseId)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    "Robot and Task must belong to the same warehouse.");
        }

        if (!string.Equals(
                robot.ConnectionStatus,
                "ONLINE",
                StringComparison.OrdinalIgnoreCase))
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Robot is OFFLINE.");
        }

        if (!string.Equals(
                robot.OperationalStatus,
                "AVAILABLE",
                StringComparison.OrdinalIgnoreCase))
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    $"Robot is not AVAILABLE: {robot.OperationalStatus}.");
        }

        var energy = new EnergyPlanningService(_db,_configuration,_routes);
        var energyEstimate=await energy.Estimate(task,robot,cancellationToken);
        if(stationBlock == null && energy.Blocks(robot,energyEstimate)) {
            await energy.Alert(task,robot,energyEstimate,cancellationToken);
            await _db.SaveChangesAsync(cancellationToken); await transaction.CommitAsync(cancellationToken);
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(energyEstimate!.Reason);
        }
        if (!robot.BatteryPercent.HasValue ||
            robot.BatteryPercent.Value < MinimumBatteryPercent)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    $"Robot must have at least {MinimumBatteryPercent}% battery.");
        }

        // STEP 5: CHECK PAYLOAD CAPACITY

        if (robot.MaxPayloadWeightKg <= 0m ||
            weightKg > robot.MaxPayloadWeightKg)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    $"Payload {weightKg} kg exceeds " +
                    $"robot capacity {robot.MaxPayloadWeightKg} kg.");
        }

        // STEP 6: CHECK MAINTENANCE

        bool inMaintenance =
            await _db.RobotMaintenanceRecords.AnyAsync(
                m => m.RobotId == robotId &&
                     (m.MaintenanceStatus == "SCHEDULED" ||
                      m.MaintenanceStatus == "IN_PROGRESS"),
                cancellationToken);

        if (inMaintenance)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict("Robot is under maintenance.");
        }

        // STEP 7: CHECK INCIDENTS

        bool severeIncident = await _db.RobotIncidents.AnyAsync(
            i => i.RobotId == robotId &&
                 !i.IsResolved &&
                 (i.Severity == "ERROR" || i.Severity == "FATAL" || i.Severity == "HIGH" ||
                  i.Severity == "CRITICAL"),
            cancellationToken);

        if (severeIncident)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    "Robot has an unresolved serious incident.");
        }

        // STEP 8: CHECK ROBOT ACTIVE ASSIGNMENTS

        bool robotBusy = await _db.TaskAssignments.AnyAsync(
            a => a.RobotId == robotId &&
                 a.AssignmentStatus == "ACTIVE",
            cancellationToken);

        if (robotBusy)
        {
            return TransportTaskServiceResult<ManualAssignTaskResponse>
                .Conflict(
                    "Robot already has an ACTIVE assignment.");
        }

        var now = DateTime.UtcNow;
        if (defer)
        {
            if (pending == null)
            {
                pending = new DeferredManualAssignment { TaskId = taskId };
                _db.DeferredManualAssignments.Add(pending);
            }
            pending.RequestId = Guid.NewGuid();
            pending.RobotId = robotId;
            pending.RequestedBy = operatorUserId;
            pending.PickupStationId = task.PickupStationId;
            pending.DeliveryStationId = task.DeliveryStationId;
            pending.QueuedAt = task.QueuedAt;
            pending.RequestedAt = now;
            await _db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return TransportTaskServiceResult<ManualAssignTaskResponse>.Success(new()
            {
                TaskId = taskId, TaskTrackingCode = task.TaskTrackingCode, RobotId = robotId,
                RobotCode = robot.RobotCode, TaskStatus = task.TaskStatus, RobotStatus = robot.OperationalStatus,
                Deferred = true, Message = stationBlock ?? "Waiting assignment saved."
            });
        }
        if (pending != null) _db.DeferredManualAssignments.Remove(pending);

        // STEP 9: CREATE MANUAL ASSIGNMENT

        var assignment = new TaskAssignment
        {
            TaskId = task.TaskId,
            RobotId = robot.RobotId,
            AssignmentType = "MANUAL",
            AssignedBy = operatorUserId,
            AssignmentStatus = "ACTIVE",
            BatteryPercentAtAssignment = robot.BatteryPercent,
            WorkloadAtAssignment = 0,
            AssignmentReason =
                $"Manual assignment of {task.TaskTrackingCode} " +
                $"to {robot.RobotCode}.",
            AssignedAt = now
        };

        _db.TaskAssignments.Add(assignment);

        // STEP 10: TASK QUEUED -> ASSIGNED

        string previousTaskStatus = task.TaskStatus;

        task.TaskStatus = TransportTaskStatuses.Assigned;
        task.AssignedAt = now;

        _db.TaskStatusHistories.Add(
            new TaskStatusHistory
            {
                TaskId = task.TaskId,
                PreviousStatus = previousTaskStatus,
                NewStatus = TransportTaskStatuses.Assigned,
                ChangedBy = operatorUserId,
                Reason =
                    $"Assigned manually to robot {robot.RobotCode}.",
                ChangedAt = now
            });

        // STEP 11: ROBOT AVAILABLE -> BUSY

        string previousRobotStatus = robot.OperationalStatus;

        robot.OperationalStatus = "BUSY";
        robot.UpdatedAt = now;

        _db.RobotStatusHistories.Add(
            new RobotStatusHistory
            {
                RobotId = robot.RobotId,
                PreviousOperationalStatus = previousRobotStatus,
                NewOperationalStatus = "BUSY",
                Reason =
                    $"Assigned to task {task.TaskTrackingCode}.",
                ChangedAt = now
            });

        // STEP 12: CREATE MISSION

        var mission = new Mission
        {
            MissionCode = $"TMP-{Guid.NewGuid():N}",
            Assignment = assignment,
            MissionStatus = "INITIALIZING",
            TotalDistanceMeters = 0m,
            TotalDurationSeconds = 0,
            CreatedAt = now
        };

        _db.Missions.Add(mission);

        // Create IDs within the transaction.
        await _db.SaveChangesAsync(cancellationToken);

        mission.MissionCode = $"M{mission.MissionId:000}";

        _db.MissionStatusHistories.Add(
            new MissionStatusHistory
            {
                MissionId = mission.MissionId,
                PreviousStatus = null,
                NewStatus = "INITIALIZING",
                Source = "OPERATOR",
                ChangedBy = operatorUserId,
                Reason =
                    $"Mission created from task {task.TaskTrackingCode}.",
                ChangedAt = now
            });

        // STEP 13: SAVE EXECUTE_TASK COMMAND TO MQTT OUTBOX

        string topic =
            $"smartfleet/robot/{robot.RobotCode}/command";

        string command = JsonSerializer.Serialize(new
        {
            command = "EXECUTE_TASK",
            taskId = task.TaskId,
            assignmentId = assignment.AssignmentId,
            missionId = mission.MissionId,
            pattern = "CIRCLE"
        });

        if (_configuration.GetValue<bool>("DemoRoute:Enabled") && _routes != null)
        {
            try { command = await MissionExecutionService.PrepareAsync(_db, _routes, assignment, cancellationToken); }
            catch (InvalidOperationException ex) { return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(ex.Message); }
        }
        _db.RobotCommandOutbox.Add(
            new RobotCommandOutbox
            {
                AssignmentId = assignment.AssignmentId,
                Topic = topic,
                Payload = command,
                CreatedAt = now
            });

        try { await energy.Freeze(mission.MissionId,robot,energyEstimate,cancellationToken); }
        catch(InvalidOperationException ex) { return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(ex.Message); }

        // STEP 14: COMMIT

        if (_configuration.GetValue<bool>("Charging:Enabled"))
        {
            try { await ChargingService.BeginDeparture(_db, robotId, cancellationToken, _routes); }
            catch (InvalidOperationException ex) { return TransportTaskServiceResult<ManualAssignTaskResponse>.Conflict(ex.Message); }
        }
        await OperationalAlertService.TaskMilestoneAsync(_db, robot, task, mission.MissionId, false, now, cancellationToken);
        await _db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        if (_realtime != null)
        {
            try
            {
                await Task.WhenAll(_realtime.MissionProgressUpdatedAsync(mission.MissionId, cancellationToken),
                    _realtime.NotificationsChangedAsync(cancellationToken));
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "Assignment committed but realtime update failed for task {TaskId}", task.TaskId);
            }
        }

        return TransportTaskServiceResult<ManualAssignTaskResponse>
            .Success(new ManualAssignTaskResponse
            {
                TaskId = task.TaskId,
                TaskTrackingCode = task.TaskTrackingCode,
                RobotId = robot.RobotId,
                RobotCode = robot.RobotCode,
                AssignmentId = assignment.AssignmentId,
                MissionId = mission.MissionId,
                MissionCode = mission.MissionCode,
                TaskStatus = task.TaskStatus,
                RobotStatus = robot.OperationalStatus,
                MissionStatus = mission.MissionStatus,
                RobotCommand = command,
                Message =
                    "Task assigned manually and mission created. " +
                    "MQTT command queued for delivery; " +
                    "completion requires robot confirmation."
            });
    }
}
