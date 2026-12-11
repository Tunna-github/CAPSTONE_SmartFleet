using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Security.Claims;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using SmartFleetBE.Constants;
using SmartFleetBE.Controllers;
using SmartFleetBE.Hubs;
using SmartFleetBE.Model;
using SmartFleetBE.Services;

namespace SmartFleetBE.Tests;

public sealed class OperatorRealtimeTests
{
    // Test-only authentication and loopback Kestrel. No operational DB, broker,
    // robot topics or motor commands are used by this fixture.
    private sealed class TestAuth(IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger, UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            if (!int.TryParse(Request.Headers["X-Test-User"], out var id)) return Task.FromResult(AuthenticateResult.NoResult());
            var identity = new ClaimsIdentity(new[] { new Claim(ClaimTypes.NameIdentifier, id.ToString()),
                new Claim(ClaimTypes.Role, AppRoles.WarehouseOperator) }, Scheme.Name);
            return Task.FromResult(AuthenticateResult.Success(new(new ClaimsPrincipal(identity), Scheme.Name)));
        }
    }

    [Fact]
    public async Task TwoOperatorsReceiveTheSamePoseAndCommittedMissionButOnlyStationOwnerCanVerify()
    {
        using var f = new MissionVerificationTests.Fixture(); await f.ReachPickup();
        f.Db.Users.Add(new User { UserId=2, Username="delivery-op", Email="delivery@test.invalid", FullName="Delivery Operator",
            PasswordHash="test-only", IsActive=true, CreatedAt=DateTime.UtcNow });
        f.Db.UserRoles.Add(new UserRole { UserId=2, RoleId=1, AssignedAt=DateTime.UtcNow });
        f.Db.OperatorStationAssignments.Single(a=>a.StationId==2).UserId=2;
        await f.Db.SaveChangesAsync();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0"); builder.Logging.ClearProviders();
        builder.Services.AddAuthentication("test").AddScheme<AuthenticationSchemeOptions,TestAuth>("test", _=>{});
        builder.Services.AddAuthorization(); builder.Services.AddSignalR();
        builder.Services.AddControllers().AddApplicationPart(typeof(MissionsController).Assembly);
        builder.Services.AddScoped(_=>f.OpenDb());
        builder.Services.AddScoped(sp=>new MissionExecutionService(sp.GetRequiredService<SmartFleetDbContext>(),f.Routes,f.Config));
        builder.Services.AddScoped<OperatorStationService>();
        builder.Services.AddSingleton<FleetConnectionRegistry>(); builder.Services.AddSingleton<FleetRealtimePublisher>();
        await using var app = builder.Build();
        app.UseWebSockets(); app.UseAuthentication(); app.UseAuthorization();
        app.MapControllers(); app.MapHub<FleetHub>("/hubs/robots");
        await app.StartAsync();
        try {
            var address=app.Urls.Single();
            using var pickup=new HttpClient { BaseAddress=new(address) };
            using var delivery=new HttpClient { BaseAddress=new(address) };
            pickup.DefaultRequestHeaders.Add("X-Test-User","1"); delivery.DefaultRequestHeaders.Add("X-Test-User","2");
            using var a=await Connect(address,1); using var b=await Connect(address,2);
            var realtime=app.Services.GetRequiredService<FleetRealtimePublisher>();
            await realtime.SimulationLayoutChangedAsync();
            var layoutA=await Event(a,"SimulationLayoutChanged"); var layoutB=await Event(b,"SimulationLayoutChanged");
            Assert.Equal(layoutA.GetProperty("arguments").GetRawText(),layoutB.GetProperty("arguments").GetRawText());
            Assert.Equal(HttpStatusCode.Forbidden,(await pickup.PostAsJsonAsync("/api/v1/simulation/demo-layout",new { })).StatusCode);
            await realtime.PoseUpdatedAsync(new("R01","test-run",7,5,"ARUCO_IMU_ODOMETRY","GRID_COL_ROW",3,4,0,DateTimeOffset.UtcNow));
            var poseA=await Event(a,"RobotPoseUpdated"); var poseB=await Event(b,"RobotPoseUpdated");
            Assert.Equal(poseA.GetProperty("arguments").GetRawText(),poseB.GetProperty("arguments").GetRawText());
            Assert.Equal(7,poseA.GetProperty("arguments")[0].GetProperty("sequence").GetInt64());
            await realtime.PoseUpdatedAsync(new("R01","test-run",8,5,"ARUCO_IMU_ODOMETRY","GRID_COL_ROW",3.5,4,0,DateTimeOffset.UtcNow));
            var movedA=await Event(a,"RobotPoseUpdated"); var movedB=await Event(b,"RobotPoseUpdated");
            Assert.Equal(movedA.GetProperty("arguments").GetRawText(),movedB.GetProperty("arguments").GetRawText());
            Assert.Equal(3.5,movedA.GetProperty("arguments")[0].GetProperty("x").GetDouble());

            var request=new VerificationRequest(Guid.NewGuid().ToString(),"PICKUP","QRCODE","STATION:P1","BOX-1",true,null);
            var denied=await delivery.PostAsJsonAsync("/api/v1/missions/1/verifications",request);
            Assert.Equal(HttpStatusCode.Forbidden,denied.StatusCode);
            Assert.Empty(f.Db.VerificationAttempts);
            Assert.Equal(HttpStatusCode.Forbidden,(await delivery.PostAsJsonAsync("/api/v1/operator-stations/provision",new { warehouseId=1 })).StatusCode);
            var accepted=await pickup.PostAsJsonAsync("/api/v1/missions/1/verifications",request);
            Assert.Equal(HttpStatusCode.OK,accepted.StatusCode);
            var missionA=await Event(a,"MissionUpdated"); var missionB=await Event(b,"MissionUpdated");
            Assert.Equal("NAVIGATING_TO_DELIVERY",missionA.GetProperty("arguments")[0].GetProperty("missionStatus").GetString());
            Assert.Equal(missionA.GetProperty("arguments").GetRawText(),missionB.GetProperty("arguments").GetRawText());
            var snapA=await pickup.GetFromJsonAsync<JsonElement>("/api/v1/missions/1");
            var snapB=await delivery.GetFromJsonAsync<JsonElement>("/api/v1/missions/1");
            Assert.True(snapA.GetProperty("pickupVerified").GetBoolean()); Assert.True(snapB.GetProperty("pickupVerified").GetBoolean());
            Assert.True(snapA.GetProperty("canVerifyPickup").GetBoolean()); Assert.False(snapB.GetProperty("canVerifyPickup").GetBoolean());
            Assert.False(snapA.GetProperty("canVerifyDelivery").GetBoolean()); Assert.True(snapB.GetProperty("canVerifyDelivery").GetBoolean());
            Assert.Equal(HttpStatusCode.OK,(await pickup.PostAsJsonAsync("/api/v1/missions/1/verifications",request)).StatusCode);
            using var check=f.OpenDb(); Assert.Single(check.DeliveryVerifications); Assert.Single(check.VerificationAttempts);
            // Reconnect gets an authoritative snapshot rather than relying on missed broadcasts.
            using var reconnected=await Connect(address,2);
            var afterReconnect=await delivery.GetFromJsonAsync<JsonElement>("/api/v1/missions/1");
            Assert.Equal(snapB.GetProperty("missionStatus").GetString(),afterReconnect.GetProperty("missionStatus").GetString());
        } finally { await app.StopAsync(); }
    }

    private static async Task<ClientWebSocket> Connect(string address,int user)
    {
        var ws=new ClientWebSocket(); ws.Options.SetRequestHeader("X-Test-User",user.ToString());
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await ws.ConnectAsync(new(address.Replace("http://","ws://")+"/hubs/robots"),deadline.Token);
        await ws.SendAsync(Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e"),WebSocketMessageType.Text,true,deadline.Token);
        var buffer=new byte[4096]; var read=await ws.ReceiveAsync(buffer,deadline.Token);
        Assert.Contains("{}",Encoding.UTF8.GetString(buffer,0,read.Count)); return ws;
    }

    private static async Task<JsonElement> Event(ClientWebSocket socket,string target)
    {
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var buffer=new byte[8192]; var pending="";
        while(true) {
            var read=await socket.ReceiveAsync(buffer,deadline.Token);
            if(read.MessageType==WebSocketMessageType.Close) throw new IOException("Realtime connection closed unexpectedly.");
            pending+=Encoding.UTF8.GetString(buffer,0,read.Count);
            while(pending.IndexOf('\u001e') is int end && end>=0) {
                var json=pending[..end]; pending=pending[(end+1)..];
                using var doc=JsonDocument.Parse(json);
                if(doc.RootElement.TryGetProperty("target",out var name) && name.GetString()==target) return doc.RootElement.Clone();
            }
        }
    }
}
