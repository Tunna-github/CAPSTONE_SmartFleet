using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using SmartFleetBE.Constants;
using SmartFleetBE.Services;

namespace SmartFleetBE.Controllers;

[ApiController, Authorize, Route("api/v1/operator-stations")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class OperatorStationsController(OperatorStationService service, FleetRealtimePublisher realtime) : ControllerBase
{
    private int Actor => int.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)!);

    [HttpGet("me")]
    public async Task<IActionResult> Mine(CancellationToken ct) => Ok(await service.ListAsync(Actor, ct));

    [HttpGet, Authorize(Roles = AppRoles.Admin)]
    public async Task<IActionResult> List(CancellationToken ct) => Ok(await service.ListAsync(null, ct));

    [HttpPut("{stationId:int}"), Authorize(Roles = AppRoles.Admin)]
    public Task<IActionResult> Assign(int stationId, StationOperatorRequest request, CancellationToken ct) => Change(async () => {
        await service.AssignAsync(stationId, request, Actor, ct); return new { message = "Station responsibility updated." };
    }, ct);

    [HttpPost("provision"), Authorize(Roles = AppRoles.Admin)]
    public Task<IActionResult> Provision(ProvisionStationOperatorsRequest request, CancellationToken ct) =>
        Change(() => service.ProvisionAsync(request.WarehouseId, Actor, ct), ct);

    private async Task<IActionResult> Change(Func<Task<object>> action, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        try {
            var result = await action();
            // A committed change must not look failed if a realtime client disconnected.
            try { await realtime.StationAssignmentsChangedAsync(ct); } catch (Exception) when (!ct.IsCancellationRequested) { }
            return Ok(result);
        }
        catch (ArgumentException ex) { return BadRequest(new { message = ex.Message }); }
        catch (KeyNotFoundException ex) { return NotFound(new { message = ex.Message }); }
        catch (InvalidOperationException ex) { return Conflict(new { message = ex.Message }); }
        catch (Exception ex) when (MissionExecutionService.IsConflict(ex)) {
            return Conflict(new { message = "Station responsibility changed concurrently. Refresh before retrying." });
        }
    }
}
