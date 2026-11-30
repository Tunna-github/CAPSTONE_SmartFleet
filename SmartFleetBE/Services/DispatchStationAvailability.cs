using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

internal static class DispatchStationAvailability
{
    // In the serializable dispatch transaction, an ACTIVE assignment claims both stations.
    public static async Task<Dictionary<int, string>> Reservations(
        SmartFleetDbContext db, TransportTask task, CancellationToken ct)
    {
        var pickup = task.PickupStationId;
        var delivery = task.DeliveryStationId;
        var claims = await db.TaskAssignments.Where(a => a.AssignmentStatus == "ACTIVE" &&
                a.TaskId != task.TaskId && a.Task.WarehouseId == task.WarehouseId &&
                (a.Task.PickupStationId == pickup || a.Task.PickupStationId == delivery ||
                 a.Task.DeliveryStationId == pickup || a.Task.DeliveryStationId == delivery))
            .Select(a => new { a.Task.PickupStationId, a.Task.DeliveryStationId, a.Robot.RobotCode })
            .ToListAsync(ct);
        var result = new Dictionary<int, string>();
        foreach (var claim in claims)
        {
            result.TryAdd(claim.PickupStationId, claim.RobotCode);
            result.TryAdd(claim.DeliveryStationId, claim.RobotCode);
        }
        return result;
    }

    public static string? BlockReason(QrDemoRouteService routes, TransportTask task,
        string robotCode, IReadOnlyDictionary<int, string> reservations) =>
        routes.StationBlockReason(task.TaskId, robotCode,
            reservations.GetValueOrDefault(task.PickupStationId),
            reservations.GetValueOrDefault(task.DeliveryStationId));
}
