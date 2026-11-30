namespace SmartFleetBE.DTOs.TransportTasks;

public sealed class AvailableRobotResponse
{
    public int RobotId { get; set; }

    public string RobotCode { get; set; } = string.Empty;

    public decimal? BatteryPercent { get; set; }
    public SmartFleetBE.Services.TaskEnergyEstimate? EnergyEstimate { get; set; }

    public string ConnectionStatus { get; set; } = string.Empty;

    public string OperationalStatus { get; set; } = string.Empty;
    public bool IsEligible { get; set; }
    public bool CanAssignWhenClear { get; set; }
    public bool AssignWhenClearPending { get; set; }
    public string? IneligibilityReason { get; set; }
    public DateTime? LastHeartbeatTime { get; set; }
    public DateTime? LastTelemetryTime { get; set; }
}
