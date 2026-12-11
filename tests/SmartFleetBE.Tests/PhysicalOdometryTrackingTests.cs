using System.Text.Json;
using SmartFleetBE.DTOs;

public class PhysicalOdometryTrackingTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-09T07:00:00Z");
    private static readonly Guid Session = Guid.NewGuid();

    [Fact]
    public void ValidTrackingAndTombstonesRemainSeparateFromLegacyDistance()
    {
        var input = JsonSerializer.SerializeToElement(new
        {
            sessionId = Session, sequence = 7, capturedAtUtc = Now,
            segment = new { missionId = 103, mapRevision = 6, waypointIndex = 1,
                fromArUcoId = 0, toArUcoId = 1, distanceM = .92m, lengthM = .85m, phase = "HOLD" }
        });
        var tracked = PhysicalOdometryTracking.Read(input, Now);
        Assert.NotNull(tracked);
        Assert.Equal(.92m, tracked.Segment!.DistanceM);
        var cleared = PhysicalOdometryTracking.Read(JsonSerializer.SerializeToElement(new
            { sessionId = Session, sequence = 8, capturedAtUtc = Now, segment = (object?)null }), Now);
        Assert.NotNull(cleared);
        Assert.Null(cleared.Segment);
        Assert.True(cleared.IsAfter(tracked));
        Assert.False(tracked.IsAfter(cleared));
        Assert.False((tracked with { SessionId = Guid.NewGuid(), CapturedAtUtc = Now.AddSeconds(-1) }).IsAfter(cleared));
    }

    [Fact]
    public void MalformedOrExpiredExtensionDoesNotDropExistingTelemetry()
    {
        var telemetry = JsonSerializer.Deserialize<RobotTelemetryEvent>(
            """{"encoderDistanceM":12.5,"odometryTracking":{"sequence":"invalid"}}""",
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(12.5m, telemetry!.EncoderDistanceM);
        Assert.Null(PhysicalOdometryTracking.Read(telemetry.OdometryTracking, Now));
        var old = JsonSerializer.SerializeToElement(new
            { sessionId = Session, sequence = 8, capturedAtUtc = Now.AddSeconds(-4), segment = (object?)null });
        Assert.Null(PhysicalOdometryTracking.Read(old, Now));
    }
}
