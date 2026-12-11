using System.Text.Json;

namespace SmartFleetBE.DTOs;

public sealed record PhysicalOdometrySegment(long MissionId, int MapRevision, int WaypointIndex,
    int FromArUcoId, int ToArUcoId, decimal DistanceM, decimal LengthM, string Phase);

public sealed record PhysicalOdometryTracking(Guid SessionId, long Sequence, DateTimeOffset CapturedAtUtc,
    PhysicalOdometrySegment? Segment)
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true
    };

    public bool IsAfter(PhysicalOdometryTracking previous) => SessionId == previous.SessionId
        ? Sequence > previous.Sequence : CapturedAtUtc > previous.CapturedAtUtc;

    // Optional tracking cannot invalidate legacy battery/distance telemetry.
    public static PhysicalOdometryTracking? Read(JsonElement? input, DateTimeOffset receivedAt)
    {
        if (input is not { ValueKind: JsonValueKind.Object } json || !json.TryGetProperty("segment", out _))
            return null;
        try
        {
            var tracking = json.Deserialize<PhysicalOdometryTracking>(Options);
            if (tracking is null || tracking.SessionId == Guid.Empty || tracking.Sequence <= 0 ||
                (receivedAt - tracking.CapturedAtUtc).TotalSeconds is < -1 or > 3)
                return null;
            if (tracking.Segment is { } segment &&
                (segment.MissionId <= 0 || segment.MapRevision <= 0 || segment.WaypointIndex is < 1 or > 100 ||
                 segment.FromArUcoId is < 0 or >= 50 || segment.ToArUcoId is < 0 or >= 50 ||
                 segment.FromArUcoId == segment.ToArUcoId || segment.DistanceM is < 0 or > 100 ||
                 segment.LengthM is < .1m or > 20 || segment.Phase is not ("MOVING" or "HOLD")))
                return null;
            return tracking;
        }
        catch (JsonException) { return null; }
    }
}
