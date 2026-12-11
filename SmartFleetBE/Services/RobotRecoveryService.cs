using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;

namespace SmartFleetBE.Services;

public sealed record RecoverRobotRequest(int MapRevision, long? ExpectedAssignmentId, int? CrossingArUcoId,
    Guid? CrossingRequestId, string Reason, bool RobotStoppedAndIsolated, bool CargoAccountedFor,
    bool LoadReturnedToPickup, bool CrossingAndExitsClear);

public sealed record PlaceRobotRequest(int MapRevision, int ArucoId, string Reason, bool RobotPlacedOnRoute);

public sealed class RobotRecoveryService(SmartFleetDbContext db, IConfiguration config,
    NavigationCoordinator navigation, QrDemoRouteService routes, TaskInterventionService interventions,
    CrossingRecoveryService crossings)
{
    private sealed record RelatedAssignment(long AssignmentId, long TaskId, string TaskTrackingCode, string TaskStatus,
        string AssignmentStatus, long? MissionId, string? MissionStatus, string? FailureReason,
        DateTime? EndedAt, string? ReassignmentReason, string PickupStation, bool PickupVerified, bool WasPaused,
        string? InterventionState);

    private Task<RelatedAssignment?> Related(int id, CancellationToken ct) =>
        db.TaskAssignments.AsNoTracking().Where(a => a.RobotId == id &&
                (a.AssignmentStatus == "ACTIVE" || a.EndedAt != null && (a.AssignmentStatus == "FAILED" ||
                    a.AssignmentStatus == "CANCELLED" && a.Mission != null && a.Mission.MissionStatus == "ABORTED")))
            .OrderByDescending(a => a.AssignmentStatus == "ACTIVE").ThenByDescending(a => a.AssignmentId)
            .Select(a => new RelatedAssignment(a.AssignmentId, a.TaskId, a.Task.TaskTrackingCode, a.Task.TaskStatus,
                a.AssignmentStatus, a.Mission == null ? null : a.Mission.MissionId,
                a.Mission == null ? null : a.Mission.MissionStatus, a.Mission == null ? null : a.Mission.FailureReason,
                a.EndedAt, a.ReassignmentReason, a.Task.PickupStation.StationName,
                db.DeliveryVerifications.Any(v => a.Mission != null && v.MissionId == a.Mission.MissionId &&
                    v.VerificationStage == "PICKUP" && v.IsVerified),
                db.TaskInterventions.Any(i => i.TaskId == a.TaskId && i.Paused),
                db.TaskInterventions.Where(i => i.TaskId == a.TaskId).Select(i => i.State).FirstOrDefault()))
            .FirstOrDefaultAsync(ct);

    private bool SameMap(Robot robot) => navigation.WarehouseId == null || navigation.WarehouseId == robot.WarehouseId;

    private IReadOnlyList<IntersectionTrafficView> HeldCrossings(Robot robot) => SameMap(robot)
        ? navigation.GetIntersections().Where(i => i.Recovery?.RobotCode == robot.RobotCode ||
            i.HeldRobotCode == robot.RobotCode || i.ActiveRobotCode == robot.RobotCode).ToArray() : [];

    private IReadOnlyList<CorridorHold> HeldCorridors(Robot robot) => SameMap(robot)
        ? navigation.GetCorridorHolds().Where(c => c.RobotCode == robot.RobotCode).ToArray() : [];

    private IQueryable<ChargingJob> Charging(int id) =>
        db.ChargingJobs.AsNoTracking().Where(j => j.RobotId == id && j.State != "COMPLETED");

    private bool CanRecoverTask(Robot robot, RelatedAssignment? assignment) => assignment is
        { AssignmentStatus: "ACTIVE", MissionId: not null } &&
        (assignment.TaskStatus == "FAILED" || assignment.MissionStatus == "FAILED" ||
         robot.OperationalStatus == "ERROR" || assignment.InterventionState == "CANCEL_REQUESTED");

    public async Task<object> ReadAsync(int id, CancellationToken ct)
    {
        var robot = await db.Robots.AsNoTracking().SingleOrDefaultAsync(r => r.RobotId == id, ct)
            ?? throw new KeyNotFoundException("Robot not found.");
        var assignment = await Related(id, ct);
        var incidents = await db.RobotIncidents.AsNoTracking().Where(i => i.RobotId == id && !i.IsResolved)
            .OrderBy(i => i.IncidentId).Select(i => new { i.IncidentId, i.Severity, i.Description }).ToListAsync(ct);
        var crossingStates = HeldCrossings(robot);
        var charging = await Charging(id).Select(j => new { j.Id, j.State }).ToListAsync(ct);
        var berths = await (from berth in db.StationBerths.AsNoTracking()
            join station in db.Stations.AsNoTracking() on berth.StationId equals station.StationId
            where berth.RobotId == id
            select new { berth.StationId, station.StationName }).ToListAsync(ct);
        var blockers = await Blockers(robot, assignment, incidents.Count != 0, charging.Count != 0,
            berths.Count != 0, ct);
        return new
        {
            robot.RobotId, robot.RobotCode, robot.OperationalStatus, robot.ConnectionStatus, robot.BatteryPercent,
            MapRevision = routes.CurrentMapRevision, Assignment = assignment, Incidents = incidents,
            Crossings = crossingStates.Select(i => new { i.IntersectionArUcoId, i.ActiveRobotEntered,
                i.BlockedPendingPhysicalClearance, i.Recovery }),
            Corridors = HeldCorridors(robot), Charging = charging, Berths = berths, Blockers = blockers,
            CanRecoverTask = CanRecoverTask(robot, assignment),
            RemovedFromRoute = SameMap(robot) && navigation.IsRemovedFromTrack(robot.RobotCode),
            PendingPlacementArUcoId = SameMap(robot) ? navigation.PendingPlacement(robot.RobotCode) : null,
            PlacementOptions = SameMap(robot) && navigation.IsRemovedFromTrack(robot.RobotCode)
                ? navigation.GetPlacementOptions(robot.RobotCode) : [],
            TaskRecoveryCompleted = assignment is { AssignmentStatus: "FAILED", EndedAt: not null, ReassignmentReason: not null }
        };
    }

    public async Task<IReadOnlyList<string>> ReturnBlockers(Robot robot, CancellationToken ct) =>
        await Blockers(robot, await Related(robot.RobotId, ct),
            await db.RobotIncidents.AnyAsync(i => i.RobotId == robot.RobotId && !i.IsResolved, ct),
            await Charging(robot.RobotId).AnyAsync(ct),
            await db.StationBerths.AnyAsync(b => b.RobotId == robot.RobotId, ct), ct);

    internal IReadOnlyList<string> NavigationBlockers(Robot robot)
    {
        var issues = new List<string>();
        if (SameMap(robot) && navigation.IsRemovedFromTrack(robot.RobotCode))
            issues.Add("The robot is off the route. Maintenance must place it back on a free checkpoint first.");
        else if (SameMap(robot) && navigation.PendingPlacement(robot.RobotCode) is int placed)
            issues.Add($"Waiting for the robot to scan QR{placed}, where Maintenance placed it.");
        issues.AddRange(HeldCrossings(robot).Select(crossing =>
            $"QR{crossing.IntersectionArUcoId} still holds this robot's crossing reservation."));
        if (HeldCorridors(robot).Count > 0) issues.Add("The previous corridor is still held. Verify its physical clearance and obtain a fresh checkpoint.");
        if (config.GetValue<bool>("DemoRoute:Enabled") && (!SameMap(robot) || !routes.HasFreshLocalization(robot.RobotCode) ||
            navigation.IsRobotRecoveryHeld(robot.RobotCode)))
            issues.Add("Waiting for fresh camera localization on this robot's active warehouse map.");
        return issues;
    }

    private async Task<IReadOnlyList<string>> Blockers(Robot robot, RelatedAssignment? assignment,
        bool incidents, bool charging, bool berth, CancellationToken ct)
    {
        var issues = new List<string>();
        if (!robot.IsActive) issues.Add("Robot registration is inactive.");
        if (assignment?.AssignmentStatus == "ACTIVE" || robot.OperationalStatus == "BUSY")
            issues.Add("The active assignment or cargo hold still needs recovery.");
        if (charging || berth || robot.OperationalStatus == "CHARGING")
            issues.Add("A charging job or berth reservation is still active.");
        if (incidents) issues.Add("Resolve each open incident after inspecting it.");
        if (robot.ConnectionStatus != "ONLINE" || !RobotPresencePolicy.IsFresh(robot, DateTime.UtcNow, config))
            issues.Add("Robot must be ONLINE with fresh heartbeat and telemetry.");
        if (robot.BatteryPercent is null or < 20) issues.Add("Robot must have at least 20% battery.");
        issues.AddRange(NavigationBlockers(robot));

        if (robot.RobotType == "PHYSICAL" && assignment is { EndedAt: { } endedAt } &&
            (assignment.AssignmentStatus == "FAILED" && assignment.ReassignmentReason != null ||
             assignment.AssignmentStatus == "CANCELLED" && assignment.MissionStatus == "ABORTED") &&
            !await interventions.HasConfirmedPhysicalRecoveryAsync(assignment.TaskId, assignment.AssignmentId, endedAt,
                assignment.AssignmentStatus == "FAILED" ? "recover-requeue" : "force-cancel", ct))
            issues.Add("The controller has not acknowledged the recovery stop for the previous assignment.");
        return issues;
    }

    public async Task<string> PlaceAsync(int id, PlaceRobotRequest request, int maintenanceId, CancellationToken ct)
    {
        var reason = request.Reason?.Trim() ?? "";
        if (reason.Length is < 10 or > 400 || !request.RobotPlacedOnRoute)
            throw new ArgumentException("Enter notes of at least 10 characters and confirm that you placed the robot back on the route.");
        var robot = await db.Robots.SingleOrDefaultAsync(r => r.RobotId == id, ct)
            ?? throw new KeyNotFoundException("Robot not found.");
        if (request.MapRevision != routes.CurrentMapRevision || !SameMap(robot))
            throw new InvalidOperationException("The active warehouse map changed. Refresh the recovery workspace.");
        if (await db.TaskAssignments.AnyAsync(a => a.RobotId == id && a.AssignmentStatus == "ACTIVE", ct))
            throw new InvalidOperationException("Recover the robot's active assignment before placing it back on the route.");
        navigation.PlaceRobotOnTrack(robot.RobotCode, request.ArucoId);
        db.SystemAuditLogs.Add(new SystemAuditLog { UserId = maintenanceId, ActionCategory = "ROBOT_RECOVERY",
            ActionName = "PLACED_ON_ROUTE", EntityType = "Robot", EntityId = id.ToString(), CreatedAt = DateTime.UtcNow,
            Description = $"{robot.RobotCode} placed back at QR{request.ArucoId}. {reason}" });
        await db.SaveChangesAsync(ct);
        return $"{robot.RobotCode} is reserved at QR{request.ArucoId}. Its reports are accepted again; it must scan QR{request.ArucoId} before it can return to service.";
    }

    public async Task<string> CompleteAsync(int id, RecoverRobotRequest request, int maintenanceId, CancellationToken ct)
    {
        var reason = request.Reason?.Trim() ?? "";
        if (reason.Length is < 10 or > 400 || !request.RobotStoppedAndIsolated)
            throw new ArgumentException("Enter recovery notes and confirm that the robot is stopped and isolated.");
        var robot = await db.Robots.AsNoTracking().SingleOrDefaultAsync(r => r.RobotId == id, ct)
            ?? throw new KeyNotFoundException("Robot not found.");
        if (request.MapRevision != routes.CurrentMapRevision || !SameMap(robot))
            throw new InvalidOperationException("The active warehouse map changed. Refresh the recovery workspace.");
        var assignment = await Related(id, ct);
        if (request.ExpectedAssignmentId != assignment?.AssignmentId)
            throw new InvalidOperationException("Assignment changed. Refresh and inspect the current robot state.");
        var held = HeldCrossings(robot);
        if (request.CrossingArUcoId is int qr)
        {
            var crossing = held.SingleOrDefault(c => c.IntersectionArUcoId == qr);
            if (crossing?.Recovery is not { } recovery || recovery.RequestId != request.CrossingRequestId)
                throw new InvalidOperationException("Crossing ownership changed. Refresh to see the remaining recovery steps.");
            var cargoAlreadyRecorded = recovery.AssignmentId != null && recovery.AssignmentId == assignment?.AssignmentId &&
                assignment is { AssignmentStatus: "FAILED", EndedAt: not null, ReassignmentReason: not null };
            if (!request.CargoAccountedFor && !cargoAlreadyRecorded)
                throw new ArgumentException("Confirm that the cargo is removed and accounted for.");
            return await crossings.CompleteAsync(qr, new(recovery.RequestId, reason,
                request.RobotStoppedAndIsolated, request.CrossingAndExitsClear, request.LoadReturnedToPickup), maintenanceId, ct);
        }
        if (held.Count > 0)
            throw new InvalidOperationException("An intersection is involved. Use its recovery request and confirm the crossing and exits are clear.");
        if (assignment?.AssignmentStatus != "ACTIVE")
            return "There is no active assignment to requeue. Review the remaining return-to-service checks.";
        if (!CanRecoverTask(robot, assignment) || !request.CargoAccountedFor || !request.LoadReturnedToPickup)
            throw new InvalidOperationException("A failed or interrupted assignment and confirmation of cargo at the original pickup are required.");
        await interventions.Act(assignment.TaskId, "recover-requeue",
            new(reason, true, true, true, assignment.AssignmentId,
                // The checklist confirmed the robot stopped OFF the travel route,
                // so its last checkpoint no longer blocks routing or stations.
                RobotRemovedFromRouteConfirmed: request.RobotStoppedAndIsolated), maintenanceId, ct);
        return "Task recovered and requeued. The robot was removed from the route map until it scans a fresh QR. Review the remaining return-to-service checks.";
    }
}
