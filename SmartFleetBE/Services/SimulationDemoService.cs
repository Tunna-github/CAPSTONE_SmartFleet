using System.Data;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;

namespace SmartFleetBE.Services;

public sealed record DemoRobotSelection(string RobotCode, bool Enabled, int? ArucoId, int HeadingDeg);
public sealed record DemoLayoutWrite(Guid RequestId, string ExpectedMapKey, int ExpectedMapRevision,
    int ExpectedRevision, List<DemoRobotSelection> Robots, string Reason, bool Confirmed, string? Mode = null);
public sealed record DemoLayoutEnvelope(string SceneId, string WorldSha256, int WarehouseId,
    int MapRevision, DemoLayoutWrite Request);

public sealed class SimulationDemoService(SmartFleetDbContext db, IConfiguration config, SimulationScene scene,
    NavigationCoordinator navigation, QrDemoRouteService routes, RobotPoseStore poses, FleetRealtimePublisher realtime)
{
    public const string Kind = "SIMULATION_SETUP";
    private string[] Codes => scene.Robots.Select(r=>r.Code).ToArray();
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { PropertyNameCaseInsensitive = true };
    private string MapKey => config["Deployment:MapKey"] ?? "local";
    private Guid HostId => Guid.TryParse(config["MapSwitch:HostId"], out var id) ? id : Guid.Empty;
    private bool Enabled => config.GetValue<bool>("SharedDatabase:Enabled") && config.GetValue<bool>("Simulation:Enabled") && HostId != Guid.Empty;

    public static void Validate(DemoLayoutWrite value, SimulationScene scene)
    {
        var codes=scene.Robots.Select(r=>r.Code).ToHashSet(StringComparer.Ordinal);
        if (value.RequestId == Guid.Empty || value.ExpectedRevision < 0 || value.ExpectedMapRevision < 0 ||
            value.ExpectedMapKey is not ("map1" or "map2") || !value.Confirmed ||
            string.IsNullOrWhiteSpace(value.Reason) || value.Reason.Length > 500 || value.Robots == null ||
            value.Robots.Count != codes.Count || value.Robots.Any(r => r == null) || !value.Robots.Select(r => r.RobotCode).ToHashSet(StringComparer.Ordinal).SetEquals(codes))
            throw new ArgumentException("Select the commissioned simulation identities for this map, its revision, a reason and confirm the idle setup.");
        var mode=DemoFleetModePolicy.Mode(value);
        if (mode is not ("SIMULATION_ONLY" or "PHYSICAL_ONLY" or "HYBRID") ||
            value.ExpectedMapKey=="map2" && mode!="SIMULATION_ONLY" ||
            mode=="PHYSICAL_ONLY" && value.Robots.Any(r=>r.Enabled))
            throw new ArgumentException("Map 2 is simulation only. Physical-only mode requires all virtual robots disabled.");
        var occupied = new HashSet<int>();
        foreach (var r in value.Robots) {
            if (r.HeadingDeg is not (0 or 90 or -90 or 180)) throw new ArgumentException("Choose N, E, S or W.");
            if (!r.Enabled) continue;
            var anchor = scene.Anchors.SingleOrDefault(a => a.ArucoId == r.ArucoId);
            if (anchor == null || scene.Intersections.Contains(anchor.ArucoId) || anchor.OperationalRole == "CHARGING")
                throw new ArgumentException("Choose a commissioned QR outside intersections and charging bays.");
            if (!occupied.Add(anchor.ArucoId)) throw new ArgumentException("Two simulation robots cannot start at the same QR.");
        }
    }

    private async Task<SceneChangeControl> LockGate(CancellationToken ct)
    {
        var query = db.SceneChangeControls.AsQueryable();
        if (db.Database.IsRelational()) query = db.SceneChangeControls.FromSqlRaw("SELECT * FROM \"MapSwitchControl\" WHERE \"Id\"=1 FOR UPDATE");
        return await query.SingleOrDefaultAsync(x => x.Id == 1, ct)
            ?? throw new InvalidOperationException("The host scene gate is not configured.");
    }

    private async Task<string?> Blocked(CancellationToken ct)
    {
        if (await db.TaskAssignments.AnyAsync(a => a.AssignmentStatus == "ACTIVE", ct) ||
            await db.Missions.AnyAsync(m => m.MissionStatus != "COMPLETED" && m.MissionStatus != "FAILED" && m.MissionStatus != "ABORTED", ct))
            return "Finish or recover every active/interrupted mission before arranging the simulation.";
        if (await db.TaskInterventions.AnyAsync(x => x.Paused || x.State == "CANCEL_STOP_PENDING" || x.State == "RETURNING_HOME" ||
            x.State == "CANCEL_REQUESTED" || x.CommandId != null && !x.CommandAcknowledged && x.State != "NORMAL", ct))
            return "A robot safety hold or stop acknowledgement still needs recovery.";
        if (await db.ChargingJobs.AnyAsync(j => j.State != "COMPLETED", ct) || await db.StationBerths.AnyAsync(ct))
            return "Finish/recover charging and release its berth before simulation placement.";
        foreach (var code in Codes) if (!navigation.CanRemoveStoppedSimulation(code))
            return "A simulation robot still owns an intersection. Recover its traffic lock first.";
        return null;
    }

    private void CheckScene(DemoLayoutWrite value)
    {
        if (!Enabled || !scene.Matches(navigation.GetMap()) || value.ExpectedMapKey != MapKey ||
            value.ExpectedMapRevision != navigation.GetMap().Revision || navigation.WarehouseId != scene.WarehouseId)
            throw new InvalidOperationException("The active map/world changed or the host is not configured. Refresh before placement.");
    }

    private void CheckOtherOccupants(DemoLayoutWrite value)
    {
        var held = navigation.GetCheckpointOccupants().Where(p => !Codes.Contains(p.Key, StringComparer.OrdinalIgnoreCase))
            .SelectMany(p => p.Value).ToHashSet();
        if (value.Robots.Any(r => r.Enabled && held.Contains(r.ArucoId!.Value)))
            throw new InvalidOperationException("A selected QR is occupied or held by another robot. Move the physical robot and obtain its real camera report first.");
    }

    public async Task<object> Read(CancellationToken ct)
    {
        if (!Enabled) return new { available = false, blockedReason = "The shared simulation host is not configured." };
        var saved = await db.SimulationDemoLayouts.AsNoTracking().SingleOrDefaultAsync(x => x.MapKey == MapKey, ct);
        var operation = saved == null ? null : await db.SceneChangeRequests.AsNoTracking().SingleOrDefaultAsync(x => x.Id == saved.RequestId, ct);
        // A full warehouse/world switch starts a new simulator volume. Its
        // defaults are authoritative until Admin applies a layout on that map.
        var useSaved = saved != null && !(saved.AppliedAt == null && operation?.State == "SUCCEEDED");
        if (!useSaved) operation = null;
        var registry = await db.Robots.AsNoTracking().Where(r => Codes.Contains(r.RobotCode)).ToListAsync(ct);
        var live = routes.GetRobotLocalizations();
        var slots = !useSaved ? Codes.Select(code => new DemoRobotSelection(code,
            registry.Any(r => r.RobotCode == code && r.IsActive), live.TryGetValue(code, out var p) ? p.ArucoId : null,
            live.TryGetValue(code, out var h) && h.HeadingDeg.HasValue ? NearestHeading(h.HeadingDeg.Value) : 0)).ToList()
            : JsonSerializer.Deserialize<DemoLayoutEnvelope>(saved!.LayoutJson, Json)!.Request.Robots;
        var worker = await db.SceneChangeWorkers.AnyAsync(w => w.HostId == HostId && w.LastSeenAt > DateTime.UtcNow.AddSeconds(-25), ct);
        var gate = await db.SceneChangeControls.AsNoTracking().SingleAsync(x => x.Id == 1, ct);
        var other = navigation.GetCheckpointOccupants().Where(p => !Codes.Contains(p.Key, StringComparer.OrdinalIgnoreCase))
            .SelectMany(p => p.Value).Distinct().ToArray();
        var physical = await db.Robots.AsNoTracking().Where(r => r.RobotType == "PHYSICAL" && r.WarehouseId == scene.WarehouseId)
            .Select(r => new { r.RobotCode, r.ConnectionStatus }).ToListAsync(ct);
        var mode=useSaved ? DemoFleetModePolicy.Mode(JsonSerializer.Deserialize<DemoLayoutEnvelope>(saved!.LayoutJson,Json)!.Request) : MapKey=="map2" ? "SIMULATION_ONLY" : "HYBRID";
        return new { available = worker, mapKey = MapKey, warehouseId=scene.WarehouseId, mode,
            activeMode=await DemoFleetModePolicy.Read(db,config,ct), mapRevision = navigation.GetMap().Revision, revision = saved?.Revision ?? 0,
            robots = slots, actualRobots = registry.Select(r => new { r.RobotCode, r.IsActive, r.ConnectionStatus }),
            physicalRobots = physical.Select(r => new { r.RobotCode, r.ConnectionStatus,
                arucoId = live.TryGetValue(r.RobotCode, out var p) ? (int?)p.ArucoId : null,
                source = live.TryGetValue(r.RobotCode, out var s) ? s.Source : null }),
            blockedQrIds = other,
            checkpoints = scene.Anchors.Where(a => !scene.Intersections.Contains(a.ArucoId) && a.OperationalRole != "CHARGING")
                .Select(a => new { a.ArucoId, a.Row, a.Col }).OrderBy(a => a.ArucoId),
            blockedReason = !worker ? "Start the host map manager first." : gate.ActiveRequestId != null ?
                "A shared scene setup/change or recovery hold is in progress." : await Blocked(ct),
            operation = operation == null ? null : new { operation.Id, operation.State, operation.Message,
                backupReady = operation.BackupSha256 != null, operation.UpdatedAt } };
    }

    private static int NearestHeading(double heading) => new[] { 0, 90, -90, 180 }
        .MinBy(h => Math.Abs(Wrap(heading - h)));
    private static double Wrap(double v) => (v + 540) % 360 - 180;

    public async Task<object> Request(DemoLayoutWrite value, int actor, CancellationToken ct)
    {
        Validate(value, scene); CheckScene(value);
        value = value with { Robots = value.Robots.OrderBy(r => r.RobotCode).ToList() };
        var envelope = new DemoLayoutEnvelope(scene.SceneId, scene.WorldSha256, scene.WarehouseId, navigation.GetMap().Revision, value);
        var payload = JsonSerializer.Serialize(envelope, Json);
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var gate = await LockGate(ct);
        var previous = await db.SceneChangeRequests.SingleOrDefaultAsync(x => x.Id == value.RequestId, ct);
        if (previous != null) {
            if (previous.Kind != Kind || previous.RequestedBy != actor || previous.PayloadJson != payload)
                throw new InvalidOperationException("Request ID belongs to different scene setup data.");
            await tx.CommitAsync(ct); return new { requestId = previous.Id };
        }
        if (gate.ActiveRequestId != null) throw new InvalidOperationException("A shared scene change or recovery hold is already in progress.");
        if (!await db.SceneChangeWorkers.AnyAsync(w => w.HostId == HostId && w.LastSeenAt > DateTime.UtcNow.AddSeconds(-25), ct))
            throw new InvalidOperationException("The host map manager is offline.");
        if (await Blocked(ct) is string blocked) throw new InvalidOperationException(blocked);
        CheckOtherOccupants(value);
        var robots = await db.Robots.Where(r => Codes.Contains(r.RobotCode)).ToListAsync(ct);
        if (robots.Count != Codes.Length || robots.Any(r => r.RobotType != "SIMULATION" || r.WarehouseId != scene.WarehouseId))
            throw new InvalidOperationException("Every commissioned virtual robot must be registered SIMULATION in the active warehouse. Physical identities cannot be placed.");
        var row = await db.SimulationDemoLayouts.SingleOrDefaultAsync(x => x.MapKey == MapKey, ct);
        if ((row?.Revision ?? 0) != value.ExpectedRevision) throw new InvalidOperationException("Another Admin changed this setup. Refresh before retrying.");
        var now = DateTime.UtcNow;
        db.SceneChangeRequests.Add(new() { Id = value.RequestId, HostId = HostId, SourceKey = MapKey, TargetKey = MapKey,
            Kind = Kind, PayloadJson = payload, RequestedBy = actor, Reason = value.Reason.Trim(), RequestedAt = now, UpdatedAt = now });
        if (row == null) db.SimulationDemoLayouts.Add(row = new() { MapKey = MapKey });
        row.Revision++; row.RequestId = value.RequestId; row.LayoutJson = payload; row.UpdatedBy = actor;
        row.UpdatedAt = now; row.AppliedAt = null; row.StoppedAt = null; gate.ActiveRequestId = value.RequestId;
        Audit(actor, value.RequestId, "REQUEST_SIMULATION_SETUP", payload);
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct);
        return new { requestId = value.RequestId };
    }

    private async Task<(SceneChangeRequest Job, SimulationDemoLayout Layout, DemoLayoutEnvelope Envelope, SceneChangeControl Gate)> Owned(Guid id, CancellationToken ct)
    {
        var gate = await LockGate(ct);
        var job = await db.SceneChangeRequests.SingleOrDefaultAsync(x => x.Id == id, ct) ?? throw new KeyNotFoundException();
        if (gate.ActiveRequestId != id || job.Kind != Kind || job.HostId != HostId || job.TargetKey != MapKey)
            throw new InvalidOperationException("This host setup no longer owns the scene gate.");
        var layout = await db.SimulationDemoLayouts.SingleAsync(x => x.MapKey == MapKey && x.RequestId == id, ct);
        var envelope = JsonSerializer.Deserialize<DemoLayoutEnvelope>(job.PayloadJson!, Json)!;
        CheckScene(envelope.Request); Validate(envelope.Request, scene);
        if (envelope.SceneId != scene.SceneId || envelope.WorldSha256 != scene.WorldSha256 || envelope.WarehouseId != scene.WarehouseId)
            throw new InvalidOperationException("Commissioned world identity changed.");
        if (await Blocked(ct) is string blocked) throw new InvalidOperationException(blocked);
        CheckOtherOccupants(envelope.Request);
        return (job, layout, envelope, gate);
    }

    // Trusted host calls only after stopping the actual Webots process. It may
    // clear virtual occupancy, never physical data, mission history or leases.
    public async Task ConfirmStopped(Guid id, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var (job, layout, envelope, _) = await Owned(id, ct);
        if (job.State != "STOPPING_WORLD") throw new InvalidOperationException("Expected the host's stopped-world stage.");
        var robots = await db.Robots.Where(r => Codes.Contains(r.RobotCode)).ToListAsync(ct);
        if (robots.Count != Codes.Length || robots.Any(r => r.RobotType != "SIMULATION" || r.WarehouseId != scene.WarehouseId))
            throw new InvalidOperationException("Simulation registry changed; physical data retained.");
        foreach (var robot in robots) {
            robot.IsActive = envelope.Request.Robots.Single(r => r.RobotCode == robot.RobotCode).Enabled;
            robot.ConnectionStatus = "OFFLINE"; robot.LastHeartbeatTime = null; robot.LastTelemetryTime = null;
            robot.RegistryRevision++; robot.UpdatedAt = DateTime.UtcNow;
        }
        layout.StoppedAt = DateTime.UtcNow; job.UpdatedAt = DateTime.UtcNow;
        Audit(job.RequestedBy, id, "SIMULATION_WORLD_STOPPED", "Trusted host confirmed Webots stopped. Only this world's commissioned simulation occupancy is reset; physical poses and locks retained.");
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct);
        foreach (var code in Codes) {
            navigation.RemoveStoppedSimulationOccupancy(code); routes.RemoveStoppedSimulationPosition(code); poses.RemoveSimulationPose(code);
        }
        await Changed(ct);
    }

    public async Task Complete(Guid id, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var (job, layout, envelope, gate) = await Owned(id, ct);
        if (job.State != "VERIFYING" || layout.StoppedAt == null || job.BackupSha256 == null)
            throw new InvalidOperationException("Stopped-world proof, verified backup and verification stage are required.");
        var localizations = routes.GetRobotLocalizations(); var measured = poses.Snapshot(navigation.GetMap().Revision);
        var registry = await db.Robots.Where(r => Codes.Contains(r.RobotCode)).ToListAsync(ct);
        foreach (var slot in envelope.Request.Robots) {
            var robot = registry.Single(r => r.RobotCode == slot.RobotCode);
            if (robot.RobotType != "SIMULATION" || robot.WarehouseId != scene.WarehouseId || robot.IsActive != slot.Enabled)
                throw new InvalidOperationException("Simulation registry differs from the requested layout.");
            if (!slot.Enabled) {
                if (localizations.ContainsKey(slot.RobotCode) || measured.Any(p => p.RobotCode == slot.RobotCode))
                    throw new InvalidOperationException("Disabled simulation still reports a position.");
                continue;
            }
            var anchor = scene.Anchors.Single(a => a.ArucoId == slot.ArucoId);
            if (robot.ConnectionStatus != "ONLINE" || !RobotPresencePolicy.IsFresh(robot, DateTime.UtcNow, config) ||
                !localizations.TryGetValue(slot.RobotCode, out var camera) || camera.Source != "ARUCO_IMU" || camera.ReceivedAtUtc <= layout.StoppedAt ||
                camera.ArucoId != slot.ArucoId || camera.HeadingDeg == null || Math.Abs(Wrap(camera.HeadingDeg.Value - slot.HeadingDeg)) > 15 ||
                !measured.Any(p => p.RobotCode == slot.RobotCode && p.Source == "SIMULATION_GROUND_TRUTH" &&
                    Math.Abs(p.X - anchor.Col) < .6 && Math.Abs(p.Y - anchor.Row) < .6 && Math.Abs(Wrap(p.Yaw - slot.HeadingDeg)) < 15))
                throw new InvalidOperationException("Wait for actual Webots pose and camera READY at every selected QR/heading.");
        }
        layout.AppliedAt = DateTime.UtcNow; job.State = "SUCCEEDED"; job.UpdatedAt = DateTime.UtcNow;
        job.Message = "Simulation setup applied and camera verified. Physical robot position remains camera-controlled.";
        gate.ActiveRequestId = null;
        Audit(job.RequestedBy, id, "SIMULATION_SETUP_APPLIED", job.Message);
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct); await Changed(ct);
    }

    public async Task Retry(Guid id, string reason, int actor, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(reason) || reason.Length > 500) throw new ArgumentException("A retry reason is required.");
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var (job, _, _, _) = await Owned(id, ct);
        if (job.State != "FAILED_HOLD") throw new InvalidOperationException("Only the retained failed simulation setup can be retried.");
        job.State = "REQUESTED"; job.Message = "Admin requested reinspection and retry of the retained setup."; job.UpdatedAt = DateTime.UtcNow;
        Audit(actor, id, "RETRY_SIMULATION_SETUP", reason.Trim());
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct);
    }

    private async Task Changed(CancellationToken ct)
    {
        try { await realtime.SimulationLayoutChangedAsync(ct); foreach (var code in Codes) await realtime.RobotUpdatedAsync(code, ct); }
        catch (Exception) when (!ct.IsCancellationRequested) { /* Durable state remains authoritative; clients refresh snapshots. */ }
    }
    private void Audit(int actor, Guid id, string action, string description) => db.SystemAuditLogs.Add(new() {
        UserId = actor, ActionCategory = "SIMULATION", ActionName = action, EntityType = "SimulationDemoLayout",
        EntityId = id.ToString(), Description = description.Length > 1000 ? description[..1000] : description, CreatedAt = DateTime.UtcNow });
}
