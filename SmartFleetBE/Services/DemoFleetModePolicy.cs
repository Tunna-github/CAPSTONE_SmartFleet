using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

public static class DemoFleetModePolicy
{
    public static string Mode(DemoLayoutWrite value) => value.Mode ?? (value.ExpectedMapKey=="map2" ? "SIMULATION_ONLY" :
        value.Robots.Any(r=>r.Enabled) ? "HYBRID" : "PHYSICAL_ONLY");

    public static async Task<string?> Read(SmartFleetDbContext db,IConfiguration config,CancellationToken ct)
    {
        if (!config.GetValue<bool>("SharedDatabase:Enabled")) return null;
        var key=config["Deployment:MapKey"];
        if (key=="map2") return "SIMULATION_ONLY";
        if (key!="map1") return null;
        // A pending/failed request replaces the draft layout. Only immutable
        // successful jobs may change dispatch mode; a failed draft must never
        // silently broaden the previously applied Simulation-only policy.
        var saved=await db.SceneChangeRequests.AsNoTracking().Where(x=>x.Kind==SimulationDemoService.Kind &&
            x.TargetKey==key && x.State=="SUCCEEDED").OrderByDescending(x=>x.UpdatedAt).FirstOrDefaultAsync(ct);
        if (saved==null || await db.SceneChangeRequests.AnyAsync(x=>x.Kind=="MAP_SWITCH" && x.TargetKey==key &&
            x.State=="SUCCEEDED" && x.UpdatedAt>=saved.UpdatedAt,ct)) return "HYBRID";
        var envelope=JsonSerializer.Deserialize<DemoLayoutEnvelope>(saved.PayloadJson!,new JsonSerializerOptions(JsonSerializerDefaults.Web));
        return envelope==null ? throw new InvalidDataException("Invalid applied fleet mode") : Mode(envelope.Request);
    }
}
