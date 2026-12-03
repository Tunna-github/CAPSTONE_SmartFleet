using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using SmartFleetBE.Constants;
using SmartFleetBE.Services;

namespace SmartFleetBE.Controllers;

[ApiController, Route("api/v1/simulation/demo-layout")]
[Authorize(Roles = AppRoles.AdminOrWarehouseOperator + "," + AppRoles.MaintenanceTechnician)]
public sealed class SimulationDemoController(SimulationDemoService service, IConfiguration config) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> Read(CancellationToken ct) => Ok(await service.Read(ct));

    [HttpPost, Authorize(Roles = AppRoles.Admin)]
    public async Task<IActionResult> Write(DemoLayoutWrite request, CancellationToken ct)
    {
        try { return Accepted(await service.Request(request, int.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)!), ct)); }
        catch (ArgumentException ex) { return BadRequest(new { message = ex.Message }); }
        catch (InvalidOperationException ex) { return Conflict(new { message = ex.Message }); }
    }

    public sealed record RetryWrite(string Reason);
    [HttpPost("{id:guid}/retry"), Authorize(Roles = AppRoles.Admin)]
    public async Task<IActionResult> Retry(Guid id, RetryWrite request, CancellationToken ct)
    {
        try { await service.Retry(id, request.Reason, int.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)!), ct); return Accepted(); }
        catch (ArgumentException ex) { return BadRequest(new { message = ex.Message }); }
        catch (InvalidOperationException ex) { return Conflict(new { message = ex.Message }); }
    }

    [AllowAnonymous, HttpPost("bridge/{id:guid}/{stage}")]
    public async Task<IActionResult> Bridge(Guid id, string stage, CancellationToken ct)
    {
        if (!SimulationScene.ValidBridgeKey(config, Request.Headers["X-Simulation-Key"].ToString())) return Unauthorized();
        try {
            if (stage == "stopped") await service.ConfirmStopped(id, ct);
            else if (stage == "complete") await service.Complete(id, ct);
            else return NotFound();
            return Ok(new { verified = true });
        }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (ArgumentException ex) { return BadRequest(new { message = ex.Message }); }
        catch (InvalidOperationException ex) { return Conflict(new { message = ex.Message }); }
    }
}
