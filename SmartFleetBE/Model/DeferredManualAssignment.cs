using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;

namespace SmartFleetBE.Model;

[Table("DeferredManualAssignments")]
public sealed class DeferredManualAssignment
{
    [Key, DatabaseGenerated(DatabaseGeneratedOption.None)]
    public long TaskId { get; set; }
    public Guid RequestId { get; set; }
    public int RobotId { get; set; }
    public int RequestedBy { get; set; }
    public int PickupStationId { get; set; }
    public int DeliveryStationId { get; set; }
    public DateTime? QueuedAt { get; set; }
    public DateTime RequestedAt { get; set; }

    public bool Matches(TransportTask task) =>
        PickupStationId == task.PickupStationId && DeliveryStationId == task.DeliveryStationId &&
        QueuedAt == task.QueuedAt && task.DispatchMode == "MANUAL";
}
