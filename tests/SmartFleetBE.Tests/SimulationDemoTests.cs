using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging.Abstractions;
using SmartFleetBE.Model;
using SmartFleetBE.Navigation;
using SmartFleetBE.Services;

namespace SmartFleetBE.Tests;

public sealed class SimulationDemoTests
{
    private sealed class Env : IWebHostEnvironment
    {
        public string ApplicationName { get; set; } = "test";
        public string EnvironmentName { get; set; } = "Simulation";
        public string ContentRootPath { get; set; } = "";
        public string WebRootPath { get; set; } = "";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
        public IFileProvider WebRootFileProvider { get; set; } = new NullFileProvider();
    }
    private sealed class MapStore(WarehouseMapDocument map) : INavigationMapStore
    {
        public int? SelectedWarehouseId => 1;
        public WarehouseMapDocument LoadOrCreate(WarehouseMapDocument legacy) => map;
        public void Save(WarehouseMapDocument next, int expectedRevision) { map = next; }
    }
    private sealed class Fixture : IDisposable
    {
        public MissionVerificationTests.Fixture Original = new();
        public SmartFleetDbContext Db => Original.Db;
        public SimulationDemoService Service;
        public SimulationScene Scene;
        public NavigationCoordinator Nav;
        public QrDemoRouteService Routes;
        public RobotPoseStore Poses = new();
        private readonly ServiceProvider provider;
        private readonly string root = Path.Combine(Path.GetTempPath(), "sf-demo-tests-" + Guid.NewGuid());
        public Fixture(bool idle = true)
        {
            var host = Guid.NewGuid();
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?> {
                ["Simulation:Enabled"]="true", ["SharedDatabase:Enabled"]="true", ["Deployment:MapKey"]="map1",
                ["MapSwitch:HostId"]=host.ToString(), ["DemoRoute:Enabled"]="true" }).Build();
            var env = new Env { ContentRootPath=root };
            var map = Original.Nav.GetMap();
            Nav = new(env, config, NullLogger<NavigationCoordinator>.Instance, new MapStore(map));
            Routes = new(Nav, env, config, NullLogger<QrDemoRouteService>.Instance);
            Scene = new() { SceneId="test-scene", WorldSha256=new string('a',64), WarehouseId=1,
                Anchors=map.Cells.SelectMany((row,r)=>row.Select((c,col)=>(c,r,col))).Where(p=>p.c.ArucoId.HasValue)
                    .Select(p=>new SimulationScene.Anchor(p.c.ArucoId!.Value,p.r,p.col,p.c.MarkerYawDeg!.Value,p.c.MarkerSizeM!.Value)).ToList(),
                Corridors=[[0,1],[1,2]] };
            Db.Robots.Single().RobotType="SIMULATION";
            Db.Robots.Add(new Robot { RobotId=2, RobotCode="R02", RobotType="SIMULATION", WarehouseId=1, Model="Test", ControlSoftware="Test", MqttClientIdentifier="test-r02",
                IsActive=true, OperationalStatus="AVAILABLE", ConnectionStatus="OFFLINE", CreatedAt=DateTime.UtcNow });
            if (idle) {
                Db.TaskAssignments.Single().AssignmentStatus="COMPLETED";
                Db.Missions.Single().MissionStatus="COMPLETED";
            }
            Db.SceneChangeControls.Add(new() { Id=1 });
            Db.SceneChangeWorkers.Add(new() { HostId=host, LastSeenAt=DateTime.UtcNow });
            Db.SaveChanges();
            var services = new ServiceCollection().AddLogging(); services.AddSignalR();
            services.AddScoped(_=>Original.OpenDb()); services.AddSingleton<FleetRealtimePublisher>();
            provider=services.BuildServiceProvider();
            Service=new(Db,config,Scene,Nav,Routes,Poses,provider.GetRequiredService<FleetRealtimePublisher>());
        }
        public DemoLayoutWrite Write(int count=1) => new(Guid.NewGuid(),"map1",Nav.GetMap().Revision,0,
            [new("R01",count>=1,0,0),new("R02",count>=2,2,90)],"Physical/hybrid demo",true);
        public void Dispose() { provider.Dispose(); Original.Dispose(); if(Directory.Exists(root)) Directory.Delete(root,true); }
    }

    [Theory]
    [InlineData(0)] [InlineData(1)] [InlineData(2)]
    public async Task ZeroOneOrTwoSimulationsUseTheSharedDurableDispatchGate(int count)
    {
        using var f = new Fixture(); var write=f.Write(count);
        await f.Service.Request(write,1,default);
        Assert.Equal(write.RequestId,f.Db.SceneChangeControls.Single().ActiveRequestId);
        Assert.Equal("SIMULATION_SETUP",f.Db.SceneChangeRequests.Single().Kind);
        await f.Service.Request(write,1,default); // same payload is idempotent
        Assert.Single(f.Db.SceneChangeRequests); Assert.Equal(1,f.Db.SimulationDemoLayouts.Single().Revision);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service.Request(write with { RequestId=Guid.NewGuid() },1,default));
    }

    [Fact]
    public async Task ActiveMissionAndPhysicalIdentityCannotBeRepositioned()
    {
        using var busy = new Fixture(idle:false);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>busy.Service.Request(busy.Write(),1,default));
        Assert.Empty(busy.Db.SceneChangeRequests);
        using var idle = new Fixture();
        idle.Db.Robots.Single(r=>r.RobotCode=="R01").RobotType="PHYSICAL"; await idle.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(()=>idle.Service.Request(idle.Write(),1,default));
        Assert.Empty(idle.Db.SceneChangeRequests);
        Assert.Throws<ArgumentException>(()=>SimulationDemoService.Validate(idle.Write() with {
            Robots=[new("R03",true,0,0),new("R02",false,2,0)] },idle.Scene));
    }

    [Fact]
    public void DuplicateIntersectionAndUnknownQrCannotBeUsed()
    {
        using var f=new Fixture();
        Assert.Throws<ArgumentException>(()=>SimulationDemoService.Validate(f.Write(2) with {
            Robots=[new("R01",true,0,0),new("R02",true,0,90)] },f.Scene));
        f.Scene.Intersections=[0];
        Assert.Throws<ArgumentException>(()=>SimulationDemoService.Validate(f.Write(),f.Scene));
        Assert.Throws<ArgumentException>(()=>SimulationDemoService.Validate(f.Write() with {
            Robots=[new("R01",true,999,0),new("R02",false,null,0)] },f.Scene));
    }

    [Fact]
    public async Task StoppedSimulationCleanupPreservesPhysicalPoseAndCannotCompleteWithoutCamera()
    {
        using var f=new Fixture(); var write=f.Write(); await f.Service.Request(write,1,default);
        var map=f.Nav.GetMap();
        f.Nav.RecordCameraCheckpoint("R03",2); f.Nav.RecordCameraCheckpoint("R01",0);
        Assert.True(f.Poses.TryAcceptPhysical(new("R03","physical",1,map.Revision,"ARUCO_IMU_ODOMETRY","GRID_COL_ROW",10,5,0,DateTimeOffset.UtcNow),map));
        f.Db.SceneChangeRequests.Single().State="STOPPING_WORLD"; await f.Db.SaveChangesAsync();
        await f.Service.ConfirmStopped(write.RequestId,default);
        Assert.False(f.Db.Robots.Single(r=>r.RobotCode=="R02").IsActive);
        Assert.True(f.Db.Robots.Single(r=>r.RobotCode=="R01").IsActive);
        Assert.Single(f.Poses.Snapshot(map.Revision));
        Assert.Equal(new[] {2},f.Nav.GetCheckpointOccupants()["R03"].ToArray());
        Assert.False(f.Nav.GetCheckpointOccupants().ContainsKey("R01"));
        var job=f.Db.SceneChangeRequests.Single(); job.State="VERIFYING"; job.BackupSha256=new string('a',64); await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service.Complete(write.RequestId,default));
        Assert.Equal(write.RequestId,f.Db.SceneChangeControls.Single().ActiveRequestId);
        Assert.Throws<InvalidOperationException>(()=>f.Nav.RemoveStoppedSimulationOccupancy("R03"));
        Assert.Throws<InvalidOperationException>(()=>f.Routes.RemoveStoppedSimulationPosition("R03"));
    }

    [Fact]
    public async Task APhysicalCheckpointReservationBlocksVirtualPlacementAndRemainsHeld()
    {
        using var f=new Fixture(); f.Nav.RecordCameraCheckpoint("R03",0);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Service.Request(f.Write(),1,default));
        Assert.Empty(f.Db.SceneChangeRequests);
        Assert.Null(f.Db.SceneChangeControls.Single().ActiveRequestId);
        Assert.Contains(0,f.Nav.GetCheckpointOccupants()["R03"]);
    }

    [Fact]
    public void RestartingObserverPreservesTheActualPhysicalPose()
    {
        var map=new WarehouseMapDocument {Revision=5,Rows=18,Columns=28}; var poses=new RobotPoseStore();
        poses.BeginRun("old"); Assert.True(poses.TryAccept(new("R01","old",1,5,"SIMULATION_GROUND_TRUTH","GRID_COL_ROW",4,5,0,DateTimeOffset.UtcNow),map));
        Assert.True(poses.TryAcceptPhysical(new("R03","physical",1,5,"ARUCO_IMU_ODOMETRY","GRID_COL_ROW",2,3,0,DateTimeOffset.UtcNow),map));
        poses.BeginRun("new"); Assert.Equal("R03",Assert.Single(poses.Snapshot(5)).RobotCode);
    }
}
