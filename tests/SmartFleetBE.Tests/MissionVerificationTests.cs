using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging.Abstractions;
using System.Data.Common;
using SmartFleetBE.Constants;
using SmartFleetBE.Controllers;
using SmartFleetBE.DTOs;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;
using SmartFleetBE.Services;

namespace SmartFleetBE.Tests;

public sealed class MissionVerificationTests
{
    // Set SMARTFLEET_TEST_PG only in the local test runner, never in source.
    // PostgreSQL runs use isolated schemas and never modify operational tables.
    internal sealed class Fixture : IDisposable
    {
        private readonly string temp = Path.Combine(Path.GetTempPath(), "fe07-" + Guid.NewGuid().ToString("N"));
        private readonly string? schema;
        private readonly DbContextOptions<SmartFleetDbContext> options;
        public SmartFleetDbContext Db { get; private set; }
        public NavigationCoordinator Nav { get; private set; }
        public QrDemoRouteService Routes { get; private set; }
        public IConfiguration Config { get; } = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
            { ["DemoRoute:Enabled"]="true", ["Verification:MaxQrAttempts"]="3" }).Build();
        public Fixture(bool recoveryMap = false)
        {
            var builder = new DbContextOptionsBuilder<SmartFleetDbContext>();
            if (Environment.GetEnvironmentVariable("SMARTFLEET_TEST_PG") is { Length: >0 } connection)
            {
                schema = "fe07_test_" + Guid.NewGuid().ToString("N");
                var cs = new Npgsql.NpgsqlConnectionStringBuilder(connection) { SearchPath = schema, Pooling = false };
                builder.UseNpgsql(cs.ConnectionString);
                options = builder.Options; Db = new(options);
                SchemaCommand(create:true);
                Db.Database.ExecuteSqlRaw(Db.Database.GenerateCreateScript());
            }
            else
            {
                builder.UseInMemoryDatabase(Guid.NewGuid().ToString(), b => b.EnableNullChecks(false))
                    .ConfigureWarnings(w => w.Ignore(InMemoryEventId.TransactionIgnoredWarning));
                options = builder.Options; Db = new(options);
            }
            Nav = null!; Routes = null!; ResetRoutes(recoveryMap);
            var now = DateTime.UtcNow;
            Db.Warehouses.Add(new Warehouse { WarehouseId=1, WarehouseCode="W1", WarehouseName="Test", IsActive=true, CreatedAt=now });
            Db.Zones.Add(new Zone { ZoneId=1, WarehouseId=1, ZoneCode="Z1", ZoneName="Test", ZoneType="STORAGE", IsActive=true, CreatedAt=now });
            Db.Stations.AddRange(new Station { StationId=1, ZoneId=1, StationCode="P1", StationName="Pickup", StationType="PICKUP", QrCodePayload="STATION:P1", IsActive=true, CreatedAt=now },
                new Station { StationId=2, ZoneId=1, StationCode="D1", StationName="Delivery", StationType="DELIVERY", QrCodePayload="STATION:D1", IsActive=true, CreatedAt=now });
            Db.Users.Add(new User { UserId=1, Username="operator", Email="operator@test.invalid", FullName="Test Operator", PasswordHash="test-only", IsActive=true, CreatedAt=now });
            Db.Roles.Add(new Role { RoleId=1, RoleName=AppRoles.WarehouseOperator, CreatedAt=now });
            Db.UserRoles.Add(new UserRole { UserId=1, RoleId=1, AssignedAt=now });
            Db.Robots.Add(new Robot { RobotId=1, WarehouseId=1, RobotCode="R01", RobotType="SIMULATED", Model="Test", ControlSoftware="Test",
                MqttClientIdentifier="test-r01", OperationalStatus="BUSY", ConnectionStatus="ONLINE", IsActive=true,
                BatteryPercent=80, LastHeartbeatTime=now, LastTelemetryTime=now, CreatedAt=now });
            Db.TransportTasks.Add(new TransportTask { TaskId=1, TaskTrackingCode="T1", WarehouseId=1, PickupStationId=1,
                DeliveryStationId=2, CreatedBy=1, PackageCode="BOX-1", PriorityLevel=2, PayloadWeightKg=1,
                TaskStatus="EXECUTING", DispatchMode="MANUAL", CreatedAt=now });
            Db.TaskAssignments.Add(new TaskAssignment { AssignmentId=1, TaskId=1, RobotId=1, AssignmentType="MANUAL", AssignmentStatus="ACTIVE", AssignedAt=now });
            Db.Missions.Add(new Mission { MissionId=1, AssignmentId=1, MissionCode="M1", MissionStatus="NAVIGATING_TO_PICKUP", CreatedAt=now });
            Db.SaveChanges();
            if (schema != null) Db.Database.ExecuteSqlRaw("SELECT setval(pg_get_serial_sequence('\"Users\"', 'UserID'), (SELECT max(\"UserID\") FROM \"Users\"));");
            Db.StationCheckpoints.AddRange(new() { StationId=1, WarehouseId=1, ArucoId=1 }, new() { StationId=2, WarehouseId=1, ArucoId=2 });
            Db.OperatorStationAssignments.AddRange(new() { StationId=1, UserId=1, CanPickup=true, CanDelivery=false, AssignedBy=1, UpdatedAt=now },
                new() { StationId=2, UserId=1, CanPickup=false, CanDelivery=true, AssignedBy=1, UpdatedAt=now });
            Db.SaveChanges();
            Routes.ConfigureTask(1,1,2);
            Assert.True(Routes.ReceiveProgress("R01", new() { Event="READY", ArucoId=0, MapRevision=Nav.GetMap().Revision,
                HeadingDeg=0, LocalizationSource="ARUCO_IMU", ReprojectionErrorPx=.1, StableFrames=5 }).Accepted);
            MissionExecutionService.PrepareAsync(Db, Routes, Db.TaskAssignments.Single(), default).GetAwaiter().GetResult();
            Db.SaveChanges();
        }
        private void ResetRoutes(bool recoveryMap = false)
        {
            var env = new Env { ContentRootPath=temp };
            Nav = new NavigationCoordinator(env, Config, NullLogger<NavigationCoordinator>.Instance);
            if (Nav.GetMap().Cells.SelectMany(r=>r).Count(c=>c.ArucoId.HasValue)<3)
            {
                var map = Nav.GetMap();
                map.Cells = Enumerable.Range(0,18).Select(_=>Enumerable.Range(0,28).Select(_=>new WarehouseMapCell { Type="floor" }).ToList()).ToList();
                for(var i=0;i<3;i++) map.Cells[5][10+i]=new WarehouseMapCell { Type="qr", Label=$"QR{i}", ArucoId=i, MarkerYawDeg=0, MarkerSizeM=.04 };
                map.Links = [["QR0","QR1"],["QR1","QR2"]];
                if (recoveryMap)
                {
                    map.Cells[5][15] = map.Cells[5][12];
                    map.Cells[5][12] = new() { Type = "qr", Label = "QR3", ArucoId = 3, MarkerYawDeg = 0, MarkerSizeM = .04 };
                    map.Cells[5][14] = new() { Type = "qr", Label = "QR4", ArucoId = 4, MarkerYawDeg = 0, MarkerSizeM = .04 };
                    map.Links = [["QR0", "QR1"], ["QR1", "QR3"], ["QR3", "QR4"], ["QR4", "QR2"]];
                }
                Assert.True(Nav.ReplaceMap(map).Success);
            }
            Routes = new(Nav, env, Config, NullLogger<QrDemoRouteService>.Instance);
        }
        public MissionExecutionService Service() => new(Db, Routes, Config);
        public SmartFleetDbContext OpenDb(IInterceptor? interceptor=null) => new(new DbContextOptionsBuilder<SmartFleetDbContext>(options)
            .AddInterceptors(interceptor==null ? [] : [interceptor]).Options);
        public MissionLifecycleService Lifecycle() => new(Db, Config, Routes, new(Db,Routes,Config));
        public QrDemoRouteService.RouteProgressReport Report(int index, string? eventId=null, string kind="WAYPOINT_REACHED") => new()
            { Event=kind, EventId=eventId??Guid.NewGuid().ToString(), MissionId=1, ArucoId=index, WaypointIndex=index,
                MapRevision=Nav.GetMap().Revision, RobotStopped=true };
        public async Task ReachPickup()
        { Assert.True((await Service().ProgressAsync("R01",Report(0),default)).Accepted); Assert.True((await Service().ProgressAsync("R01",Report(1),default)).Accepted); }
        public void Restart() { Db.Dispose(); Db=new(options); ResetRoutes(); }
        public void Dispose()
        {
            if(schema!=null) SchemaCommand(create:false);
            Db.Dispose(); if(Directory.Exists(temp)) Directory.Delete(temp,true);
        }
        private void SchemaCommand(bool create)
        {
            // Identifier is a locally generated GUID and is quoted as an identifier, never a value.
            using var quoting=new Npgsql.NpgsqlCommandBuilder();
            Db.Database.OpenConnection();
            using var command=Db.Database.GetDbConnection().CreateCommand();
            command.CommandText=(create?"CREATE SCHEMA ":"DROP SCHEMA ")+quoting.QuoteIdentifier(schema!)+(create?"":" CASCADE");
            command.ExecuteNonQuery(); Db.Database.CloseConnection();
        }
    }
    private static VerificationRequest Request(string stage="PICKUP", string? id=null) => new(id??Guid.NewGuid().ToString(),stage,"QRCODE",
        stage=="PICKUP"?"STATION:P1":"STATION:D1","BOX-1",true,null);

    [Theory]
    [InlineData("reported checkpoint")]
    [InlineData("last confirmed checkpoint")]
    [InlineData("pose between station and delivery")]
    [InlineData("lost connection")]
    public async Task RecoveredLoadUsesNearestEligibleQrInTheNextMission(string evidence)
    {
        using var f = new Fixture(recoveryMap: true);
        var db = f.Db;
        db.Robots.Single().RobotType = "SIMULATION";
        db.Stations.Single(s => s.StationId == 2).StationType = "TRANSFER"; // Delivery would otherwise also qualify as a pickup.
        db.Stations.AddRange(
            new Station { StationId = 3, ZoneId = 1, StationCode = "T3", StationName = "Recovery Transfer",
                StationType = "TRANSFER", QrCodePayload = "STATION:T3", IsActive = true },
            new Station { StationId = 4, ZoneId = 1, StationCode = "T4", StationName = "Inactive Transfer",
                StationType = "TRANSFER", QrCodePayload = "STATION:T4", IsActive = false });
        await db.SaveChangesAsync();
        db.StationCheckpoints.AddRange(new() { StationId = 3, WarehouseId = 1, ArucoId = 3 },
            new() { StationId = 4, WarehouseId = 1, ArucoId = 4 });
        await db.SaveChangesAsync();
        await f.ReachPickup();
        Assert.True((await f.Service().VerifyAsync(1, 1, Request(), default)).Accepted);
        if (evidence == "last confirmed checkpoint")
        {
            var reached = f.Report(2);
            reached.ArucoId = 3;
            Assert.True((await f.Service().ProgressAsync("R01", reached, default)).Accepted);
        }
        var poses = new RobotPoseStore();
        var revision = f.Nav.GetMap().Revision;
        if (evidence is "pose between station and delivery" or "lost connection")
        {
            poses.BeginRun("test");
            Assert.True(poses.TryAccept(new("R01", "test", 1, revision, "SIMULATION_GROUND_TRUTH", "GRID_COL_ROW",
                14.8, 5, 0, DateTimeOffset.UtcNow), f.Nav.GetMap()));
        }

        var interventions = new TaskInterventionService(db, f.Routes, f.Config, poses: poses);
        if (evidence == "lost connection")
        {
            var now = DateTime.UtcNow;
            var robot = db.Robots.Single();
            robot.LastHeartbeatTime = robot.LastTelemetryTime = now.AddMinutes(-2);
            await db.SaveChangesAsync();
            Assert.Contains("R01", await new RobotHealthMonitor(db, f.Config, interventions).CheckAsync(now));
        }
        else
        {
            var failure = new RobotMissionEvent { Event = "MISSION_FAILED", TaskId = 1, AssignmentId = 1, MissionId = 1,
                CurrentArUcoId = evidence == "reported checkpoint" ? 3 : null };
            var lifecycle = new MissionLifecycleService(db, f.Config, f.Routes, interventions);
            Assert.Equal(MissionEventResult.Applied, await lifecycle.HandleAsync("R01", failure));
            Assert.Equal(MissionEventResult.Duplicate, await lifecycle.HandleAsync("R01", failure));
        }
        Assert.Equal("FAILED", db.TransportTasks.Single().TaskStatus);
        Assert.Equal(1, db.TransportTasks.Single().PickupStationId);
        Assert.Contains("Recovery Transfer (QR3)", db.Notifications.Single(n => n.NotificationCategory == "ROBOT_ALERT").Message);
        var originalExecution = db.MissionExecutions.Single().RoutePayloadJson;

        f.Restart(); // The saved location is available even without the in-memory pose.
        db = f.Db;
        interventions = new TaskInterventionService(db, f.Routes, f.Config);
        Assert.Equal(3, (await interventions.GetLoadRecoveryAsync(1, default))?.StationId);
        var confirmation = new InterventionRequest("Load moved to the recovery station", true, true, true, 1);
        await Assert.ThrowsAsync<InvalidOperationException>(() => interventions.Act(1, "recover-requeue",
            confirmation with { ConfirmedRecoveryStationId = 2 }, 1, default));
        db.ChangeTracker.Clear();
        await interventions.Act(1, "recover-requeue", confirmation with { ConfirmedRecoveryStationId = 3 }, 1, default);
        var task = db.TransportTasks.Single();
        Assert.Equal("QUEUED", task.TaskStatus);
        Assert.Equal(3, task.PickupStationId);
        Assert.Equal(2, task.DeliveryStationId);
        Assert.Equal("MANUAL", task.DispatchMode);
        Assert.Equal(originalExecution, db.MissionExecutions.Single().RoutePayloadJson);
        Assert.Equal("MAINTENANCE", db.Robots.Single().OperationalStatus);

        // Maintenance has removed the failed simulation robot from the route.
        f.Nav.RemoveStoppedSimulationOccupancy("R01");
        f.Routes.RemoveStoppedSimulationPosition("R01");
        var readyAt = DateTime.UtcNow;
        task.ScheduledTime = readyAt.AddSeconds(-1);
        db.Robots.Add(new Robot { RobotId = 2, WarehouseId = 1, RobotCode = "R02", RobotType = "PHYSICAL",
            Model = "Test", ControlSoftware = "Test", MqttClientIdentifier = "test-r02", OperationalStatus = "AVAILABLE",
            ConnectionStatus = "ONLINE", IsActive = true, BatteryPercent = 80, MaxPayloadWeightKg = 10,
            LastHeartbeatTime = readyAt, LastTelemetryTime = readyAt, CreatedAt = readyAt });
        await db.SaveChangesAsync();
        if (db.Database.IsNpgsql())
        {
            await db.Database.ExecuteSqlRawAsync("""
                SELECT setval(pg_get_serial_sequence('"TaskAssignments"', 'AssignmentID'), 1);
                SELECT setval(pg_get_serial_sequence('"Missions"', 'MissionID'), 1);
                """);
        }
        Assert.True(f.Routes.ReceiveProgress("R02", new() { Event = "READY", ArucoId = 0, MapRevision = revision,
            HeadingDeg = 0, LocalizationSource = "ARUCO_IMU", ReprojectionErrorPx = .1, StableFrames = 5 }).Accepted);
        f.Config["AutoDispatch:VerifiedPayloadLimitKg"] = "10";
        var dispatch = new TaskDispatchService(db, f.Config, NullLogger<TaskDispatchService>.Instance, f.Routes);
        var result = await dispatch.AssignManualAsync(1, 2, 1);
        Assert.True(result.Status == SmartFleetBE.Services.Results.TransportTaskResultStatus.Success, result.Error);
        var execution = db.MissionExecutions.Single(e => e.MissionId != 1);
        Assert.Equal("STATION:T3", execution.ExpectedPickupQr);
        Assert.Equal("STATION:D1", execution.ExpectedDeliveryQr);
        using var route = JsonDocument.Parse(execution.RoutePayloadJson);
        Assert.Equal(3, route.RootElement.GetProperty("pickupArUcoId").GetInt32());
        Assert.Equal(2, route.RootElement.GetProperty("deliveryArUcoId").GetInt32());
    }

    [Theory]
    [InlineData("QR6","WH1:QR6",6,true)]
    [InlineData("qr06","WH1:QR6",6,true)]
    [InlineData("WH1:QR6","WH1:QR6",6,true)]
    [InlineData("WH2:QR6","WH1:QR6",6,false)]
    [InlineData("QR7","WH1:QR6",6,false)]
    [InlineData("QR6","WH1:QR6",7,false)]
    [InlineData("QR6","STATION:P1",6,false)]
    [InlineData("P1","STATION:P1",6,false)]
    public void ShortQrIsScopedToTheFrozenStationAndCheckpoint(string scanned,string expected,int marker,bool accepted)
        => Assert.Equal(accepted,MissionExecutionService.MatchesStationQr(scanned,expected,marker));

    [Fact]
    public async Task NamespacedStationAcceptsShortQrWithoutChangingSnapshotOrBypassingPackage()
    {
        using var f=new Fixture();await f.ReachPickup();
        var execution=f.Db.MissionExecutions.Single();execution.ExpectedPickupQr="WH1:QR1";
        await f.Db.SaveChangesAsync();
        Assert.False((await f.Service().VerifyAsync(1,1,Request() with { ScannedQr="WH2:QR1" },default)).Accepted);
        Assert.False((await f.Service().VerifyAsync(1,1,Request() with { ScannedQr="QR1",ScannedPackageCode="WRONG" },default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(1,1,Request() with { ScannedQr="QR1" },default)).Accepted);
        Assert.Equal("WH1:QR1",execution.ExpectedPickupQr);
        var saved=f.Db.DeliveryVerifications.Single();
        Assert.Equal("WH1:QR1",saved.ExpectedQrPayload);Assert.Equal("QR1",saved.QrPayloadScanned);
        Assert.Equal("NAVIGATING_TO_DELIVERY",f.Db.Missions.Single().MissionStatus);
    }

    private sealed class ReadCounter : DbCommandInterceptor
    {
        public int Count { get; private set; }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
            CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            Count++;
            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }

    [Fact]
    public async Task AvailabilityBatchesReadsAndRetainsActiveAssignmentBlocker()
    {
        using var f = new Fixture();
        f.Config["AutoDispatch:VerifiedPayloadLimitKg"] = "10";
        var robot = f.Db.Robots.Single();
        robot.RobotType = "SIMULATION";
        robot.OperationalStatus = "AVAILABLE";
        robot.MaxPayloadWeightKg = 5;
        f.Db.TransportTasks.Add(new TransportTask
        {
            TaskId = 2, TaskTrackingCode = "T002", WarehouseId = 1, PickupStationId = 1, DeliveryStationId = 2,
            CreatedBy = 1, PriorityLevel = 2, PayloadWeightKg = 1, TaskStatus = "QUEUED",
            DispatchMode = "MANUAL", CreatedAt = DateTime.UtcNow
        });
        await f.Db.SaveChangesAsync();
        var reads = new ReadCounter();
        using var db = f.OpenDb(reads);
        var dispatch = new TaskDispatchService(db, f.Config, NullLogger<TaskDispatchService>.Instance, f.Routes);
        var result = await dispatch.GetAvailableRobotsAsync(2, includeIneligible: true);
        var candidate = Assert.Single(result.Value!);
        Assert.False(candidate.IsEligible);
        Assert.False(candidate.CanAssignWhenClear);
        Assert.Contains("Has ACTIVE assignment", candidate.IneligibilityReason);
        if (db.Database.IsRelational()) Assert.InRange(reads.Count, 1, 6);
    }

    [Fact]
    public async Task StationArrivalAndFirstStoppedReportRefreshTheWorkspaceWithoutDuplicateEvents()
    {
        using var f = new Fixture();
        var service = f.Service();
        var departure = await service.ProgressAsync("R01", f.Report(0), default);
        Assert.True(departure.NotifyWorkspace);
        Assert.True(departure.CheckpointAdvanced);
        var pickup = f.Report(1);
        pickup.RobotStopped = false;
        Assert.True((await service.ProgressAsync("R01", pickup, default)).NotifyWorkspace);
        Assert.Null(f.Db.MissionExecutions.Single().StationPresenceAt);
        var status = f.Report(1, kind: "VERIFICATION_STATUS");
        var stopped = await service.ProgressAsync("R01", status, default);
        Assert.True(stopped.NotifyWorkspace);
        Assert.False(stopped.CheckpointAdvanced);
        Assert.False((await service.ProgressAsync("R01", status, default)).NotifyWorkspace);
        Assert.False((await service.ProgressAsync("R01", pickup, default)).NotifyWorkspace);
    }

    [Theory]
    [InlineData("AT_PICKUP", false)]
    [InlineData("AT_DELIVERY", false)]
    [InlineData("NAVIGATING_TO_PICKUP", true)]
    [InlineData("NAVIGATING_TO_PICKUP", false)]
    public async Task CheckpointTimeoutIgnoresStationWaitAndHeldMovement(string status, bool paused)
    {
        using var f = new Fixture();
        var map = f.Nav.GetMap();
        map.Cells[5][11].IsIntersection = true;
        Assert.True(f.Nav.ReplaceMap(map).Success);
        f.Db.MissionExecutions.Single().MapRevision = f.Nav.GetMap().Revision;
        var mission = f.Db.Missions.Single();
        mission.MissionStatus = status;
        mission.LastProgressAt = DateTime.UtcNow.AddMinutes(-3);
        if (paused) f.Db.TaskInterventions.Add(new() { TaskId = 1, Paused = true });
        await f.Db.SaveChangesAsync();
        f.Nav.OnLidar(1, "R01", "CLEAR");
        var scan = f.Nav.OnScan(1, "R01", new() { CurrentArUcoId = 0, NextArUcoId = 1 });
        Assert.Equal("WAIT_FOR_INTERSECTION_GRANT", Assert.Single(scan.Directives).Reason);
        var monitor = new RobotHealthMonitor(f.Db, f.Config, new(f.Db, f.Routes, f.Config), navigation: f.Nav);
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
        Assert.Equal(status, mission.MissionStatus);
        Assert.Empty(f.Db.Notifications);
    }

    [Fact]
    public async Task CheckpointTimeoutStopsAnOnlineRobotAndKeepsTheAssignmentForRecovery()
    {
        using var f = new Fixture();
        f.Config["Navigation:CheckpointTimeoutSeconds"] = "10";
        Assert.True((await f.Service().ProgressAsync("R01", f.Report(0), default)).Accepted);
        var mission = f.Db.Missions.Single();
        mission.LastProgressAt = DateTime.UtcNow.AddMinutes(-1);
        await f.Db.SaveChangesAsync();
        f.Nav.OnLidar(1, "R01", "CLEAR");
        var scan = f.Nav.OnScan(1, "R01", new() { CurrentArUcoId = 0, NextArUcoId = 1 });
        Assert.Equal("GO", Assert.Single(scan.Directives).Mode);
        for (var i = 0; i < 11; i++)
        {
            await Task.Delay(1000);
            f.Nav.OnLidar(1, "R01", "CLEAR");
        }

        var robot = f.Db.Robots.Single();
        f.Db.TransportTasks.Single().TaskTrackingCode = "T39";
        robot.LastHeartbeatTime = robot.LastTelemetryTime = DateTime.UtcNow;
        await f.Db.SaveChangesAsync();
        var monitor = new RobotHealthMonitor(f.Db, f.Config, new(f.Db, f.Routes, f.Config), navigation: f.Nav);
        mission.MissionStatus = "AT_PICKUP";
        await f.Db.SaveChangesAsync();
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
        mission.MissionStatus = "AT_DELIVERY";
        await f.Db.SaveChangesAsync();
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
        mission.MissionStatus = "NAVIGATING_TO_PICKUP";
        var pause = new TaskIntervention { TaskId = 1, Paused = true };
        f.Db.TaskInterventions.Add(pause);
        await f.Db.SaveChangesAsync();
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
        f.Db.TaskInterventions.Remove(pause);
        await f.Db.SaveChangesAsync();
        f.Nav.OnLidar(1, "R01", "CLEAR");
        robot.RobotType = "SIMULATION";
        await f.Db.SaveChangesAsync();
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
        f.Config["Navigation:SimulationCheckpointTimeoutSeconds"] = "10";
        Assert.Equal("R01", Assert.Single(await monitor.CheckAsync(DateTime.UtcNow)));
        Assert.Equal("ONLINE", robot.ConnectionStatus);
        Assert.Equal("FAILED", mission.MissionStatus);
        Assert.Equal("ACTIVE", f.Db.TaskAssignments.Single().AssignmentStatus);
        Assert.Contains(f.Db.RobotCommandOutbox, c => c.Payload.Contains("PAUSE_TASK"));
        var alert = Assert.Single(f.Db.Notifications);
        Assert.Equal("ERROR", alert.Severity);
        Assert.Contains("R01 · T039", alert.Title);
        Assert.Contains("Last confirmed ArUco QR0", alert.Message);
        Assert.Contains("Next planned QR1", alert.Message);
        Assert.Empty(await monitor.CheckAsync(DateTime.UtcNow));
    }

    [Fact]
    public async Task HappyPathRequiresBothVerificationsAndRobotCompletion()
    {
        using var f=new Fixture(); await f.ReachPickup();
        Assert.Equal("AT_PICKUP",f.Db.Missions.Single().MissionStatus);
        Assert.False((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(1,1,Request(),default)).Accepted);
        Assert.Equal("CONTINUE",(await f.Service().ProgressAsync("R01",f.Report(1,kind:"VERIFICATION_STATUS"),default)).Action);
        Assert.True((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        var completion=new SmartFleetBE.DTOs.RobotMissionEvent { Event="MISSION_COMPLETED",TaskId=1,AssignmentId=1,MissionId=1 };
        Assert.Equal(MissionEventResult.Rejected,await f.Lifecycle().HandleAsync("R01",completion));
        Assert.True((await f.Service().VerifyAsync(1,1,Request("DELIVERY"),default)).Accepted);
        Assert.Equal("ACTIVE",f.Db.TaskAssignments.Single().AssignmentStatus);
        Assert.Equal("COMPLETE",(await f.Service().ProgressAsync("R01",f.Report(2,kind:"VERIFICATION_STATUS"),default)).Action);
        Assert.Equal(MissionEventResult.Applied,await f.Lifecycle().HandleAsync("R01",completion));
        Assert.Equal("COMPLETED",f.Db.TransportTasks.Single().TaskStatus);
        Assert.Equal("AVAILABLE",f.Db.Robots.Single().OperationalStatus);
        Assert.Equal(3,f.Db.MissionWaypoints.Count(w=>w.IsReached));
        Assert.Equal(2,f.Db.DeliveryVerifications.Count());
        Assert.Contains("Task completed", Assert.Single(f.Db.Notifications).Title);
        Assert.Equal(MissionEventResult.Duplicate, await f.Lifecycle().HandleAsync("R01", completion));
        Assert.Single(f.Db.Notifications);
    }

    [Fact]
    public async Task WrongQrOrPackageRecordsFailuresWithoutReleasingLoadAndAllowsReasonedManualVerification()
    {
        using var f=new Fixture(); await f.ReachPickup();
        for(var i=0;i<3;i++) Assert.False((await f.Service().VerifyAsync(1,1,Request() with { ScannedPackageCode="WRONG" },default)).Accepted);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,Request(),default));
        Assert.Equal("AT_PICKUP",f.Db.Missions.Single().MissionStatus); Assert.Equal("ACTIVE",f.Db.TaskAssignments.Single().AssignmentStatus);
        await Assert.ThrowsAsync<ArgumentException>(()=>f.Service().VerifyAsync(1,1,Request() with { Type="MANUAL" },default));
        Assert.True((await f.Service().VerifyAsync(1,1,Request() with { Type="MANUAL",ScannedQr=null,Note="Scanner damaged; goods checked physically." },default)).Accepted);
        Assert.Equal(4,f.Db.VerificationAttempts.Count()); Assert.Equal(1,f.Db.DeliveryVerifications.Count());
        Assert.Equal("MANUAL",f.Db.DeliveryVerifications.Single().VerificationType);
    }

    [Fact]
    public async Task LostVerificationResponseCanBeReplayedAfterRestartWithoutDuplicateTransfer()
    {
        using var f=new Fixture(); await f.ReachPickup(); var request=Request();
        Assert.True((await f.Service().VerifyAsync(1,1,request,default)).Accepted);
        f.Restart(); Assert.Null(f.Routes.GetMission(1));
        Assert.True((await f.Service().VerifyAsync(1,1,request,default)).Duplicate);
        Assert.Equal(1,f.Db.VerificationAttempts.Count()); Assert.Equal(1,f.Db.DeliveryVerifications.Count());
        Assert.Equal("CONTINUE",(await f.Service().ProgressAsync("R01",f.Report(1,kind:"VERIFICATION_STATUS"),default)).Action);
        Assert.NotNull(f.Routes.GetMission(1));
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,request with { Note="changed" },default));
    }

    [Fact]
    public async Task WrongRobotQrOrderRevisionOrReusedEventCannotAdvanceCursor()
    {
        using var f=new Fixture();
        Assert.False((await f.Service().ProgressAsync("OTHER",f.Report(0),default)).Accepted);
        Assert.False((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        var report=f.Report(0); report.MapRevision=-1;
        Assert.False((await f.Service().ProgressAsync("R01",report,default)).Accepted);
        report=f.Report(0); Assert.True((await f.Service().ProgressAsync("R01",report,default)).Accepted);
        Assert.True((await f.Service().ProgressAsync("R01",report,default)).Accepted);
        var reuse=f.Report(1,report.EventId); Assert.False((await f.Service().ProgressAsync("R01",reuse,default)).Accepted);
        Assert.Equal(1,f.Db.MissionExecutions.Single().NextWaypointIndex);
        Assert.Equal(1,f.Db.RobotQrScanEvents.Count());
    }

    [Fact]
    public async Task VerificationRejectsEarlyMissingPhysicalConfirmationStaleOfflineOrHeldRobot()
    {
        using var f=new Fixture();
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,Request(),default));
        await f.ReachPickup();
        await Assert.ThrowsAsync<ArgumentException>(()=>f.Service().VerifyAsync(1,1,Request() with { PhysicalTransferConfirmed=false },default));
        f.Db.MissionExecutions.Single().StationPresenceAt=DateTime.UtcNow.AddMinutes(-1); await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,Request(),default));
        await f.Service().ProgressAsync("R01",f.Report(1,kind:"VERIFICATION_STATUS"),default);
        f.Db.Robots.Single().ConnectionStatus="OFFLINE"; await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,Request(),default));
        f.Db.Robots.Single().ConnectionStatus="ONLINE";
        f.Db.TaskInterventions.Add(new TaskIntervention { TaskId=1,Paused=true,State="NORMAL",UpdatedAt=DateTime.UtcNow }); await f.Db.SaveChangesAsync();
        Assert.False((await f.Service().ProgressAsync("R01",f.Report(1,kind:"VERIFICATION_STATUS"),default)).Accepted);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service().VerifyAsync(1,1,Request(),default));
        Assert.Empty(f.Db.DeliveryVerifications);
    }

    [Fact]
    public async Task RestartWhileCarryingPreservesProgressVerificationAndOriginalStationPayload()
    {
        using var f=new Fixture(); await f.ReachPickup(); await f.Service().VerifyAsync(1,1,Request(),default);
        f.Db.Stations.Single(s=>s.StationId==2).QrCodePayload="EDITED"; await f.Db.SaveChangesAsync(); f.Restart();
        Assert.True((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(1,1,Request("DELIVERY"),default)).Accepted);
        var view=JsonSerializer.SerializeToElement(await f.Service().ViewAsync(1,default));
        Assert.True(view.GetProperty("PickupVerified").GetBoolean()); Assert.True(view.GetProperty("DeliveryVerified").GetBoolean());
        Assert.Equal(3,view.GetProperty("NextWaypointIndex").GetInt32());
    }

    [Fact]
    public async Task ActiveMissionAndItsViewKeepFrozenCodesAfterCatalogCutover()
    {
        using var f = new Fixture(); await f.ReachPickup();
        var frozenRoute = f.Db.MissionExecutions.Single().RoutePayloadJson;
        f.Db.Stations.Single(s => s.StationId == 1).QrCodePayload = "QR2";
        f.Db.Stations.Single(s => s.StationId == 2).QrCodePayload = "QR7";
        await f.Db.SaveChangesAsync();
        var view = JsonSerializer.SerializeToElement(await f.Service().ViewAsync(1, default));
        Assert.Equal("STATION:P1", view.GetProperty("PickupVerificationCode").GetString());
        Assert.Equal("STATION:D1", view.GetProperty("DeliveryVerificationCode").GetString());
        Assert.False((await f.Service().VerifyAsync(1, 1, Request() with { ScannedQr = "QR2" }, default)).Accepted);
        Assert.Equal("AT_PICKUP", f.Db.Missions.Single().MissionStatus);
        Assert.True((await f.Service().VerifyAsync(1, 1, Request(), default)).Accepted);
        Assert.True((await f.Service().ProgressAsync("R01", f.Report(2), default)).Accepted);
        Assert.False((await f.Service().VerifyAsync(1, 1, Request("DELIVERY") with { ScannedQr = "QR7" }, default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(1, 1, Request("DELIVERY"), default)).Accepted);
        Assert.Equal("ACTIVE", f.Db.TaskAssignments.Single().AssignmentStatus);
        Assert.Equal(frozenRoute, f.Db.MissionExecutions.Single().RoutePayloadJson);
        Assert.All(f.Db.DeliveryVerifications, v => Assert.StartsWith("STATION:", v.ExpectedQrPayload));
    }

    [Fact]
    public async Task NewlyAssignedMissionUsesCanonicalCodesAndRejectsLegacyCodes()
    {
        using var f = new Fixture();
        f.Db.Stations.Single(s => s.StationId == 1).QrCodePayload = "QR2";
        f.Db.Stations.Single(s => s.StationId == 2).QrCodePayload = "QR7";
        f.Db.TaskAssignments.Single().AssignmentStatus = "COMPLETED";
        f.Db.Missions.Single().MissionStatus = "COMPLETED";
        f.Db.TransportTasks.Add(new() { TaskId = 2, TaskTrackingCode = "T2", WarehouseId = 1, PickupStationId = 1,
            DeliveryStationId = 2, CreatedBy = 1, PackageCode = "BOX-1", PriorityLevel = 2, PayloadWeightKg = 1,
            TaskStatus = "EXECUTING", DispatchMode = "MANUAL", CreatedAt = DateTime.UtcNow });
        f.Db.TaskAssignments.Add(new() { AssignmentId = 2, TaskId = 2, RobotId = 1, AssignmentType = "MANUAL", AssignmentStatus = "ACTIVE", AssignedAt = DateTime.UtcNow });
        f.Db.Missions.Add(new() { MissionId = 2, AssignmentId = 2, MissionCode = "M2", MissionStatus = "NAVIGATING_TO_PICKUP", CreatedAt = DateTime.UtcNow });
        await f.Db.SaveChangesAsync();
        await MissionExecutionService.PrepareAsync(f.Db, f.Routes, f.Db.TaskAssignments.Single(a => a.AssignmentId == 2), default);
        await f.Db.SaveChangesAsync();
        Assert.Equal("STATION:P1", f.Db.MissionExecutions.Single(e => e.MissionId == 1).ExpectedPickupQr);
        for (var index = 0; index <= 1; index++) {
            var report = f.Report(index); report.MissionId = 2;
            Assert.True((await f.Service().ProgressAsync("R01", report, default)).Accepted);
        }
        Assert.False((await f.Service().VerifyAsync(2, 1, Request(), default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(2, 1, Request() with { ScannedQr = "QR2" }, default)).Accepted);
        var delivery = f.Report(2); delivery.MissionId = 2;
        Assert.True((await f.Service().ProgressAsync("R01", delivery, default)).Accepted);
        Assert.False((await f.Service().VerifyAsync(2, 1, Request("DELIVERY"), default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(2, 1, Request("DELIVERY") with { ScannedQr = "QR7" }, default)).Accepted);
        var view = JsonSerializer.SerializeToElement(await f.Service().ViewAsync(2, default));
        Assert.Equal("QR2", view.GetProperty("PickupVerificationCode").GetString());
        Assert.Equal("QR7", view.GetProperty("DeliveryVerificationCode").GetString());
    }

    [Fact]
    public async Task CancelledMissionListReturnsClientClosedRequestAndCanBeRetried()
    {
        using var fixture = new Fixture();
        var controller = new MissionsController(fixture.Service(), null!, fixture.Db,
            NullLogger<MissionsController>.Instance)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(
                        [new Claim(ClaimTypes.NameIdentifier, "1")]))
                }
            }
        };
        var cancelled = await controller.List(new CancellationToken(canceled: true));
        Assert.Equal(StatusCodes.Status499ClientClosedRequest, Assert.IsType<StatusCodeResult>(cancelled).StatusCode);

        var result = Assert.IsType<OkObjectResult>(await controller.List(CancellationToken.None));
        Assert.Single(Assert.IsAssignableFrom<IReadOnlyList<object>>(result.Value));
    }

    [Fact]
    public void OnlyWarehouseOperatorCanSubmitVerification()
    {
        var roles=typeof(MissionsController).GetMethod(nameof(MissionsController.Verify))!
            .GetCustomAttributes(typeof(AuthorizeAttribute),true).Cast<AuthorizeAttribute>().Single().Roles;
        Assert.Equal(AppRoles.WarehouseOperator,roles);
    }

    [Fact]
    public async Task ConcurrentVerificationRequestsRecordOnlyOnePhysicalTransfer()
    {
        using var f=new Fixture(); await f.ReachPickup();
        using var db1=f.OpenDb(); using var db2=f.OpenDb();
        async Task<bool> Send(SmartFleetDbContext db)
        {
            try { return (await new MissionExecutionService(db,f.Routes,f.Config).VerifyAsync(1,1,Request(),default)).Accepted; }
            catch(InvalidOperationException) { return false; }
        }
        var results=await Task.WhenAll(Send(db1),Send(db2));
        Assert.Single(results,x=>x);
        using var check=f.OpenDb(); Assert.Equal(1,await check.DeliveryVerifications.CountAsync());
        Assert.Equal(1,await check.VerificationAttempts.CountAsync());
    }

    [Fact]
    public async Task DatabaseFailureNeverAcknowledgesOrAdvancesMission()
    {
        using var f=new Fixture();
        var report=f.Report(0);
        using(var broken=f.OpenDb(new FailSave()))
            await Assert.ThrowsAsync<IOException>(()=>new MissionExecutionService(broken,f.Routes,f.Config).ProgressAsync("R01",report,default));
        using(var check=f.OpenDb())
        {
            Assert.Equal(0,await check.RobotQrScanEvents.CountAsync());
            Assert.Equal(0,(await check.MissionExecutions.SingleAsync()).NextWaypointIndex);
            Assert.Equal(0,await check.MissionWaypoints.CountAsync(w=>w.IsReached));
        }
        Assert.True((await f.Service().ProgressAsync("R01",report,default)).Accepted);
    }

    private sealed class FailSave : SaveChangesInterceptor
    {
        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(DbContextEventData eventData,
            InterceptionResult<int> result,CancellationToken cancellationToken=default) => throw new IOException("Injected storage outage");
    }

    private sealed class Env : IWebHostEnvironment
    {
        public string ApplicationName { get;set; }="Tests"; public string EnvironmentName { get;set; }="Testing";
        public string ContentRootPath { get;set; }=""; public IFileProvider ContentRootFileProvider { get;set; }=new NullFileProvider();
        public string WebRootPath { get;set; }=""; public IFileProvider WebRootFileProvider { get;set; }=new NullFileProvider();
    }
}
