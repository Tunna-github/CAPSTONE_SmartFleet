using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

public sealed partial class MissionExecutionService
{
    private bool ReroutingEnabled(string code, string robotType) =>
        config.GetValue<bool>("DynamicRerouting:Enabled") && robotType == "SIMULATION" &&
        code.StartsWith("FAST", StringComparison.Ordinal);

    private static int RouteVersion(string payload)
    {
        using var route = JsonDocument.Parse(payload);
        return route.RootElement.TryGetProperty("routeVersion", out var version) ? version.GetInt32() : 0;
    }

    private async Task<ProgressDecision> ReviewRouteAsync(string code, QrDemoRouteService.RouteProgressReport report,
        MissionExecution execution, QrDemoRouteService.MissionView current, IDbContextTransaction tx, CancellationToken ct)
    {
        var anchor = report.WaypointIndex;
        if (!report.RobotStopped || anchor != execution.NextWaypointIndex - 1 || current.DeliveryReached)
            return new(false, "Review requires a stopped robot at the current checkpoint.");
        if (anchor >= current.PickupWaypointIndex && !await Verified(execution.MissionId, "PICKUP", ct))
            return new(false, "Pickup verification required before route review.");
        if (!ReroutingEnabled(code, execution.Mission.Assignment.Robot.RobotType))
            return new(true, "Continue on the assigned route.", "CONTINUE");

        var payload = JsonNode.Parse(execution.RoutePayloadJson)!.AsObject();
        int version = payload["routeVersion"]?.GetValue<int>() ?? 0;
        if (report.RouteVersion != version)
            return version > 0 && report.RouteVersion == version - 1 &&
                payload["rerouteAnchor"]?.GetValue<int>() == anchor
                ? new(true, "Previously committed route.", "REPLACE_ROUTE",
                    Route: JsonSerializer.SerializeToElement(payload, Json))
                : new(false, "Route review version mismatch.");

        var now = DateTime.UtcNow;
        var previousChange = payload["reroutedAtUtc"]?.GetValue<DateTime>();
        var review = routes.ReviewRoute(current, anchor, execution.Mission.LastProgressAt <= now.AddSeconds(-2),
            previousChange >= now.AddSeconds(-8));
        if (review.Waypoints == null)
            return new(true, review.Wait ? "Next corridor is occupied." : "Continue on the assigned route.",
                review.Wait ? "WAIT_ROUTE" : "CONTINUE");

        var assignment = execution.Mission.Assignment;
        var scale = payload["metersPerGridCell"]!.GetValue<decimal>();
        var saved = execution.Mission.MissionWaypoints.OrderBy(w => w.SequenceNumber).ToArray();
        for (int index = anchor + 1; index < review.Waypoints.Count; index++)
        {
            var point = review.Waypoints[index];
            var waypoint = index < saved.Length ? saved[index] : new MissionWaypoint
                { MissionId = execution.MissionId, SequenceNumber = index + 1 };
            if (index >= saved.Length) db.MissionWaypoints.Add(waypoint);
            waypoint.StationId = index == review.PickupIndex ? assignment.Task.PickupStationId :
                index == review.Waypoints.Count - 1 ? assignment.Task.DeliveryStationId : null;
            waypoint.CoordX = -point.Row * scale;
            waypoint.CoordY = -point.Col * scale;
            waypoint.WaypointAction = waypoint.StationId.HasValue ? "WAIT_VERIFICATION" : "PASS_THROUGH";
        }
        db.MissionWaypoints.RemoveRange(saved.Skip(review.Waypoints.Count));
        payload["waypoints"] = JsonSerializer.SerializeToNode(review.Waypoints, Json);
        payload["pickupWaypointIndex"] = review.PickupIndex;
        payload["routeToPickup"] = JsonSerializer.SerializeToNode(review.Waypoints.Take(review.PickupIndex + 1).Select(w => w.ArucoId), Json);
        payload["routeToDelivery"] = JsonSerializer.SerializeToNode(review.Waypoints.Skip(review.PickupIndex).Select(w => w.ArucoId), Json);
        payload["routeVersion"] = version + 1;
        payload["rerouteAnchor"] = anchor;
        payload["reroutedAtUtc"] = now;
        execution.RoutePayloadJson = payload.ToJsonString(Json);
        execution.Revision++;
        execution.UpdatedAt = now;
        db.SystemAuditLogs.Add(new()
        {
            ActionCategory = "NAVIGATION", ActionName = "MISSION_REROUTED", EntityType = "Mission",
            EntityId = execution.MissionId.ToString(), CreatedAt = now,
            Description = JsonSerializer.Serialize(new { code, checkpoint = report.ArucoId, version = version + 1,
                oldCost = review.OldCost, newCost = review.NewCost }, Json)
        });
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        routes.RestoreMission(ReadRoute(execution), execution.RoutePayloadJson);
        return new(true, "Route replaced at a confirmed checkpoint.", "REPLACE_ROUTE", NotifyWorkspace: true,
            Route: JsonSerializer.SerializeToElement(payload, Json));
    }
}
