using Microsoft.EntityFrameworkCore;
using System.Text.Json;
using System.Text.RegularExpressions;
using SmartFleetBE.Constants;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

public static class OperationalAlertService
{
    // Call within the caller's transaction. One open incident represents one alarm episode.
    public static async Task RaiseAsync(SmartFleetDbContext db, Robot robot, string type,
        string severity, string reason, DateTime now, long? taskId = null, long? missionId = null,
        CancellationToken ct = default, LoadRecoveryDestination? loadRecovery = null)
    {
        if (await db.RobotIncidents.AnyAsync(i => i.RobotId == robot.RobotId &&
            i.IncidentType == type && !i.IsResolved && i.MissionId == missionId, ct)) return;
        var incident = new RobotIncident { RobotId = robot.RobotId, IncidentType = type,
            Severity = severity, Description = reason, CreatedAt = now, TaskId = taskId, MissionId = missionId };
        db.RobotIncidents.Add(incident);
        var execution = missionId.HasValue
            ? await db.MissionExecutions.AsNoTracking().SingleOrDefaultAsync(e => e.MissionId == missionId, ct)
            : null;
        var (last, next) = Checkpoints(execution);
        var location = last.HasValue ? $"Last confirmed ArUco QR{last}" : "No ArUco checkpoint confirmed";
        if (next.HasValue) location += $" · Next planned QR{next}";
        if (loadRecovery != null) location += $" · {loadRecovery.Instructions}";
        var task = taskId is long id ? await db.TransportTasks.FindAsync([id], ct) : null;
        var taskLabel = taskId is long relatedId ? $" · {TaskLabel(relatedId, task?.TaskTrackingCode)}" : "";
        var notification = new Notification { NotificationCategory = "ROBOT_ALERT",
            Title = $"{robot.RobotCode}{taskLabel} · {AlertTitle(type)}",
            Message = missionId.HasValue ? $"{reason} · {location}" : reason, Severity = severity,
            CreatedAt = now, RelatedRobotId = robot.RobotId, RelatedTaskId = taskId,
            RelatedMissionId = missionId, RelatedIncident = incident };
        await AddToFleetInboxAsync(db, notification, ct);
    }

    private static string AlertTitle(string type) => type switch
    {
        "MISSION_FAILED" => "Mission failed",
        "MISSION_STALLED" => "Checkpoint timeout",
        "START_ACK_TIMEOUT" => "Mission start timed out",
        "OFFLINE" => "Robot disconnected",
        "LOW_BATTERY" => "Battery low",
        "CRITICAL_BATTERY" => "Battery critical",
        "VERIFICATION_MISMATCH" => "Verification mismatch",
        "CHARGING_FAILED" => "Charging failed",
        "MISSION_ENERGY_RISK" => "Mission battery risk",
        "TASK_ENERGY_INSUFFICIENT" => "Insufficient battery for task",
        _ => type.Replace('_', ' ').ToLowerInvariant()
    };

    internal static (int? Last, int? Next) Checkpoints(MissionExecution? execution)
    {
        if (execution == null) return (null, null);
        try
        {
            using var route = JsonDocument.Parse(execution.RoutePayloadJson);
            if (!route.RootElement.TryGetProperty("waypoints", out var points) || points.ValueKind != JsonValueKind.Array)
                return (null, null);
            int? At(int index) => index >= 0 && index < points.GetArrayLength() &&
                points[index].TryGetProperty("arucoId", out var id) && id.TryGetInt32(out var value) ? value : null;
            return (At(execution.NextWaypointIndex - 1), At(execution.NextWaypointIndex));
        }
        catch (JsonException) { return (null, null); }
        catch (InvalidOperationException) { return (null, null); }
    }

    public static Task TaskMilestoneAsync(SmartFleetDbContext db, Robot robot, TransportTask task,
        long missionId, bool completed, DateTime now, CancellationToken ct) =>
        AddToFleetInboxAsync(db, new Notification
        {
            NotificationCategory = "TASK_NOTIFICATION", Severity = "INFO", RelatedRobotId = robot.RobotId,
            RelatedTaskId = task.TaskId, RelatedMissionId = missionId, CreatedAt = now,
            Title = $"{robot.RobotCode} · {TaskLabel(task.TaskId, task.TaskTrackingCode)} · {(completed ? "Task completed" : "Task assigned")}",
            Message = completed ? "Delivery was verified and the robot confirmed completion." :
                "A mission was created and its command is queued for the robot."
        }, ct);

    private static string TaskLabel(long id, string? trackingCode)
    {
        var legacy = Regex.Match(trackingCode?.Trim() ?? "", @"^(?:T)?([0-9]{1,3})$", RegexOptions.IgnoreCase);
        return legacy.Success ? "T" + legacy.Groups[1].Value.PadLeft(3, '0') : $"T{id:D3}";
    }

    private static async Task AddToFleetInboxAsync(SmartFleetDbContext db, Notification notification, CancellationToken ct)
    {
        var recipients = await db.UserRoles.Where(ur => ur.User.IsActive &&
            (ur.Role.RoleName == AppRoles.Admin || ur.Role.RoleName == AppRoles.WarehouseOperator ||
             ur.Role.RoleName == AppRoles.MaintenanceTechnician))
            .Select(ur => ur.UserId).Distinct().ToListAsync(ct);
        foreach (var id in recipients) notification.NotificationRecipients.Add(new NotificationRecipient { UserId = id });
        db.Notifications.Add(notification);
    }
}
