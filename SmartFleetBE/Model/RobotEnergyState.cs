namespace SmartFleetBE.Model;

public sealed class RobotEnergyState
{
    public int RobotId { get; set; }
    public string? ProfileJson { get; set; }
    public int ProfileRevision { get; set; }
    public decimal? BatteryPercent { get; set; }
    public DateTime? BatteryObservedAt { get; set; }
    public string Source { get; set; } = "UNKNOWN";
    public int? SimulationModelRevision { get; set; }
    public double? SimulationRealtimeFactor { get; set; }
    public Guid? RechargeRequestId { get; set; }
    public decimal? RechargeTargetPercent { get; set; }
    public DateTime? RechargeRequestedAt { get; set; }
    public DateTime? RechargeAcknowledgedAt { get; set; }
    public int? UpdatedBy { get; set; }
    public DateTime UpdatedAt { get; set; }
}

public sealed class SimulationRechargeRequest
{
    public Guid Id { get; set; }
    public int RobotId { get; set; }
    public int RequestedBy { get; set; }
    public string RequestHash { get; set; } = "";
    public DateTime RequestedAt { get; set; }
    public DateTime? AcknowledgedAt { get; set; }
}

public sealed class MissionEnergyEstimate
{
    public long MissionId { get; set; }
    public string EstimateJson { get; set; } = "";
    public string ProfileJson { get; set; } = "";
    public DateTime CreatedAt { get; set; }
}
