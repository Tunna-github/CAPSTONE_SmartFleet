using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using SmartFleetBE.Controllers;
using SmartFleetBE.DTOs;
using SmartFleetBE.Model;
using SmartFleetBE.Services;

namespace SmartFleetBE.Tests;

public sealed class EnergyPlanningTests
{
    private static QrDemoRouteService.MissionView Route()=>new() {MapRevision=5,PickupWaypointIndex=1,Waypoints=[
        new() {ArucoId=0,Row=0,Col=0},new() {ArucoId=1,Row=0,Col=2,TravelDirection="E",Stage="PICKUP"},
        new() {ArucoId=2,Row=2,Col=2,TravelDirection="S",Stage="DELIVERY"}]};
    private static Robot Robot(string type="SIMULATION")=>new() {RobotId=1,RobotCode="R01",WarehouseId=1,RobotType=type,BatteryPercent=80};
    private static RobotEnergyState State(decimal battery=80,string source="SIMULATED")=>new() {RobotId=1,BatteryPercent=battery,
        BatteryObservedAt=DateTime.UtcNow,Source=source,SimulationModelRevision=0,SimulationRealtimeFactor=.5};

    [Fact]
    public void EstimateIncludesApproachDeliveryWaitsReserveAndRealRenderingSpeed()
    {
        var robot=Robot();var p=EnergyPlanningService.DefaultProfile(robot,5);
        var e=EnergyPlanningService.Calculate(robot,State(),p,Route(),DateTime.UtcNow);
        Assert.Equal("SUFFICIENT",e.Decision);Assert.Equal(2,e.DistanceMetersMax);Assert.Equal(1,e.PickupToDeliveryDistanceMetersMax);
        Assert.Equal(20,e.ReservePercent);Assert.True(e.RequiredBatteryPercent>20);
        Assert.True(e.TotalSecondsMax>=e.TravelSecondsMax+60);
        Assert.Equal(e.TotalSecondsMax*2,e.EstimatedWallSecondsMax);Assert.True(e.ArrivalBatteryPercent>=20);
    }
    [Theory]
    [InlineData(20.0,"INSUFFICIENT")]
    [InlineData(80.0,"SUFFICIENT")]
    public void LongerRouteCannotBeApprovedByTheOldTwentyPercentThreshold(double battery,string decision)
    {
        var r=Robot();var e=EnergyPlanningService.Calculate(r,State((decimal)battery),EnergyPlanningService.DefaultProfile(r,5),Route(),DateTime.UtcNow);
        Assert.Equal(decision,e.Decision);
    }
    [Fact]
    public void PhysicalDistanceRangeDoesNotBorrowSimulationDrainOrClaimCalibration()
    {
        var robot=Robot("PHYSICAL"); var state=State(source:"MEASURED");
        var e=EnergyPlanningService.Calculate(robot,state,EnergyPlanningService.DefaultProfile(robot,5),Route(),DateTime.UtcNow);
        Assert.Equal("UNKNOWN",e.Decision);Assert.Null(e.ExpectedConsumptionPercent);Assert.True(e.BatteryTelemetryFresh);
        Assert.Equal(1.2,e.DistanceMetersMin);Assert.Equal(2,e.DistanceMetersMax);Assert.False(e.Calibrated);
    }
    [Fact]
    public void ChangingARegistryIdentityToPhysicalInvalidatesItsSimulatedEnergyCalibration()
    {
        using var f=new Fixture(simulated:true);var robot=f.F.Db.Robots.Single();robot.RobotType="PHYSICAL";
        var profile=f.Service.Profile(robot,f.F.Db.RobotEnergyStates.Single(),f.F.Routes.CurrentMapRevision);
        Assert.False(profile.Calibrated);Assert.Null(profile.PercentPerMeter);Assert.Equal("PHYSICAL",profile.RobotType);
    }
    [Fact]
    public void StaleBatteryWrongSourceAndUnacknowledgedSimModelCannotPass()
    {
        var robot=Robot();var p=EnergyPlanningService.DefaultProfile(robot,5);
        var stale=State();stale.BatteryObservedAt=DateTime.UtcNow.AddMinutes(-5);
        var future=State();future.BatteryObservedAt=DateTime.UtcNow.AddMinutes(5);
        foreach(var state in new[] {stale,State(source:"MEASURED"),future}) {
            var e=EnergyPlanningService.Calculate(robot,state,p,Route(),DateTime.UtcNow);
            Assert.Equal("UNKNOWN",e.Decision);Assert.False(e.BatteryTelemetryFresh);Assert.Null(e.ArrivalBatteryPercent);
        }
        var unacked=State();unacked.ProfileRevision=2;
        Assert.Equal("UNKNOWN",EnergyPlanningService.Calculate(robot,unacked,p,Route(),DateTime.UtcNow).Decision);
    }

    [Fact]
    public async Task FinishedMissionShowsOnlyBatterySamplesRecordedDuringTheMission()
    {
        using var fixture = new Fixture(simulated: true);
        var db = fixture.F.Db;
        var service = fixture.Service;
        var state = db.RobotEnergyStates.Single();
        var now = DateTime.UtcNow;
        state.BatteryObservedAt = now.AddSeconds(-20);
        var mission = db.Missions.Single();
        mission.StartExecutionTime = now.AddSeconds(-18);
        mission.EndExecutionTime = now.AddSeconds(-2);
        await db.SaveChangesAsync();
        var robot = db.Robots.Single();
        var original = EnergyPlanningService.Calculate(robot, state, service.Profile(robot, state,
            fixture.F.Routes.CurrentMapRevision), Route(), now);
        await service.Freeze(mission.MissionId, robot, original, default);
        await db.SaveChangesAsync();
        Assert.Null((await service.Forecast(mission.MissionId, default))!.Actual);
        db.RobotTelemetryLogs.AddRange(
            new RobotTelemetryLog { RobotId = robot.RobotId, RecordedAt = now.AddSeconds(-4), BatteryPercentage = 77 },
            new RobotTelemetryLog { RobotId = robot.RobotId, RecordedAt = now, BatteryPercentage = 60 });
        await db.SaveChangesAsync();
        var forecast = (await service.Forecast(mission.MissionId, default))!;
        Assert.Equal(3, forecast.Actual!.ObservedDropPercent);
        Assert.Equal(77, forecast.Actual.EndPercent);
        Assert.NotNull(forecast.OriginalEstimate.ExpectedConsumptionPercent);
    }

    private sealed class Fixture : IDisposable
    {
        public MissionVerificationTests.Fixture F=new();
        public EnergyPlanningService Service=>new(F.Db,F.Config,F.Routes);
        public Fixture(decimal battery=80,bool simulated=false)
        {
            F.Config["EnergyPlanning:Enabled"]="true";F.Config["Dispatch:AllowMixedRobotTypes"]="true";
            F.Config["AutoDispatch:VerifiedPayloadLimitKg"]="10";
            var robot=F.Db.Robots.Single();robot.RobotType=simulated?"SIMULATION":"PHYSICAL";robot.MaxPayloadWeightKg=10;robot.BatteryPercent=battery;robot.OperationalStatus="AVAILABLE";
            F.Db.TransportTasks.Single().TaskStatus="QUEUED";F.Db.TaskAssignments.Single().AssignmentStatus="COMPLETED";F.Db.Missions.Single().MissionStatus="COMPLETED";
            var state=State(battery,simulated?"SIMULATED":"MEASURED");
            state.ProfileJson=JsonSerializer.Serialize(EnergyPlanningService.DefaultProfile(robot,F.Routes.CurrentMapRevision) with {
                Calibrated=true,PercentPerMeter=.35,Note="Isolated test calibration" },EnergyPlanningService.Json);
            F.Db.RobotEnergyStates.Add(state);F.Db.SaveChanges();
        }
        public EnergyPlanningController Controller()=>new(F.Db,F.Config,F.Routes) {ControllerContext=new() {HttpContext=new DefaultHttpContext {
            User=new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier,"1")],"test")) }}};
        public void Dispose()=>F.Dispose();
    }

    [Fact]
    public async Task InsufficientManualAssignmentStaysQueuedWithNoNewMissionOrCommandAndOneAlert()
    {
        using var f=new Fixture(20);var service=new TaskDispatchService(f.F.Db,f.F.Config,NullLogger<TaskDispatchService>.Instance,f.F.Routes);
        var before=f.F.Db.Missions.Count();
        for(var i=0;i<2;i++) {var result=await service.AssignManualAsync(1,1,1);Assert.Contains("Insufficient battery",result.Error);}
        Assert.Equal("QUEUED",f.F.Db.TransportTasks.Single().TaskStatus);Assert.Equal(before,f.F.Db.Missions.Count());
        Assert.Empty(f.F.Db.RobotCommandOutbox);Assert.Single(f.F.Db.RobotIncidents.Where(i=>i.IncidentType=="TASK_ENERGY_INSUFFICIENT"));
        Assert.Single(f.F.Db.Notifications);Assert.Contains(f.F.Db.NotificationRecipients,r=>r.UserId==1);
    }
    [Fact]
    public async Task EnoughEnergyFreezesTheActualDispatchedRoute()
    {
        using var f=new Fixture();var service=new TaskDispatchService(f.F.Db,f.F.Config,NullLogger<TaskDispatchService>.Instance,f.F.Routes);
        var result=await service.AssignManualAsync(1,1,1);
        Assert.True(result.Value!=null,result.Error);
        Assert.Equal(1,f.F.Db.MissionEnergyEstimates.Count());Assert.Single(f.F.Db.RobotCommandOutbox);
        var plan=f.F.Db.MissionEnergyEstimates.Single();var stored=JsonSerializer.Deserialize<TaskEnergyEstimate>(plan.EstimateJson,EnergyPlanningService.Json)!;
        Assert.Equal("SUFFICIENT",stored.Decision);Assert.Equal(new[]{0,1,2},stored.Route);
    }
    [Fact]
    public async Task PendingSimulatedRechargeBlocksManualDispatchWithoutDroppingItsRequest()
    {
        using var f=new Fixture();var pending=Guid.NewGuid();f.F.Db.RobotEnergyStates.Single().RechargeRequestId=pending;await f.F.Db.SaveChangesAsync();
        var service=new TaskDispatchService(f.F.Db,f.F.Config,NullLogger<TaskDispatchService>.Instance,f.F.Routes);
        var response=await service.AssignManualAsync(1,1,1);
        Assert.Contains("recharge",response.Error);Assert.Empty(f.F.Db.RobotCommandOutbox);Assert.Equal("QUEUED",f.F.Db.TransportTasks.Single().TaskStatus);
        Assert.Equal(pending,f.F.Db.RobotEnergyStates.Single().RechargeRequestId);
    }
    [Fact]
    public async Task ActiveMissionCannotBeRechargedAndPauseOrOperatorWaitRemovesFinishTime()
    {
        using var f=new Fixture();
        var service=new TaskDispatchService(f.F.Db,f.F.Config,NullLogger<TaskDispatchService>.Instance,f.F.Routes);
        var assignment=await service.AssignManualAsync(1,1,1);Assert.True(assignment.Value!=null,assignment.Error);
        var id=assignment.Value!.MissionId;
        var mission=f.F.Db.Missions.Single(m=>m.MissionId==id);mission.MissionStatus="AT_PICKUP";await f.F.Db.SaveChangesAsync();
        var waiting=await f.Service.Forecast(id,default);Assert.True(waiting!.WaitingForOperator);Assert.Null(waiting.EstimatedFinishUtc);
        mission.MissionStatus="NAVIGATING_TO_DELIVERY";
        f.F.Db.TaskInterventions.Add(new() {TaskId=1,Paused=true,State="NORMAL"});await f.F.Db.SaveChangesAsync();
        var held=await f.Service.Forecast(id,default);Assert.True(held!.Held);Assert.Null(held.EstimatedFinishUtc);
        f.F.Db.Robots.Single().RobotType="SIMULATION";await f.F.Db.SaveChangesAsync();
        Assert.IsType<ConflictObjectResult>(await f.Controller().Recharge(1,new(Guid.NewGuid(),100,true,"Do not recharge active cargo"),default));
        Assert.Empty(f.F.Db.SimulationRechargeRequests);
    }
    [Fact]
    public async Task InsufficientAutoAssignmentLeavesQueuedAndCreatesNoOutboxCommand()
    {
        using var f=new Fixture(20);f.F.Config["AutoDispatch:WeightedSelection:Enabled"]="true";
        f.F.Db.TransportTasks.Single().DispatchMode="AUTO";await f.F.Db.SaveChangesAsync();
        var services=new Microsoft.Extensions.DependencyInjection.ServiceCollection();
        Microsoft.Extensions.DependencyInjection.ServiceCollectionServiceExtensions.AddScoped(services,_=>f.F.OpenDb());
        Microsoft.Extensions.DependencyInjection.ServiceCollectionServiceExtensions.AddSingleton(services,f.F.Routes);
        using var provider=Microsoft.Extensions.DependencyInjection.ServiceCollectionContainerBuilderExtensions.BuildServiceProvider(services);
        var publisher=new FleetRealtimePublisher(null!,provider.GetService<Microsoft.Extensions.DependencyInjection.IServiceScopeFactory>()!);
        var auto=new AutoDispatchService(provider.GetService<Microsoft.Extensions.DependencyInjection.IServiceScopeFactory>()!,f.F.Config,publisher,NullLogger<AutoDispatchService>.Instance);
        Assert.False(await auto.TryAssignAsync(1));
        using var db=f.F.OpenDb();Assert.Empty(db.RobotCommandOutbox);Assert.Equal("QUEUED",db.TransportTasks.Single().TaskStatus);
        Assert.Single(db.RobotIncidents.Where(i=>i.IncidentType=="TASK_ENERGY_INSUFFICIENT"));
    }
    private sealed class ChangeBeforeMission(Action change) : SaveChangesInterceptor
    {
        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(DbContextEventData eventData,
            InterceptionResult<int> result, CancellationToken cancellationToken = default)
        {
            change();
            return ValueTask.FromResult(result);
        }
    }

    [Theory]
    [InlineData("FULL_WEIGHTED", false, true, "")]
    [InlineData("DISTANCE_BATTERY_FALLBACK", false, false, "")]
    [InlineData("LEGACY_BATTERY_FIRST", false, true, "DISABLED")]
    [InlineData("FULL_WEIGHTED", true, false, "UNCALIBRATED")]
    [InlineData("FULL_WEIGHTED", false, true, "OFFLINE")]
    [InlineData("FULL_WEIGHTED", false, true, "PAYLOAD")]
    [InlineData("FULL_WEIGHTED", false, true, "MAINTENANCE")]
    [InlineData("FULL_WEIGHTED", false, true, "NO_ROUTE")]
    [InlineData("FULL_WEIGHTED", false, true, "NO_LOCALIZATION")]
    [InlineData("FULL_WEIGHTED", false, true, "STALE")]
    [InlineData("FULL_WEIGHTED", false, true, "INCIDENT")]
    [InlineData("FULL_WEIGHTED", false, true, "RACE")]
    [InlineData("FULL_WEIGHTED", false, true, "ROUTE_CHANGE")]
    public async Task AutoRankingUsesFeasibleRobotsAndKeepsTransactionalMission(string mode, bool strict, bool calibrated, string fault)
    {
        using var f = new Fixture(90);
        f.F.Config["AutoDispatch:WeightedSelection:Enabled"] = (fault != "DISABLED").ToString();
        f.F.Config["EnergyPlanning:RequirePhysicalCalibration"] = strict.ToString();
        var far = f.F.Db.Robots.Single();
        f.F.Db.TransportTasks.Single().DispatchMode = "AUTO";
        var now = DateTime.UtcNow;
        var map = f.F.Nav.GetMap();
        map.Cells = Enumerable.Range(0, 18).Select(_ => Enumerable.Range(0, 28).Select(_ => new SmartFleetBE.Navigation.WarehouseMapCell { Type = "floor" }).ToList()).ToList();
        foreach (var (id, row, col) in new[] { (0, 5, 2), (1, 5, 6), (2, 5, 8), (3, 6, 6), (4, 7, 6) })
            map.Cells[row][col] = new() { Type = "qr", Label = $"QR{id}", ArucoId = id, MarkerYawDeg = 0, MarkerSizeM = .04 };
        map.Links = [["QR0", "QR1"], ["QR1", "QR2"], ["QR3", "QR1"], ["QR4", "QR3"]];
        Assert.True(f.F.Nav.ReplaceMap(map).Success);
        var revision = f.F.Routes.CurrentMapRevision;
        bool Ready(string code, int marker) => f.F.Routes.ReceiveProgress(code, new()
        {
            Event = "READY", ArucoId = marker, MapRevision = revision, HeadingDeg = 0, RobotStopped = true,
            LocalizationSource = "ARUCO_IMU", ReprojectionErrorPx = .1, StableFrames = 5
        }).Accepted;
        Assert.True(Ready(far.RobotCode, 0));
        var near = new Robot
        {
            RobotId = 2, WarehouseId = 1, RobotCode = "NEAR", RobotType = "PHYSICAL", Model = "Test",
            ControlSoftware = "Test", MqttClientIdentifier = "test-near", IsActive = true,
            OperationalStatus = fault == "MAINTENANCE" ? "MAINTENANCE" : "AVAILABLE",
            ConnectionStatus = fault == "OFFLINE" ? "OFFLINE" : "ONLINE",
            BatteryPercent = 85, MaxPayloadWeightKg = fault == "PAYLOAD" ? .5m : 10m,
            LastHeartbeatTime = now, LastTelemetryTime = now, CreatedAt = now
        };
        f.F.Db.Robots.Add(near);
        if (fault == "INCIDENT") f.F.Db.RobotIncidents.Add(new() { RobotId = 2, IncidentType = "OTHER",
            Severity = "ERROR", Description = "Unresolved test incident", CreatedAt = now });
        if (fault is "RACE" or "ROUTE_CHANGE") far.ConnectionStatus = "OFFLINE";
        if (fault == "NO_ROUTE")
        {
            Assert.True(Ready(near.RobotCode, 4));
            f.F.Nav.RecordCameraCheckpoint("FIXTURE-OBSTRUCTION", 3);
            Assert.False(f.F.Routes.CanDispatchTask(1, near.RobotCode, out var reason, 1));
            Assert.Contains("No free QR route", reason);
        }
        else if (fault != "NO_LOCALIZATION") Assert.True(Ready(near.RobotCode, 3));
        var farState = f.F.Db.RobotEnergyStates.Single();
        var nearState = State(85, "MEASURED");
        nearState.RobotId = 2;
        if (fault == "STALE") nearState.BatteryObservedAt = now.AddMinutes(-5);
        string Profile(Robot robot, bool enabled) => JsonSerializer.Serialize(
            EnergyPlanningService.DefaultProfile(robot, revision) with { Calibrated = enabled, PercentPerMeter = enabled ? .35 : null },
            EnergyPlanningService.Json);
        farState.ProfileJson = Profile(far, calibrated || strict);
        nearState.ProfileJson = Profile(near, calibrated);
        f.F.Db.RobotEnergyStates.Add(nearState);
        if (fault == "RACE" && f.F.Db.Database.IsNpgsql())
            f.F.Db.TransportTasks.Add(new() { TaskId = 2, TaskTrackingCode = "T2", WarehouseId = 1,
                PickupStationId = 1, DeliveryStationId = 2, CreatedBy = 1, PackageCode = "BOX-2", PriorityLevel = 2,
                PayloadWeightKg = 1, TaskStatus = "QUEUED", DispatchMode = "AUTO", CreatedAt = now });
        // Ensure generated IDs follow the fixture's explicit PostgreSQL seed keys.
        if (f.F.Db.Database.IsNpgsql())
            foreach (var sql in new[] { """SELECT setval(pg_get_serial_sequence('"TaskAssignments"', 'AssignmentID'), 1)""",
                """SELECT setval(pg_get_serial_sequence('"Missions"', 'MissionID'), 1)""" })
                await f.F.Db.Database.ExecuteSqlRawAsync(sql);
        await f.F.Db.SaveChangesAsync();

        if (fault == "RACE" && !f.F.Db.Database.IsNpgsql()) return; // InMemory has no database transaction isolation.
        var interceptor = fault == "ROUTE_CHANGE" ? new ChangeBeforeMission(() => Assert.True(Ready(near.RobotCode, 4))) : null;
        using var provider = new ServiceCollection().AddScoped(_ => f.F.OpenDb(interceptor)).AddSingleton(f.F.Routes).BuildServiceProvider();
        var scopes = provider.GetRequiredService<IServiceScopeFactory>();
        var auto = new AutoDispatchService(scopes, f.F.Config, new FleetRealtimePublisher(null!, scopes), NullLogger<AutoDispatchService>.Instance);
        if (fault == "RACE")
            Assert.Single(await Task.WhenAll(auto.TryAssignAsync(1), auto.TryAssignAsync(2)), ok => ok);
        else
            Assert.Equal(fault != "ROUTE_CHANGE", await auto.TryAssignAsync(1));
        using var db = f.F.OpenDb();
        if (fault == "ROUTE_CHANGE")
        {
            Assert.Empty(db.RobotCommandOutbox);
            // EF InMemory ignores rollback. Only PostgreSQL can verify atomic dispatch here.
            if (db.Database.IsNpgsql())
            {
                Assert.Empty(db.TaskAssignments.Where(a => a.AssignmentStatus == "ACTIVE"));
                Assert.Equal("QUEUED", db.TransportTasks.Single().TaskStatus);
            }
            return;
        }
        var selected = db.TaskAssignments.Single(a => a.AssignmentStatus == "ACTIVE");
        Assert.Equal(fault.Length == 0 || fault == "RACE" ? 2 : 1, selected.RobotId);
        if (fault == "DISABLED")
        {
            Assert.Null(selected.DispatchScore);
            Assert.Contains("highest eligible battery", selected.AssignmentReason);
        }
        else
        {
            Assert.Contains(mode, selected.AssignmentReason);
            Assert.NotNull(selected.DispatchScore);
            Assert.NotNull(selected.CandidateDistanceMeters);
            var scores = db.SystemAuditLogs.Where(l => l.ActionName == AutoDispatchService.DispatchEvidence.AuditAction)
                .Select(l => l.Description).ToList()
                .Select(json => JsonSerializer.Deserialize<AutoDispatchService.DispatchEvidence>(json, EnergyPlanningService.Json)!);
            var winner = Assert.Single(scores, candidate => candidate.Selected);
            Assert.Equal(db.Robots.Single(robot => robot.RobotId == selected.RobotId).RobotCode, winner.RobotCode);
            Assert.Equal((double)selected.DispatchScore.Value, winner.Score!.Value, precision: 8);
        }
        Assert.Single(db.RobotCommandOutbox);
        Assert.Single(db.MissionEnergyEstimates);
        Assert.Single(db.TransportTasks.Where(t => t.TaskStatus == "ASSIGNED"));
    }

    [Fact]
    public async Task PhysicalRechargeEndpointCannotWriteBatteryOrCreateARequest()
    {
        using var f=new Fixture();var robot=f.F.Db.Robots.Single();robot.RobotType="PHYSICAL";await f.F.Db.SaveChangesAsync();
        var result=await f.Controller().Recharge(1,new(Guid.NewGuid(),100,true,"Measured physical battery only"),default);
        Assert.IsType<ConflictObjectResult>(result);Assert.Equal(80,robot.BatteryPercent);Assert.Empty(f.F.Db.SimulationRechargeRequests);
    }
    [Fact]
    public async Task SimulatedRechargeNeedsActualAcknowledgementAndReplayNeverRefillsAgain()
    {
        using var f=new Fixture(simulated:true);var request=new EnergyPlanningController.RechargeWrite(Guid.NewGuid(),100,true,"Manual simulated charge");
        Assert.IsType<AcceptedResult>(await f.Controller().Recharge(1,request,default));
        Assert.Equal(80,f.F.Db.Robots.Single().BatteryPercent);Assert.Equal(request.RequestId,f.F.Db.RobotEnergyStates.Single().RechargeRequestId);
        await f.Service.RecordTelemetry(f.F.Db.Robots.Single(),new() {BatteryPercent=100,SimulationBatteryModelRevision=0,SimulationRechargeId=request.RequestId},DateTime.UtcNow,default);
        await f.F.Db.SaveChangesAsync();Assert.Null(f.F.Db.RobotEnergyStates.Single().RechargeRequestId);
        Assert.NotNull(f.F.Db.SimulationRechargeRequests.Single().AcknowledgedAt);
        f.F.Db.RobotEnergyStates.Single().BatteryPercent=95;await f.F.Db.SaveChangesAsync();
        Assert.IsType<AcceptedResult>(await f.Controller().Recharge(1,request,default));Assert.Equal(95,f.F.Db.RobotEnergyStates.Single().BatteryPercent);
        Assert.Null(f.F.Db.RobotEnergyStates.Single().RechargeRequestId);Assert.Single(f.F.Db.SimulationRechargeRequests);
    }
    [Fact]
    public async Task OtherTelemetryCannotRefreshTheBatterySampleAndPhysicalMeasurementsAreKept()
    {
        using var f=new Fixture();var state=f.F.Db.RobotEnergyStates.Single();var old=DateTime.UtcNow.AddMinutes(-10);state.BatteryObservedAt=old;
        await f.Service.RecordTelemetry(f.F.Db.Robots.Single(),new() {LinearVelocity=.1m},DateTime.UtcNow,default);
        Assert.Equal(old,state.BatteryObservedAt);
        var robot=f.F.Db.Robots.Single();robot.RobotType="PHYSICAL";
        await f.Service.RecordTelemetry(robot,new() {BatteryPercent=72.13m},DateTime.UtcNow,default);
        Assert.Equal(72.13m,state.BatteryPercent);Assert.Equal("MEASURED",state.Source);
    }
    [Fact]
    public async Task AdditiveSqlMigrationCanBeAppliedTwiceInAnIsolatedPostgresSchema()
    {
        using var f=new MissionVerificationTests.Fixture();
        if(!f.Db.Database.IsRelational())return;
        var cs=new Npgsql.NpgsqlConnectionStringBuilder(f.Db.Database.GetConnectionString());
        Assert.StartsWith("fe07_test_",cs.SearchPath);
        await f.Db.Database.ExecuteSqlRawAsync("DROP TABLE \"SimulationRechargeRequests\"; DROP TABLE \"MissionEnergyEstimates\"; DROP TABLE \"RobotEnergyStates\";");
        var root=new DirectoryInfo(AppContext.BaseDirectory);
        while(root!=null && !Directory.Exists(Path.Combine(root.FullName,"Database")))root=root.Parent;
        Assert.NotNull(root);var ddl=await File.ReadAllTextAsync(Path.Combine(root!.FullName,"Database","20261129_energy_planning.sql"));
        await f.Db.Database.ExecuteSqlRawAsync(ddl);await f.Db.Database.ExecuteSqlRawAsync(ddl);
        f.Db.RobotEnergyStates.Add(State());await f.Db.SaveChangesAsync();
        Assert.Single(await f.Db.RobotEnergyStates.ToListAsync());
    }
    [Fact]
    public async Task ManualChargingModeDoesNotQueueAutonomousChargingAfterVerifiedDelivery()
    {
        using var f=new MissionVerificationTests.Fixture();f.Config["EnergyPlanning:Enabled"]="true";f.Config["Charging:Enabled"]="true";
        await f.ReachPickup();
        VerificationRequest Verify(string stage,string qr)=>new(Guid.NewGuid().ToString(),stage,"QRCODE",qr,"BOX-1",true,null);
        Assert.True((await f.Service().VerifyAsync(1,1,Verify("PICKUP","STATION:P1"),default)).Accepted);
        await f.Service().ProgressAsync("R01",f.Report(1,kind:"VERIFICATION_STATUS"),default);
        Assert.True((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        Assert.True((await f.Service().VerifyAsync(1,1,Verify("DELIVERY","STATION:D1"),default)).Accepted);
        await f.Service().ProgressAsync("R01",f.Report(2,kind:"VERIFICATION_STATUS"),default);
        Assert.Equal(MissionEventResult.Applied,await f.Lifecycle().HandleAsync("R01",new() {Event="MISSION_COMPLETED",TaskId=1,AssignmentId=1,MissionId=1}));
        Assert.Equal("AVAILABLE",f.Db.Robots.Single().OperationalStatus);Assert.Empty(f.Db.ChargingJobs);
    }
}
