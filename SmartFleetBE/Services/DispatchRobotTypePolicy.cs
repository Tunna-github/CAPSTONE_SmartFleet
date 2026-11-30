namespace SmartFleetBE.Services;

// Listing, manual confirmation and AUTO dispatch must use the same robot type.
public static class DispatchRobotTypePolicy
{
    // Explicit demo opt-in. Defaults and all presence/warehouse/safety gates stay intact.
    public static string[] AllowedTypes(IConfiguration configuration,string? mode=null)
    {
        string[] configured=configuration.GetValue<bool>("Dispatch:AllowMixedRobotTypes") && configuration.GetValue<bool>("Simulation:Enabled")
            ? ["PHYSICAL", "SIMULATION"] : [RequiredType(configuration)];
        return mode switch {
            null or "HYBRID" => configured,
            "SIMULATION_ONLY" => configured.Where(t=>t=="SIMULATION").ToArray(),
            "PHYSICAL_ONLY" => configured.Where(t=>t=="PHYSICAL").ToArray(),
            _ => []
        };
    }

    public static bool Allows(IConfiguration configuration, string type,string? mode=null) =>
        AllowedTypes(configuration,mode).Contains(type, StringComparer.OrdinalIgnoreCase);

    public static string RequiredType(IConfiguration configuration) =>
        configuration.GetValue<bool>("Simulation:Enabled") ? "SIMULATION" : "PHYSICAL";
}
