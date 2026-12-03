using System.Data;
using Microsoft.EntityFrameworkCore;

namespace SmartFleetBE.Services;

// Independent planning alerts; never issues motor, charging, cancellation or verification commands.
public sealed class EnergyPlanningWorker(IServiceScopeFactory scopes,IConfiguration config,ILogger<EnergyPlanningWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        using var timer=new PeriodicTimer(TimeSpan.FromSeconds(20));
        while(!ct.IsCancellationRequested) {
            try {
                using var scope=scopes.CreateScope(); var db=scope.ServiceProvider.GetRequiredService<SmartFleetDbContext>();
                var routes=scope.ServiceProvider.GetRequiredService<QrDemoRouteService>();
                var now=DateTime.UtcNow;
                var tasks=await db.TransportTasks.AsNoTracking().Where(t=>(t.TaskStatus=="QUEUED" || t.TaskStatus=="CRITICAL") &&
                    (t.ScheduledTime==null || t.ScheduledTime<=now) && !db.TaskInterventions.Any(c=>c.TaskId==t.TaskId && (c.Paused || c.State!="NORMAL")))
                    .OrderByDescending(t=>t.PriorityLevel).ThenBy(t=>t.CreatedAt).Take(20).ToListAsync(ct);
                var states=await db.RobotEnergyStates.AsNoTracking().ToDictionaryAsync(s=>s.RobotId,ct);
                var idle=await db.Robots.AsNoTracking().Where(r=>r.IsActive && r.ConnectionStatus=="ONLINE" && r.OperationalStatus=="AVAILABLE").ToListAsync(ct);
                var alreadyAlerted=(await db.RobotIncidents.Where(i=>i.IncidentType=="TASK_ENERGY_INSUFFICIENT" && i.MissionId==null && !i.IsResolved)
                    .Select(i=>i.RobotId).ToListAsync(ct)).ToHashSet();
                foreach(var task in tasks.Where(t=>routes.SupportsWarehouse(t.WarehouseId))) {
                    if(await TaskLocationPolicy.SynchronizeRouteAsync(db,task.TaskId,routes,ct)!=null)continue;
                    foreach(var robot in idle.Where(r=>r.WarehouseId==task.WarehouseId && !alreadyAlerted.Contains(r.RobotId))) {
                        var service=new EnergyPlanningService(db,config,routes);
                        states.TryGetValue(robot.RobotId,out var state);
                        var estimate=service.EstimateWithState(task,robot,state);
                        if(estimate?.Decision!="INSUFFICIENT")continue;
                        await using var tx=await db.Database.BeginTransactionAsync(IsolationLevel.Serializable,ct);
                        await service.Alert(task,robot,estimate,ct);
                        await db.SaveChangesAsync(ct);await tx.CommitAsync(ct);
                        alreadyAlerted.Add(robot.RobotId);
                    }
                }
                var active=await db.Missions.AsNoTracking().Include(m=>m.Assignment).ThenInclude(a=>a.Robot)
                    .Where(m=>m.Assignment.AssignmentStatus=="ACTIVE" && m.MissionStatus!="FAILED" && m.MissionStatus!="COMPLETED" &&
                        m.MissionStatus!="ABORTED" && m.MissionStatus!="CANCELLED").ToListAsync(ct);
                foreach(var mission in active) {
                    var forecast=await new EnergyPlanningService(db,config,routes).Forecast(mission.MissionId,ct);
                    if(forecast?.Estimate.Decision!="INSUFFICIENT")continue;
                    await using var tx=await db.Database.BeginTransactionAsync(IsolationLevel.Serializable,ct);
                    await OperationalAlertService.RaiseAsync(db,mission.Assignment.Robot,"MISSION_ENERGY_RISK","WARNING",
                        "Estimated battery is insufficient for the remaining mission plus reserve. Maintenance: use the existing safe Pause/recovery flow before manual charging. Cargo and traffic locks remain retained.",
                        DateTime.UtcNow,mission.Assignment.TaskId,mission.MissionId,ct);
                    await db.SaveChangesAsync(ct);await tx.CommitAsync(ct);
                }
            } catch(OperationCanceledException) when(ct.IsCancellationRequested) { break; }
            catch(Exception ex) {logger.LogWarning(ex,"Energy planning alert pass deferred; dispatch safety checks remain authoritative.");}
            try {if(!await timer.WaitForNextTickAsync(ct))break;}catch(OperationCanceledException) when(ct.IsCancellationRequested){break;}
        }
    }
}
