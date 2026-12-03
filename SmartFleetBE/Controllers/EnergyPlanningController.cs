using System.Data;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Constants;
using SmartFleetBE.Model;
using SmartFleetBE.Services;

namespace SmartFleetBE.Controllers;

[ApiController,Route("api/v1/energy-planning")]
[Authorize(Roles=AppRoles.AdminOrWarehouseOperator+","+AppRoles.MaintenanceTechnician)]
public sealed class EnergyPlanningController(SmartFleetDbContext db,IConfiguration config,QrDemoRouteService routes) : ControllerBase
{
    private EnergyPlanningService Service=>new(db,config,routes);
    private int Actor=>int.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)!);
    [HttpGet("missions/{id:long}")]
    public async Task<IActionResult> Forecast(long id,CancellationToken ct)
    {
        if(!Service.Enabled)return Ok(new {enabled=false});
        var forecast=await Service.Forecast(id,ct);
        return forecast==null ? Ok(new {enabled=true,available=false}) : Ok(new {enabled=true,available=true,forecast});
    }
    [HttpGet("robots")]
    public async Task<IActionResult> List(CancellationToken ct)
    {
        if(!Service.Enabled)return Ok(new {enabled=false});
        var robots=await db.Robots.AsNoTracking().OrderBy(r=>r.RobotCode).ToListAsync(ct);
        var states=await db.RobotEnergyStates.AsNoTracking().ToDictionaryAsync(s=>s.RobotId,ct);
        return Ok(new {enabled=true,manualChargingOnly=EnergyPlanningService.ManualCharging(config),requirePhysicalCalibration=config.GetValue<bool>("EnergyPlanning:RequirePhysicalCalibration"),robots=robots.Select(r=>{
            states.TryGetValue(r.RobotId,out var s);
            return new {r.RobotId,r.RobotCode,r.RobotType,r.ConnectionStatus,r.OperationalStatus,r.IsActive,
                profile=Service.Profile(r,s,routes.CurrentMapRevision),profileRevision=s?.ProfileRevision??0,
                batteryPercent=s?.BatteryPercent,batteryObservedAt=s?.BatteryObservedAt,batterySource=s?.Source??"UNKNOWN",
                batteryFresh=EnergyPlanningService.BatteryFresh(r,s,DateTime.UtcNow,Math.Clamp(config.GetValue("Battery:StaleAfterSeconds",45),10,3600)),
                rechargePending=s?.RechargeRequestId!=null,canConfigure=routes.SupportsWarehouse(r.WarehouseId)};
        })});
    }
    public sealed record ProfileWrite(int ExpectedRevision,EnergyProfile Profile,bool MeasurementsConfirmed,string Reason);
    [HttpPut("robots/{id:int}/profile"),Authorize(Roles=AppRoles.AdminOrMaintenanceTechnician)]
    public async Task<IActionResult> Configure(int id,ProfileWrite value,CancellationToken ct)
    {
        if(!Service.Enabled)return Conflict(new {message="Energy planning is disabled."});
        try {
            EnergyPlanningService.Validate(value.Profile);
            if(string.IsNullOrWhiteSpace(value.Reason) || value.Reason.Length>500 || value.Profile.Calibrated && !value.MeasurementsConfirmed)
                throw new ArgumentException("Confirm measured calibration and provide a reason.");
            await using var tx=await db.Database.BeginTransactionAsync(IsolationLevel.Serializable,ct);
            if(!await MapSwitchGate.AllowsDispatch(db,config,ct))return Conflict(new {message="A scene change is in progress."});
            var robot=await db.Robots.SingleOrDefaultAsync(r=>r.RobotId==id,ct);if(robot==null)return NotFound();
            if(robot.RobotType=="SIMULATION" && !value.Profile.Calibrated)return BadRequest(new {message="The Webots model requires a defined consumption rate."});
            if(!routes.SupportsWarehouse(robot.WarehouseId) || value.Profile.RobotType!=robot.RobotType || value.Profile.WarehouseId!=robot.WarehouseId || value.Profile.MapRevision!=routes.CurrentMapRevision)
                return Conflict(new {message="Configure only the current warehouse/map revision."});
            if(await db.TaskAssignments.AnyAsync(a=>a.RobotId==id && a.AssignmentStatus=="ACTIVE",ct))return Conflict(new {message="Finish the robot's mission before changing its energy model."});
            var state=await db.RobotEnergyStates.SingleOrDefaultAsync(s=>s.RobotId==id,ct);
            if((state?.ProfileRevision??0)!=value.ExpectedRevision)return Conflict(new {message="Profile changed. Reload before saving."});
            if(state==null)db.RobotEnergyStates.Add(state=new() {RobotId=id});
            if(state.RechargeRequestId!=null)return Conflict(new {message="Wait for the pending simulated recharge."});
            state.ProfileJson=JsonSerializer.Serialize(value.Profile,EnergyPlanningService.Json);state.ProfileRevision++;
            state.UpdatedBy=Actor;state.UpdatedAt=DateTime.UtcNow;
            Audit(id,"ENERGY_PROFILE_CHANGED",value.Reason);await db.SaveChangesAsync(ct);await tx.CommitAsync(ct);return Ok();
        }catch(ArgumentException ex){return BadRequest(new {message=ex.Message});}
        catch(Exception ex) when(Concurrent(ex)){return Conflict(new {message="Energy data changed concurrently. Reload before retrying."});}
    }
    public sealed record RechargeWrite(Guid RequestId,decimal TargetPercent,bool RobotStoppedConfirmed,string Reason);
    [HttpPost("robots/{id:int}/simulated-recharge"),Authorize(Roles=AppRoles.AdminOrMaintenanceTechnician)]
    public async Task<IActionResult> Recharge(int id,RechargeWrite value,CancellationToken ct)
    {
        try {return await RechargeCore(id,value,ct);}
        catch(Exception ex) when(Concurrent(ex)){return Conflict(new {message="Recharge state changed concurrently. Reload or retry the same request."});}
    }
    private async Task<IActionResult> RechargeCore(int id,RechargeWrite value,CancellationToken ct)
    {
        if(!Service.Enabled)return Conflict(new {message="Energy planning is disabled."});
        if(value.RequestId==Guid.Empty || value.TargetPercent is <20 or >100 || !value.RobotStoppedConfirmed ||
            string.IsNullOrWhiteSpace(value.Reason) || value.Reason.Length>500)return BadRequest(new {message="Confirm a stopped virtual robot, target 20–100% and a reason."});
        await using var tx=await db.Database.BeginTransactionAsync(IsolationLevel.Serializable,ct);
        var hash=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(value))));
        var previous=await db.SimulationRechargeRequests.AsNoTracking().SingleOrDefaultAsync(r=>r.Id==value.RequestId,ct);
        if(previous!=null)return previous.RobotId==id && previous.RequestedBy==Actor && previous.RequestHash==hash
            ? Accepted(new {requestId=previous.Id,acknowledged=previous.AcknowledgedAt!=null})
            : Conflict(new {message="Request ID belongs to a different recharge request."});
        if(!await MapSwitchGate.AllowsDispatch(db,config,ct))return Conflict(new {message="Scene change in progress."});
        var robot=await db.Robots.SingleOrDefaultAsync(r=>r.RobotId==id,ct);if(robot==null)return NotFound();
        if(robot.RobotType!="SIMULATION")return Conflict(new {message="Physical battery is read-only. Recharge the real battery and wait for measured telemetry."});
        var state=await db.RobotEnergyStates.SingleOrDefaultAsync(s=>s.RobotId==id,ct);
        if(state==null || !EnergyPlanningService.BatteryFresh(robot,state,DateTime.UtcNow,Math.Clamp(config.GetValue("Battery:StaleAfterSeconds",45),10,3600)) || !robot.IsActive || robot.ConnectionStatus!="ONLINE")
            return Conflict(new {message="Wait for fresh telemetry from the virtual robot."});
        if(state.RechargeRequestId!=null)return Conflict(new {message="A simulated recharge is already pending."});
        if(await db.TaskAssignments.AnyAsync(a=>a.RobotId==id && a.AssignmentStatus=="ACTIVE",ct) ||
            await db.ChargingJobs.AnyAsync(j=>j.RobotId==id && j.State!="COMPLETED",ct))
            return Conflict(new {message="Finish/recover the mission and charging cycle first. Cargo and resource locks cannot be bypassed."});
        state.RechargeRequestId=value.RequestId;state.RechargeTargetPercent=value.TargetPercent;state.RechargeRequestedAt=DateTime.UtcNow;
        state.UpdatedBy=Actor;state.UpdatedAt=DateTime.UtcNow;
        db.SimulationRechargeRequests.Add(new() {Id=value.RequestId,RobotId=id,RequestedBy=Actor,RequestHash=hash,RequestedAt=DateTime.UtcNow});
        Audit(id,"SIMULATED_MANUAL_RECHARGE_REQUESTED",value.Reason);await db.SaveChangesAsync(ct);await tx.CommitAsync(ct);
        return Accepted(new {requestId=value.RequestId,message="Waiting for stopped controller acknowledgement. Battery has not been changed yet."});
    }
    private void Audit(int id,string action,string reason)=>db.SystemAuditLogs.Add(new() {UserId=Actor,ActionCategory="ENERGY",ActionName=action,
        EntityType="Robot",EntityId=id.ToString(),Description=reason,CreatedAt=DateTime.UtcNow});
    private static bool Concurrent(Exception error)
    {
        for(Exception? e=error;e!=null;e=e.InnerException)
            if(e is DbUpdateConcurrencyException || e is Npgsql.PostgresException {SqlState:"40001" or "40P01" or "23505"})return true;
        return false;
    }
}
