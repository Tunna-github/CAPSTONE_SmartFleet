using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;

namespace SmartFleetBE.Services;

public sealed record LoadRecoveryDestination(int? StationId, string? StationName, int? ArucoId, string? Problem)
{
    internal string Instructions => Problem ??
        $"Maintenance: move the load to {StationName} (QR{ArucoId}) and confirm it there before requeueing.";
}

// The location belongs to the failed mission and survives later robot movement or a BE restart.
internal sealed record LoadRecoveryLocation(long MissionId, int? MapRevision, double? Col, double? Row);

internal sealed class TaskLoadRecovery(SmartFleetDbContext db, QrDemoRouteService routes, RobotPoseStore? poses)
{
    internal static LoadRecoveryLocation? ReadLocation(TaskIntervention? control, long missionId)
    {
        var location = control?.LoadRecoveryLocationJson is { } json
            ? JsonSerializer.Deserialize<LoadRecoveryLocation>(json) : null;
        return location?.MissionId == missionId ? location : null;
    }

    internal async Task<LoadRecoveryLocation?> LocateAsync(TransportTask task, Mission mission, Robot robot,
        DateTime? faultAt, int? reportedCheckpoint, CancellationToken ct)
    {
        string? state = mission.MissionStatus;
        if (state == "FAILED")
            state = await db.MissionStatusHistories.AsNoTracking()
                .Where(h => h.MissionId == mission.MissionId && h.NewStatus == "FAILED")
                .OrderByDescending(h => h.MissionStatusHistoryId).Select(h => h.PreviousStatus).FirstOrDefaultAsync(ct);
        var verified = await db.DeliveryVerifications.AsNoTracking()
            .Where(v => v.MissionId == mission.MissionId && v.IsVerified).Select(v => v.VerificationStage).ToListAsync(ct);
        if (verified.Contains("DELIVERY") ||
            (state is not ("NAVIGATING_TO_DELIVERY" or "AT_DELIVERY") && !verified.Contains("PICKUP"))) return null;

        var execution = await db.MissionExecutions.AsNoTracking().SingleOrDefaultAsync(
            e => e.MissionId == mission.MissionId, ct);
        var map = routes.GetMapForWarehouse(task.WarehouseId);
        var revision = execution?.MapRevision ?? map?.Revision;
        var unknown = new LoadRecoveryLocation(mission.MissionId, revision, null, null);
        if (map == null || map.Revision != revision) return unknown;

        var cells = MapCheckpoints(map);
        if (reportedCheckpoint is int reported && cells.TryGetValue(reported, out var reportedCell))
            return unknown with { Col = reportedCell.Col, Row = reportedCell.Row };

        if (faultAt is DateTime at && poses?.LastMissionPose(robot.RobotCode, map.Revision,
            (mission.LastProgressAt ?? mission.StartExecutionTime ?? mission.CreatedAt).AddSeconds(-2), at) is { } pose)
            return unknown with { Col = pose.X, Row = pose.Y };

        var (last, _) = OperationalAlertService.Checkpoints(execution);
        if (last is int checkpoint && cells.TryGetValue(checkpoint, out var cell))
            return unknown with { Col = cell.Col, Row = cell.Row };
        return unknown;
    }

    internal async Task<LoadRecoveryDestination> SelectAsync(TransportTask task, LoadRecoveryLocation location,
        CancellationToken ct)
    {
        var map = routes.GetMapForWarehouse(task.WarehouseId);
        if (map == null || map.Revision != location.MapRevision || location.Col == null || location.Row == null)
            return new(null, null, null, "Load recovery is on hold because the robot's fault location is unavailable on the active map.");

        var stations = await db.Stations.AsNoTracking().Include(s => s.Zone).ThenInclude(z => z.Warehouse)
            .Include(s => s.Checkpoint)
            .Where(s => s.Zone.WarehouseId == task.WarehouseId &&
                (s.StationId == task.DeliveryStationId || s.StationType == "PICKUP" || s.StationType == "TRANSFER"))
            .ToListAsync(ct);
        var delivery = stations.SingleOrDefault(s => s.StationId == task.DeliveryStationId);
        if (delivery == null || delivery.StationType is not ("DELIVERY" or "TRANSFER") ||
            StationCatalogService.UnavailableReason(delivery, map, task.WarehouseId) != null)
            return new(null, null, null, "Load recovery is on hold because the delivery station is unavailable for redispatch.");

        var deliveryQr = delivery.Checkpoint!.ArucoId;
        var cells = MapCheckpoints(map);
        var reachable = QrDemoRouteService.CheckpointsLeadingTo(map, deliveryQr);
        var station = stations.Where(s => s.StationId != task.DeliveryStationId &&
                StationCatalogService.UnavailableReason(s, map, task.WarehouseId) == null &&
                s.Checkpoint!.ArucoId != deliveryQr && reachable.Contains(s.Checkpoint.ArucoId) &&
                !string.Equals(s.QrCodePayload!.Trim(), delivery.QrCodePayload!.Trim(), StringComparison.Ordinal))
            .OrderBy(s =>
            {
                var point = cells[s.Checkpoint!.ArucoId];
                var dx = point.Col - location.Col.Value;
                var dy = point.Row - location.Row.Value;
                return dx * dx + dy * dy;
            })
            .ThenBy(s => s.Checkpoint!.ArucoId).ThenBy(s => s.StationId).FirstOrDefault();
        return station == null
            ? new(null, null, null, "Load recovery is on hold because no active pickup or transfer station can serve this delivery.")
            : new(station.StationId, station.StationName, station.Checkpoint!.ArucoId, null);
    }

    private static Dictionary<int, (int Col, int Row)> MapCheckpoints(WarehouseMapDocument map) =>
        map.Cells.SelectMany((row, y) => row.Select((cell, x) => (cell, x, y)))
            .Where(p => p.cell.Type == "qr" && p.cell.ArucoId.HasValue)
            .ToDictionary(p => p.cell.ArucoId!.Value, p => (p.x, p.y));
}
