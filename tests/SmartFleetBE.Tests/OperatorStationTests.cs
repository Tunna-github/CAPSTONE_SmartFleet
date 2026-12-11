using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Constants;
using SmartFleetBE.Controllers;
using SmartFleetBE.Model;
using SmartFleetBE.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Configuration;

namespace SmartFleetBE.Tests;

public sealed class OperatorStationTests
{
    private static VerificationRequest Request(string stage = "PICKUP") => new(Guid.NewGuid().ToString(), stage,
        "QRCODE", stage == "PICKUP" ? "STATION:P1" : "STATION:D1", "BOX-1", true, null);

    private static async Task AddOperator(MissionVerificationTests.Fixture f, int id)
    {
        f.Db.Users.Add(new User { UserId=id, Username=$"op{id}", Email=$"op{id}@test.invalid", FullName=$"Operator {id}",
            PasswordHash="test-only", IsActive=true, CreatedAt=DateTime.UtcNow });
        f.Db.UserRoles.Add(new UserRole { UserId=id, RoleId=1, AssignedAt=DateTime.UtcNow });
        await f.Db.SaveChangesAsync();
    }

    [Fact]
    public async Task UnassignedOperatorCannotUseQrOrManualConfirmationOrConsumeAnAttempt()
    {
        using var f=new MissionVerificationTests.Fixture(); await f.ReachPickup();
        await AddOperator(f, 2);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => f.Service().VerifyAsync(1,2,Request(),default));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => f.Service().VerifyAsync(1,2,
            Request() with { Type="MANUAL", Note="I know the QR and have checked the goods." },default));
        Assert.Empty(f.Db.VerificationAttempts); Assert.Empty(f.Db.DeliveryVerifications);
        Assert.Equal("AT_PICKUP", f.Db.Missions.Single().MissionStatus);
    }

    [Fact]
    public async Task PickupAndDeliveryRequireTheirOwnOperatorEvenOnTheSameMission()
    {
        using var f=new MissionVerificationTests.Fixture(); await f.ReachPickup(); await AddOperator(f,2);
        f.Db.OperatorStationAssignments.Single(a=>a.StationId==2).UserId=2; await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<UnauthorizedAccessException>(()=>f.Service().VerifyAsync(1,2,Request(),default));
        Assert.True((await f.Service().VerifyAsync(1,1,Request(),default)).Accepted);
        Assert.True((await f.Service().ProgressAsync("R01",f.Report(2),default)).Accepted);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(()=>f.Service().VerifyAsync(1,1,Request("DELIVERY"),default));
        Assert.True((await f.Service().VerifyAsync(1,2,Request("DELIVERY"),default)).Accepted);
        Assert.Equal(new int?[]{1,2}, f.Db.DeliveryVerifications.OrderBy(v=>v.VerificationId).Select(v=>v.VerifiedBy).ToArray());
    }

    [Fact]
    public async Task SameQrInAnotherWarehouseDoesNotAuthorizeTheTransfer()
    {
        using var f=new MissionVerificationTests.Fixture(); await f.ReachPickup(); await AddOperator(f,2);
        AddSecondWarehouse(f);
        f.Db.OperatorStationAssignments.Add(new() { StationId=3, UserId=2, CanPickup=true, CanDelivery=true, AssignedBy=1, UpdatedAt=DateTime.UtcNow });
        await f.Db.SaveChangesAsync();
        Assert.Equal(1,f.Db.StationCheckpoints.Single(c=>c.StationId==3).ArucoId);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(()=>f.Service().VerifyAsync(1,2,Request(),default));
        Assert.Empty(f.Db.VerificationAttempts);
    }

    [Theory]
    [InlineData("assignment")]
    [InlineData("user")]
    [InlineData("role")]
    [InlineData("station")]
    [InlineData("zone")]
    [InlineData("warehouse")]
    public async Task RevocationIsCheckedAtPostTimeAndOnAnIdempotentReplay(string kind)
    {
        using var f=new MissionVerificationTests.Fixture(); await f.ReachPickup(); var request=Request();
        Assert.True((await f.Service().VerifyAsync(1,1,request,default)).Accepted);
        switch(kind) {
            case "assignment": f.Db.OperatorStationAssignments.Single(a=>a.StationId==1).IsActive=false; break;
            case "user": f.Db.Users.Single().IsActive=false; break;
            case "role": f.Db.UserRoles.RemoveRange(f.Db.UserRoles); break;
            case "station": f.Db.Stations.Single(s=>s.StationId==1).IsActive=false; break;
            case "zone": f.Db.Zones.Single().IsActive=false; break;
            case "warehouse": f.Db.Warehouses.Single().IsActive=false; break;
        }
        await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<UnauthorizedAccessException>(()=>f.Service().VerifyAsync(1,1,request,default));
        Assert.Single(f.Db.DeliveryVerifications);
    }

    [Fact]
    public async Task FrozenWaypointStationWinsOverChangedTaskStationAndPermissionViewsArePerUser()
    {
        using var f=new MissionVerificationTests.Fixture(); await f.ReachPickup(); await AddOperator(f,2);
        f.Db.OperatorStationAssignments.Single(a=>a.StationId==2).UserId=2;
        f.Db.TransportTasks.Single().PickupStationId=2; await f.Db.SaveChangesAsync();
        var owner=JsonSerializer.SerializeToElement(await f.Service().ViewAsync(1,default,1));
        var other=JsonSerializer.SerializeToElement(await f.Service().ViewAsync(1,default,2));
        Assert.Equal(1,owner.GetProperty("PickupStationId").GetInt32());
        Assert.True(owner.GetProperty("CanVerifyPickup").GetBoolean());
        Assert.False(other.GetProperty("CanVerifyPickup").GetBoolean());
        await Assert.ThrowsAsync<UnauthorizedAccessException>(()=>f.Service().VerifyAsync(1,2,Request(),default));
        Assert.True((await f.Service().VerifyAsync(1,1,Request(),default)).Accepted);
    }

    [Fact]
    public async Task ReassignmentHasRevisionGuardAndRejectsNonOperatorAccounts()
    {
        using var f=new MissionVerificationTests.Fixture(); await AddOperator(f,2);
        var service=new OperatorStationService(f.Db);
        var request=new StationOperatorRequest(2,true,false,true,1,"Changing station responsibility for next shift.");
        await service.AssignAsync(1,request,1,default);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>service.AssignAsync(1,request,1,default));
        Assert.False(await OperatorStationService.CanVerifyAsync(f.Db,1,1,1,"PICKUP",default));
        Assert.True(await OperatorStationService.CanVerifyAsync(f.Db,2,1,1,"PICKUP",default));
        f.Db.UserRoles.RemoveRange(f.Db.UserRoles.Where(r=>r.UserId==2)); await f.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<ArgumentException>(()=>service.AssignAsync(1,request with { ExpectedRevision=2 },1,default));
    }

    [Fact]
    public async Task ProvisionBothWarehousesIsRepeatableAndNeverResetsExistingAccountsOrHistory()
    {
        using var f=new MissionVerificationTests.Fixture(); AddSecondWarehouse(f);
        f.Db.OperatorStationAssignments.RemoveRange(f.Db.OperatorStationAssignments); await f.Db.SaveChangesAsync();
        var oldHash=f.Db.Users.Single(u=>u.UserId==1).PasswordHash;
        var service=new OperatorStationService(f.Db);
        var first=JsonSerializer.SerializeToElement(await service.ProvisionAsync(1,1,default));
        var second=JsonSerializer.SerializeToElement(await service.ProvisionAsync(2,1,default));
        Assert.Equal(2,first.GetProperty("created").GetArrayLength());
        Assert.Single(second.GetProperty("created").EnumerateArray());
        Assert.Equal(3,f.Db.OperatorStationAssignments.Count());
        Assert.Equal(3,f.Db.OperatorStationAssignments.Select(a=>a.UserId).Distinct().Count());
        foreach(var row in first.GetProperty("created").EnumerateArray().Concat(second.GetProperty("created").EnumerateArray())) {
            var user=f.Db.Users.Single(u=>u.Username==row.GetProperty("Username").GetString());
            Assert.Equal("12345678", row.GetProperty("Password").GetString());
            Assert.Matches(@"^operatorQR[0-9]+map[12]$", user.Username);
            Assert.True(BCrypt.Net.BCrypt.Verify(row.GetProperty("Password").GetString()!,user.PasswordHash));
        }
        var repeated=JsonSerializer.SerializeToElement(await service.ProvisionAsync(1,1,default));
        Assert.Empty(repeated.GetProperty("created").EnumerateArray());
        Assert.Equal(oldHash,f.Db.Users.Single(u=>u.UserId==1).PasswordHash);
        Assert.Single(f.Db.TransportTasks); Assert.Single(f.Db.Missions);
        Assert.DoesNotContain(f.Db.SystemAuditLogs, a=>a.Description.Contains("12345678"));
    }

    [Fact]
    public async Task FriendlyMapNumberDoesNotDependOnWarehouseId()
    {
        using var f=new MissionVerificationTests.Fixture(); AddSecondWarehouse(f);
        await f.Db.SaveChangesAsync();
        var config = new Microsoft.Extensions.Configuration.ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string,string?> { ["OperatorStations:MapNumbers:2"]="1" }).Build();
        var result=JsonSerializer.SerializeToElement(await new OperatorStationService(f.Db,config).ProvisionAsync(2,1,default));
        Assert.Equal("operatorQR1map1",result.GetProperty("created")[0].GetProperty("Username").GetString());
    }

    [Fact]
    public async Task RenamedAccountRejectsItsOldUsernameTokenAndKeepsStationAssignment()
    {
        using var f=new MissionVerificationTests.Fixture();
        var principal=new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[] {
            new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.NameIdentifier,"1"),
            new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.Name,"operator"),
            new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.Role,AppRoles.WarehouseOperator)
        },"test"));
        Assert.True(await CurrentAccountValidator.IsCurrentAsync(principal,f.Db));
        f.Db.Users.Single().Username="operatorQR1map1"; await f.Db.SaveChangesAsync();
        Assert.False(await CurrentAccountValidator.IsCurrentAsync(principal,f.Db));
        Assert.True(await OperatorStationService.CanVerifyAsync(f.Db,1,1,1,"PICKUP",default));
    }

    [Fact]
    public void AccountProvisioningAndReassignmentRequireAdministrator()
    {
        foreach(var name in new[]{nameof(OperatorStationsController.Provision),nameof(OperatorStationsController.Assign),nameof(OperatorStationsController.List)})
            Assert.Contains(typeof(OperatorStationsController).GetMethod(name)!.GetCustomAttributes(typeof(AuthorizeAttribute),true)
                .Cast<AuthorizeAttribute>(), a=>a.Roles==AppRoles.Admin);
    }

    private static void AddSecondWarehouse(MissionVerificationTests.Fixture f)
    {
        var now=DateTime.UtcNow;
        f.Db.Warehouses.Add(new Warehouse { WarehouseId=2, WarehouseCode="W2", WarehouseName="Second map", IsActive=true, CreatedAt=now });
        f.Db.Zones.Add(new Zone { ZoneId=2, WarehouseId=2, ZoneCode="Z2", ZoneName="Second zone", ZoneType="STORAGE", IsActive=true, CreatedAt=now });
        f.Db.Stations.Add(new Station { StationId=3, ZoneId=2, StationCode="W2-P1", StationName="Other QR1", StationType="TRANSFER", IsActive=true, CreatedAt=now, QrCodePayload="WH2:QR1" });
        f.Db.StationCheckpoints.Add(new() { StationId=3, WarehouseId=2, ArucoId=1 });
    }
}
