using System.Data;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Constants;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;

namespace SmartFleetBE.Services;

public sealed class CrossingRecoveryService(SmartFleetDbContext db, NavigationCoordinator navigation,
    TaskInterventionService interventions, QrDemoRouteService routes, MqttService mqtt,
    ILogger<CrossingRecoveryService> logger)
{
    public async Task<string> RequestAsync(int arucoId, RequestCrossingRecovery request, int operatorId, CancellationToken ct)
    {
        var reason = ValidateReason(request.Reason);
        var crossing = navigation.GetIntersection(arucoId);
        if (crossing?.HeldRobotCode is not { } code || crossing.ClearanceToken != request.ExpectedClearanceToken)
            throw new InvalidOperationException("Crossing ownership changed. Refresh before requesting recovery.");

        var robotId = await ResolveRobotId(code, ct);
        var assignment = await ReadAssignment(robotId, ct);
        var recovery = new CrossingRecoveryView(Guid.NewGuid(), code, assignment?.TaskId, assignment?.AssignmentId,
            operatorId, reason, DateTime.UtcNow);
        var held = navigation.RequestRecovery(arucoId, request.ExpectedClearanceToken, recovery);
        if (!held.Success) throw new InvalidOperationException(held.Error);
        var dispatched = await PublishAsync(held, ct);
        await NotifyMaintenance(arucoId, recovery, robotId, ct);
        if (assignment != null)
        {
            try
            {
                await EnsureTaskStop(assignment, recovery, ct);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "QR{ArucoId} held, but task stop could not be recorded.", arucoId);
                return "Crossing held for Maintenance. Task stop could not be confirmed. Use the device stop before recovery.";
            }
        }
        return dispatched
            ? "Stop requested. Crossing held for Maintenance recovery."
            : "Crossing held for Maintenance. Stop delivery was not confirmed. Use the device stop before recovery.";
    }

    public async Task<string> CompleteAsync(int arucoId, ConfirmCrossingRecovery request, int maintenanceId, CancellationToken ct)
    {
        var reason = ValidateReason(request.Reason);
        if (!request.RobotIsolatedOffRoute || !request.CrossingAndExitsClear)
            throw new ArgumentException("Confirm that the recovered robot is isolated off the route and the crossing and exits are empty.");
        if (navigation.GetIntersection(arucoId)?.Recovery is not { } recovery || recovery.RequestId != request.RequestId)
            throw new InvalidOperationException("Crossing recovery changed. Refresh and inspect again.");
        var robotId = await ResolveRobotId(recovery.RobotCode, ct);
        var assignment = await ReadAssignment(robotId, ct);
        if (recovery.AssignmentId is long expected && !request.LoadReturnedToPickup &&
            (assignment != null || !await db.TaskAssignments.AnyAsync(a => a.AssignmentId == expected &&
                a.RobotId == robotId && a.AssignmentStatus == "FAILED" && a.EndedAt != null &&
                a.ReassignmentReason != null, ct)))
            throw new ArgumentException("Confirm the load was returned to pickup or that there was no load.");
        if (assignment != null)
        {
            if (assignment.AssignmentId != recovery.AssignmentId)
                throw new InvalidOperationException("The recovered robot has a different active assignment.");
            await EnsureTaskStop(assignment, recovery, ct);
            await interventions.Act(assignment.TaskId, "recover-requeue",
                new(reason, true, true, true, assignment.AssignmentId), maintenanceId, ct);
        }
        await using (var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct))
        {
            if (await ReadAssignment(robotId, ct) != null)
                throw new InvalidOperationException("The recovered robot still has an active assignment.");
            // An interrupted departure has no active assignment here. Keep its berth reserved
            // while allowing camera localization outside the crossing for the separate berth release.
            if (await db.ChargingJobs.AnyAsync(j => j.RobotId == robotId && j.State != "COMPLETED" &&
                j.State != "DEPARTING", ct))
                throw new InvalidOperationException("Finish Maintenance recovery of the robot's charging job before reopening the crossing.");
            var robot = await db.Robots.SingleAsync(r => r.RobotId == robotId, ct);
            if (robot.OperationalStatus != "MAINTENANCE")
            {
                db.RobotStatusHistories.Add(new()
                {
                    RobotId = robotId, PreviousOperationalStatus = robot.OperationalStatus,
                    NewOperationalStatus = "MAINTENANCE", Reason = reason, ChangedAt = DateTime.UtcNow
                });
                robot.OperationalStatus = "MAINTENANCE";
                robot.UpdatedAt = DateTime.UtcNow;
            }
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        routes.RequireFreshLocalization(recovery.RobotCode);
        var result = navigation.CompleteRecovery(arucoId, request.RequestId);
        if (!result.Success)
            throw new InvalidOperationException($"Crossing clearance did not complete. Task recovery already recorded, if applicable. {result.Error}");
        logger.LogInformation("Maintenance user {UserId} confirmed {RobotCode} recovered from QR{ArucoId}. Reason: {Reason}",
            maintenanceId, recovery.RobotCode, arucoId, reason);
        return await PublishAsync(result, ct)
            ? "Crossing reopened. Eligible waiting robots can continue their existing tasks."
            : "Crossing reopened. Initial directive delivery could not be confirmed. Waiting robots need fresh navigation reports.";
    }

    private async Task<int> ResolveRobotId(string code, CancellationToken ct) =>
        await db.Robots.Where(r => r.RobotCode == code &&
                (navigation.WarehouseId == null || r.WarehouseId == navigation.WarehouseId))
            .Select(r => (int?)r.RobotId).SingleOrDefaultAsync(ct)
        ?? throw new InvalidOperationException("The crossing owner is not registered in this warehouse.");

    private Task<AssignmentRef?> ReadAssignment(int robotId, CancellationToken ct) =>
        db.TaskAssignments.Where(a => a.RobotId == robotId && a.AssignmentStatus == "ACTIVE")
            .Select(a => new AssignmentRef(a.TaskId, a.AssignmentId)).SingleOrDefaultAsync(ct);

    private sealed record AssignmentRef(long TaskId, long AssignmentId);

    private async Task EnsureTaskStop(AssignmentRef assignment, CrossingRecoveryView recovery, CancellationToken ct)
    {
        if (await db.TaskInterventions.AnyAsync(c =>
            c.TaskId == assignment.TaskId && c.State == "CANCEL_REQUESTED", ct)) return;
        // The original Operator request authorizes this durable stop, including retry after a connection loss.
        await interventions.Act(assignment.TaskId, "request-cancel",
            new(recovery.Reason, ExpectedAssignmentId: assignment.AssignmentId), recovery.RequestedBy, ct);
    }

    private async Task NotifyMaintenance(int arucoId, CrossingRecoveryView recovery, int robotId, CancellationToken ct)
    {
        try
        {
            var users = await db.UserRoles.Where(r => r.User.IsActive && r.Role.RoleName == AppRoles.MaintenanceTechnician)
                .Select(r => r.UserId).Distinct().ToListAsync(ct);
            if (users.Count == 0) return;
            db.Notifications.Add(new()
            {
                NotificationCategory = "ROBOT_ALERT", Severity = "WARNING",
                Title = $"Crossing QR{arucoId} requires recovery",
                Message = $"{recovery.RobotCode} is held. Open Intersection Traffic to complete recovery. {recovery.Reason}",
                RelatedRobotId = robotId, RelatedTaskId = recovery.TaskId, CreatedAt = recovery.RequestedAtUtc,
                NotificationRecipients = users.Select(id => new NotificationRecipient { UserId = id }).ToList()
            });
            await db.SaveChangesAsync(ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            db.ChangeTracker.Clear();
            logger.LogWarning(ex, "Crossing recovery is recorded but Maintenance notification could not be saved.");
        }
    }

    private static string ValidateReason(string? reason) =>
        reason?.Trim() is { Length: >= 10 and <= 400 } value ? value :
            throw new ArgumentException("Enter an inspection or incident reason of 10 to 400 characters.");

    private async Task<bool> PublishAsync(NavigationOperation result, CancellationToken ct)
    {
        try { await NavigationMqttDispatch.PublishAsync(mqtt, result.Directives, ct); return true; }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            logger.LogWarning(ex, "Crossing recovery directives could not be delivered.");
            return false;
        }
    }
}
