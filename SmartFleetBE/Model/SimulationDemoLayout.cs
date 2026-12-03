namespace SmartFleetBE.Model;

public sealed class SimulationDemoLayout
{
    public string MapKey { get; set; } = "";
    public int Revision { get; set; }
    public Guid RequestId { get; set; }
    public string LayoutJson { get; set; } = "";
    public int UpdatedBy { get; set; }
    public DateTime UpdatedAt { get; set; }
    public DateTime? AppliedAt { get; set; }
    public DateTime? StoppedAt { get; set; }
}

public sealed class SceneChangeRequest
{
    public Guid Id { get; set; }
    public Guid HostId { get; set; }
    public string SourceKey { get; set; } = "";
    public string TargetKey { get; set; } = "";
    public int RequestedBy { get; set; }
    public string Reason { get; set; } = "";
    public string Kind { get; set; } = "MAP_SWITCH";
    public string? PayloadJson { get; set; }
    public string State { get; set; } = "REQUESTED";
    public string Message { get; set; } = "Waiting for the simulation host.";
    public string? BackupName { get; set; }
    public string? BackupSha256 { get; set; }
    public DateTime RequestedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
}

public sealed class SceneChangeControl
{
    public int Id { get; set; } = 1;
    public Guid? ActiveRequestId { get; set; }
}

public sealed class SceneChangeWorker
{
    public Guid HostId { get; set; }
    public DateTime LastSeenAt { get; set; }
}
