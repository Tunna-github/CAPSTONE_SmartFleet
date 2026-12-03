namespace SmartFleetBE.Model;

public sealed class OperatorStationAssignment
{
    public int StationId { get; set; }
    public int UserId { get; set; }
    public bool CanPickup { get; set; }
    public bool CanDelivery { get; set; }
    public bool IsActive { get; set; } = true;
    public int Revision { get; set; } = 1;
    public int AssignedBy { get; set; }
    public DateTime UpdatedAt { get; set; }
    public Station Station { get; set; } = null!;
    public User User { get; set; } = null!;
}
