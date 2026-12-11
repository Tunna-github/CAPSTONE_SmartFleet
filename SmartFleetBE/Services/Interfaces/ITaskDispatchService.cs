using SmartFleetBE.DTOs.TransportTasks;
using SmartFleetBE.Services.Results;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services.Interfaces;

public interface ITaskDispatchService
{
    Task<
        TransportTaskServiceResult<
            IReadOnlyCollection<AvailableRobotResponse>>>
        GetAvailableRobotsAsync(
            long taskId,
            CancellationToken cancellationToken = default, bool includeIneligible = false);


    Task<
        TransportTaskServiceResult<ManualAssignTaskResponse>>
        AssignManualAsync(
            long taskId,
            int robotId,
            int operatorUserId,
            CancellationToken cancellationToken = default);

    Task<TransportTaskServiceResult<ManualAssignTaskResponse>> QueueManualAssignmentAsync(
        long taskId, int robotId, int operatorUserId, CancellationToken ct = default);

    Task<bool> CancelDeferredManualAssignmentAsync(long taskId, CancellationToken ct = default);

    Task<TransportTaskServiceResult<ManualAssignTaskResponse>> DispatchDeferredAsync(
        DeferredManualAssignment request, CancellationToken ct);
}
