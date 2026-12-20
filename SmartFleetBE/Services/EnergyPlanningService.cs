using System.Data;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.DTOs;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

public sealed record EnergyProfile(int WarehouseId, int MapRevision, bool Calibrated,
    double MetersPerGridUnitMin, double MetersPerGridUnitMax, double SpeedMpsMin, double SpeedMpsMax,
    double? PercentPerMeter, double IdlePercentPerMinute, double TurnSeconds,
    double PickupSeconds, double DeliverySeconds, double IntersectionWaitSeconds,
    double ReservePercent, double SafetyFactor, string Note, string RobotType="");

public sealed record TaskEnergyEstimate(string Decision, string Reason, string BatterySource,
    double? BatteryPercent, DateTime? BatteryObservedAt, int MapRevision, int ProfileRevision,
    double? DistanceMetersMin=null, double? DistanceMetersMax=null, double? TravelSecondsMin=null,
    double? TravelSecondsMax=null, double? TotalSecondsMin=null, double? TotalSecondsMax=null,
    double? ExpectedConsumptionPercent=null, double? RequiredBatteryPercent=null,
    double? ArrivalBatteryPercent=null, double ReservePercent=20, bool Calibrated=false,
    IReadOnlyList<int>? Route=null, double? PickupToDeliveryDistanceMetersMax=null,
    string TimeBasis="WALL_SECONDS", double? EstimatedWallSecondsMax=null, bool BatteryTelemetryFresh=false);

public sealed record MissionEnergyForecast(long MissionId,string State,TaskEnergyEstimate Estimate,
    TaskEnergyEstimate OriginalEstimate,bool WaitingForOperator,bool Held,double? RemainingSecondsMax,DateTime? EstimatedFinishUtc,
    string? AssignmentReason = null, decimal? DispatchScore = null, BatteryObservation? Actual = null);

public sealed record BatteryObservation(double StartPercent, decimal EndPercent, double ObservedDropPercent,
    DateTime StartObservedAt, DateTime EndObservedAt);

public sealed class EnergyPlanningService(SmartFleetDbContext db, IConfiguration config, QrDemoRouteService? routes = null)
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { PropertyNameCaseInsensitive=true };
    public bool Enabled => config.GetValue<bool>("EnergyPlanning:Enabled");
    public static bool ManualCharging(IConfiguration c) => c.GetValue<bool>("EnergyPlanning:Enabled") && c.GetValue("EnergyPlanning:ManualChargingOnly",true);
    public static EnergyProfile DefaultProfile(Robot r, int revision) => r.RobotType == "SIMULATION"
        ? new(r.WarehouseId,revision,true,.5,.5,.03,.20,.35,.03,3,30,30,10,20,1.25,"Webots model: not a physical battery specification. Time includes assumed handover/traffic budgets.",r.RobotType)
        : new(r.WarehouseId,revision,false,.3,.5,.05,.12,null,.03,5,30,30,10,20,1.5,"Provisional: 60–100 cm between adjacent markers two grid units apart. Speed/consumption require measurement; not calibrated.",r.RobotType);

    public static void Validate(EnergyProfile p)
    {
        var values = new[] {p.MetersPerGridUnitMin,p.MetersPerGridUnitMax,p.SpeedMpsMin,p.SpeedMpsMax,p.IdlePercentPerMinute,
            p.TurnSeconds,p.PickupSeconds,p.DeliverySeconds,p.IntersectionWaitSeconds,p.ReservePercent,p.SafetyFactor,p.PercentPerMeter??0};
        if(values.Any(v=>!double.IsFinite(v)) || p.RobotType is not ("PHYSICAL" or "SIMULATION") || p.WarehouseId<=0 || p.MapRevision<0 ||
            p.MetersPerGridUnitMin<=0 || p.MetersPerGridUnitMax<p.MetersPerGridUnitMin || p.MetersPerGridUnitMax>100 ||
            p.SpeedMpsMin<=0 || p.SpeedMpsMax<p.SpeedMpsMin || p.SpeedMpsMax>10 ||
            p.IdlePercentPerMinute is <0 or >100 || p.PercentPerMeter is <=0 or >100 || p.Calibrated && p.PercentPerMeter==null ||
            p.TurnSeconds is <0 or >600 || p.PickupSeconds is <0 or >3600 || p.DeliverySeconds is <0 or >3600 ||
            p.IntersectionWaitSeconds is <0 or >3600 || p.ReservePercent is <20 or >95 || p.SafetyFactor is <1 or >5 ||
            string.IsNullOrWhiteSpace(p.Note) || p.Note.Length>1000)
            throw new ArgumentException("Provide valid measurement ranges, consumption, reserve >=20%, safety factor >=1 and a calibration note.");
    }

    public EnergyProfile Profile(Robot robot, RobotEnergyState? state, int revision)
    {
        if(state?.ProfileJson==null)return DefaultProfile(robot,revision);
        var saved=JsonSerializer.Deserialize<EnergyProfile>(state.ProfileJson,Json)!;
        if(saved.RobotType!=robot.RobotType || saved.WarehouseId!=robot.WarehouseId || saved.MapRevision!=revision)
            return DefaultProfile(robot,revision) with {Calibrated=false,Note="Previous calibration belongs to another robot type, warehouse or map revision. Confirm a new model before trusting its estimate."};
        return saved;
    }

    public static bool BatteryFresh(Robot robot, RobotEnergyState? state, DateTime now, int staleSeconds=45) =>
        state?.BatteryObservedAt>=now.AddSeconds(-staleSeconds) && state.BatteryObservedAt<=now.AddSeconds(5) &&
        state.Source==(robot.RobotType=="SIMULATION" ? "SIMULATED" : "MEASURED") && state.BatteryPercent is >=0 and <=100;

    public static TaskEnergyEstimate Calculate(Robot robot, RobotEnergyState? state, EnergyProfile p,
        QrDemoRouteService.MissionView route, DateTime now, int staleSeconds=45)
    {
        Validate(p);
        var source=robot.RobotType=="SIMULATION" ? "SIMULATED" : "MEASURED";
        var battery=(double?)state?.BatteryPercent;
        var fresh=BatteryFresh(robot,state,now,staleSeconds);
        var points=route.Waypoints; double units=0,deliveryUnits=0; int turns=0;
        string? direction=null;
        for(int i=1;i<points.Count;i++) {
            var leg=Math.Abs(points[i].Row-points[i-1].Row)+Math.Abs(points[i].Col-points[i-1].Col);
            units+=leg; if(i>route.PickupWaypointIndex)deliveryUnits+=leg;
            if(direction!=null && direction!=points[i].TravelDirection)
                turns+=((direction,points[i].TravelDirection) is ("N","S") or ("S","N") or ("E","W") or ("W","E")) ? 2 : 1;
            direction=points[i].TravelDirection;
        }
        var dmin=units*p.MetersPerGridUnitMin; var dmax=units*p.MetersPerGridUnitMax;
        var tmin=dmin/p.SpeedMpsMax+turns*p.TurnSeconds;
        var tmax=dmax/p.SpeedMpsMin+turns*p.TurnSeconds;
        var allowance=p.PickupSeconds+p.DeliverySeconds+points.Count(w=>w.IsIntersection)*p.IntersectionWaitSeconds;
        var consume=p.PercentPerMeter.HasValue ? (dmax*p.PercentPerMeter.Value+(tmax+allowance)/60*p.IdlePercentPerMinute)*p.SafetyFactor : (double?)null;
        var required=consume+p.ReservePercent;
        string decision="UNKNOWN",reason="Physical energy model has not been calibrated. Battery sufficiency is unknown.";
        if(p.RobotType!=robot.RobotType || p.WarehouseId!=robot.WarehouseId || p.MapRevision!=route.MapRevision) reason="Energy calibration belongs to a different robot type, warehouse or map revision.";
        else if(state?.RechargeRequestId!=null) { decision="RECHARGE_PENDING";reason="Wait for the stopped Webots controller to acknowledge simulated manual recharge."; }
        else if(!fresh)
            reason="Fresh battery telemetry from this robot is required; other telemetry cannot refresh an old battery sample.";
        else if(robot.RobotType=="SIMULATION" && state!.SimulationModelRevision!=state.ProfileRevision)
            reason="Wait for Webots to acknowledge the current simulated battery model.";
        else if(battery<p.ReservePercent || p.Calibrated && required.HasValue && battery<required) {
            decision="INSUFFICIENT";reason=$"Insufficient battery for robot → pickup → delivery plus {p.ReservePercent:0.#}% reserve. Maintenance must recharge manually; keep the task queued.";
        }
        else if(p.Calibrated && required.HasValue) { decision="SUFFICIENT";reason="Estimated sufficient with reserve. Operator/traffic waits can exceed their assumed budgets."; }
        return new(decision,reason,source,battery,state?.BatteryObservedAt,route.MapRevision,state?.ProfileRevision??0,
            Math.Round(dmin,2),Math.Round(dmax,2),Math.Ceiling(tmin),Math.Ceiling(tmax),Math.Ceiling(tmin+allowance),Math.Ceiling(tmax+allowance),
            consume.HasValue ? Math.Round(consume.Value,3) : null,required.HasValue ? Math.Round(required.Value,3) : null,
            fresh && consume.HasValue && battery.HasValue ? Math.Round(battery.Value-consume.Value,3) : null,p.ReservePercent,p.Calibrated,
            points.Select(w=>w.ArucoId).ToArray(),Math.Round(deliveryUnits*p.MetersPerGridUnitMax,2),
            robot.RobotType=="SIMULATION"?"SIMULATION_SECONDS":"WALL_SECONDS",
            robot.RobotType!="SIMULATION" ? Math.Ceiling(tmax+allowance) : fresh && state?.SimulationRealtimeFactor is >0 and var factor ? Math.Ceiling((tmax+allowance)/factor) : null,fresh);
    }

    public bool Blocks(Robot robot, TaskEnergyEstimate? estimate) => Enabled &&
        (estimate?.BatteryTelemetryFresh!=true || estimate?.Decision is "INSUFFICIENT" or "RECHARGE_PENDING" || estimate?.Decision!="SUFFICIENT" &&
            (robot.RobotType=="SIMULATION" || config.GetValue<bool>("EnergyPlanning:RequirePhysicalCalibration")));

    public async Task<TaskEnergyEstimate?> Estimate(TransportTask task, Robot robot, CancellationToken ct)
    {
        if(!Enabled)return null;
        var state=await db.RobotEnergyStates.AsNoTracking().SingleOrDefaultAsync(s=>s.RobotId==robot.RobotId,ct);
        return EstimateWithState(task,robot,state);
    }
    public TaskEnergyEstimate? EstimateWithState(TransportTask task,Robot robot,RobotEnergyState? state,
        QrDemoRouteService.MissionView? preview = null)
    {
        if(!Enabled)return null;
        var revision=routes?.CurrentMapRevision??0;
        try {
            if(routes==null || robot.WarehouseId!=task.WarehouseId)throw new InvalidOperationException("Route/warehouse is not available.");
            var route=preview ?? routes.PreviewTask(task.TaskId,robot.RobotCode,task.WarehouseId);
            return Calculate(robot,state,Profile(robot,state,revision),route,DateTime.UtcNow,
                Math.Clamp(config.GetValue("Battery:StaleAfterSeconds",45),10,3600));
        } catch(Exception ex) when(ex is InvalidOperationException or ArgumentException) {
            return new("UNKNOWN",ex.Message,robot.RobotType=="SIMULATION"?"SIMULATED":"MEASURED",(double?)state?.BatteryPercent,state?.BatteryObservedAt,revision,state?.ProfileRevision??0);
        }
    }

    public async Task Alert(TransportTask task, Robot robot, TaskEnergyEstimate? estimate, CancellationToken ct)
    {
        if(estimate?.Decision!="INSUFFICIENT")return;
        await OperationalAlertService.RaiseAsync(db,robot,"TASK_ENERGY_INSUFFICIENT","WARNING",
            $"Task {task.TaskTrackingCode}: {estimate.Reason} Latest {estimate.BatterySource} battery {estimate.BatteryPercent:0.##}%; estimated requirement {estimate.RequiredBatteryPercent:0.##}%. No automatic drive to a charger.",
            DateTime.UtcNow,task.TaskId,null,ct);
    }

    public async Task<MissionEnergyForecast?> Forecast(long missionId,CancellationToken ct)
    {
        if(!Enabled)return null;
        var plan=await db.MissionEnergyEstimates.AsNoTracking().SingleOrDefaultAsync(p=>p.MissionId==missionId,ct);
        var execution=await db.MissionExecutions.AsNoTracking().SingleOrDefaultAsync(e=>e.MissionId==missionId,ct);
        var mission=await db.Missions.AsNoTracking().Include(m=>m.Assignment).ThenInclude(a=>a.Robot)
            .SingleOrDefaultAsync(m=>m.MissionId==missionId,ct);
        if(plan==null || execution==null || mission==null)return null;
        var robot=mission.Assignment.Robot;
        var original=JsonSerializer.Deserialize<TaskEnergyEstimate>(plan.EstimateJson,Json)!;
        var p=JsonSerializer.Deserialize<EnergyProfile>(plan.ProfileJson,Json)!;
        if(p.RobotType!=robot.RobotType || p.WarehouseId!=robot.WarehouseId || p.MapRevision!=execution.MapRevision)
            p=DefaultProfile(robot,execution.MapRevision) with {Calibrated=false,Note="Saved energy calibration no longer matches this robot identity/map."};
        var route=JsonSerializer.Deserialize<QrDemoRouteService.MissionView>(execution.RoutePayloadJson,Json)!;
        var confirmed=await db.DeliveryVerifications.AsNoTracking().Where(v=>v.MissionId==missionId && v.IsVerified).Select(v=>v.VerificationStage).ToListAsync(ct);
        p=p with {PickupSeconds=confirmed.Contains("PICKUP")?0:p.PickupSeconds,DeliverySeconds=confirmed.Contains("DELIVERY")?0:p.DeliverySeconds};
        var from=Math.Clamp(execution.NextWaypointIndex-1,0,Math.Max(0,route.Waypoints.Count-1));
        var remaining=new QrDemoRouteService.MissionView { MapRevision=route.MapRevision,
            PickupWaypointIndex=Math.Max(0,route.PickupWaypointIndex-from),Waypoints=route.Waypoints.Skip(from).ToArray() };
        var state=await db.RobotEnergyStates.AsNoTracking().SingleOrDefaultAsync(s=>s.RobotId==robot.RobotId,ct);
        var estimate=Calculate(robot,state,p,remaining,DateTime.UtcNow,Math.Clamp(config.GetValue("Battery:StaleAfterSeconds",45),10,3600));
        var held=await db.TaskInterventions.AnyAsync(c=>c.TaskId==mission.Assignment.TaskId && (c.Paused || c.State!="NORMAL"),ct);
        var waiting=mission.MissionStatus is "AT_PICKUP" or "AT_DELIVERY";
        var finished=mission.MissionStatus is "COMPLETED" or "FAILED" or "ABORTED" or "CANCELLED";
        var seconds=finished ? mission.MissionStatus=="COMPLETED" ? 0 : (double?)null : estimate.TotalSecondsMax;
        var wall=estimate.EstimatedWallSecondsMax;
        DateTime? eta=!held && !waiting && !finished && robot.ConnectionStatus=="ONLINE" && RobotPresencePolicy.IsFresh(robot,DateTime.UtcNow,config) && estimate.Calibrated && wall is >=0 and <=604800
            ? DateTime.UtcNow.AddSeconds(wall.Value) : null;
        BatteryObservation? actual = null;
        if (finished && mission.EndExecutionTime is { } end && original.BatteryTelemetryFresh &&
            original.BatteryPercent is { } startBattery && original.BatteryObservedAt is { } startAt)
        {
            var earliest = end.AddSeconds(-Math.Clamp(config.GetValue("Battery:StaleAfterSeconds", 45), 10, 3600));
            var sample = await db.RobotTelemetryLogs.AsNoTracking().Where(t => t.RobotId == robot.RobotId &&
                t.RecordedAt > startAt && t.RecordedAt >= mission.StartExecutionTime && t.RecordedAt >= earliest &&
                t.RecordedAt <= end && t.BatteryPercentage >= 0 && t.BatteryPercentage <= 100)
                .OrderByDescending(t => t.RecordedAt).Select(t => new { t.BatteryPercentage, t.RecordedAt }).FirstOrDefaultAsync(ct);
            if (sample?.BatteryPercentage is { } endBattery && (double)endBattery <= startBattery)
                actual = new(startBattery, endBattery, startBattery - (double)endBattery, startAt, sample.RecordedAt);
        }
        return new(missionId,mission.MissionStatus,estimate,original,waiting,held,seconds,eta,
            mission.Assignment.AssignmentReason, mission.Assignment.DispatchScore, actual);
    }

    public async Task Freeze(long missionId, Robot robot, TaskEnergyEstimate? estimate, CancellationToken ct)
    {
        if(!Enabled || estimate==null)return;
        var state=await db.RobotEnergyStates.AsNoTracking().SingleOrDefaultAsync(s=>s.RobotId==robot.RobotId,ct);
        var execution=db.MissionExecutions.Local.SingleOrDefault(e=>e.MissionId==missionId)
            ?? await db.MissionExecutions.AsNoTracking().SingleOrDefaultAsync(e=>e.MissionId==missionId,ct);
        if(execution!=null) {
            var frozen=JsonSerializer.Deserialize<QrDemoRouteService.MissionView>(execution.RoutePayloadJson,Json)!;
            estimate=Calculate(robot,state,Profile(robot,state,execution.MapRevision),frozen,DateTime.UtcNow,Math.Clamp(config.GetValue("Battery:StaleAfterSeconds",45),10,3600));
            if(Blocks(robot,estimate))throw new InvalidOperationException(estimate.Reason);
        }
        db.MissionEnergyEstimates.Add(new() { MissionId=missionId,EstimateJson=JsonSerializer.Serialize(estimate,Json),
            ProfileJson=JsonSerializer.Serialize(Profile(robot,state,estimate.MapRevision),Json),CreatedAt=DateTime.UtcNow });
    }

    public async Task RecordTelemetry(Robot robot, RobotTelemetryEvent sample, DateTime now, CancellationToken ct)
    {
        if(!Enabled || !sample.BatteryPercent.HasValue)return;
        var state=await db.RobotEnergyStates.SingleOrDefaultAsync(s=>s.RobotId==robot.RobotId,ct);
        if(state==null)db.RobotEnergyStates.Add(state=new() {RobotId=robot.RobotId});
        state.BatteryPercent=sample.BatteryPercent; state.BatteryObservedAt=now;
        state.Source=robot.RobotType=="SIMULATION"?"SIMULATED":"MEASURED";state.UpdatedAt=now;
        if(robot.RobotType=="SIMULATION") {
            state.SimulationModelRevision=sample.SimulationBatteryModelRevision;
            if(sample.Motion is {ValueKind:JsonValueKind.Object} motion && motion.TryGetProperty("simulationRealtimeFactor",out var factor) &&
                factor.TryGetDouble(out var value) && double.IsFinite(value) && value is >0 and <=100)
                state.SimulationRealtimeFactor=value;
            if(state.RechargeRequestId.HasValue && sample.SimulationRechargeId==state.RechargeRequestId &&
                Math.Abs((double)(sample.BatteryPercent.Value-state.RechargeTargetPercent!.Value))<1) {
                state.RechargeRequestId=null;state.RechargeTargetPercent=null;state.RechargeAcknowledgedAt=now;
                var request=await db.SimulationRechargeRequests.SingleOrDefaultAsync(r=>r.Id==sample.SimulationRechargeId,ct);
                if(request!=null)request.AcknowledgedAt=now;
            }
        }
    }
}
