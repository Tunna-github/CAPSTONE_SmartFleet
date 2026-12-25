using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using MQTTnet;
using MQTTnet.Protocol;

namespace SmartFleetBE.Services;

// Application ACKs are emitted only after mission progress commits to PostgreSQL.
public sealed class QrDemoProgressWorker(IServiceScopeFactory scopes, IConfiguration configuration,
    QrDemoRouteService routes, MqttService publisher, FleetRealtimePublisher realtime,
    ILogger<QrDemoProgressWorker> logger) : BackgroundService
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { PropertyNameCaseInsensitive = true };

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var client = new MqttClientFactory().CreateMqttClient();
        client.ApplicationMessageReceivedAsync += async args =>
        {
            try
            {
                if (args.ApplicationMessage.Payload.Length > 4096) return;
                var parts = args.ApplicationMessage.Topic.Split('/');
                if (parts.Length != 4 || parts[0] != "smartfleet" || parts[1] != "robot" || parts[3] != "qr-progress") return;
                var report = JsonSerializer.Deserialize<QrDemoRouteService.RouteProgressReport>(args.ApplicationMessage.ConvertPayloadToString(), Options);
                if (report == null || string.IsNullOrWhiteSpace(report.EventId) || report.EventId.Length > 100) return;
                using var scope = scopes.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<SmartFleetDbContext>();
                var robot=await db.Robots.Where(r=>r.RobotCode==parts[2] && r.IsActive)
                    .Select(r=>new {r.RobotType,r.WarehouseId,r.OperationalStatus}).SingleOrDefaultAsync(stoppingToken);
                if(robot==null) return;
                var robotType=robot.RobotType;
                if (!routes.SupportsWarehouse(robot.WarehouseId))
                {
                    // Never send the Map 2 marker graph to the Map 1 JetRacer,
                    // or let a late report populate the new world's QR cache.
                    await publisher.PublishAsync($"smartfleet/robot/{parts[2]}/qr-progress-ack",
                        JsonSerializer.Serialize(new { eventId=report.EventId, missionId=report.MissionId,
                            accepted=false, reason="Robot warehouse is not the active map. Remain stopped until its map is selected." },Options),stoppingToken);
                    return;
                }
                if (report.Event == "LOCALIZATION_CONFIG")
                {
                    var recovery = report.Recovery;
                    var released = robotType == "PHYSICAL" && recovery != null &&
                        await scope.ServiceProvider.GetRequiredService<TaskInterventionService>()
                            .CanReleasePhysicalJournalAsync(parts[2], recovery.TaskId, recovery.AssignmentId,
                                recovery.MissionId, stoppingToken);
                    if (released) routes.RequireFreshLocalization(parts[2]);
                    var chargingStations = robotType != "SIMULATION" ? null : await db.StationCheckpoints
                        .Where(p => p.WarehouseId == robot.WarehouseId &&
                            p.Station.IsActive && p.Station.Zone.IsActive && p.Station.Zone.Warehouse.IsActive &&
                            (p.Station.StationType == "WAITING" || p.Station.StationType == "CHARGING"))
                        .Select(p => new { p.ArucoId, p.Station.StationType })
                        .ToDictionaryAsync(p => p.ArucoId, p => p.StationType, stoppingToken);
                    await publisher.PublishAsync($"smartfleet/robot/{parts[2]}/localization-map",
                        JsonSerializer.Serialize(new { eventId = report.EventId, serverTimeUtc = DateTime.UtcNow,
                            lineDemoAllowed = robotType=="PHYSICAL" && PhysicalLineDemoPolicy.Allows(configuration,parts[2]),
                            map = routes.GetLocalizationMap(chargingStations), recoveredJournal = released ? recovery : null }, Options), stoppingToken);
                    return;
                }
                var tracksLocalization = report.Event is "READY" or "LOCALIZATION_LOST" or "CHARGE_WAYPOINT";
                var previous = tracksLocalization ? routes.GetRobotLocalizations().GetValueOrDefault(parts[2]) : null;
                ProgressDecision result;
                if(report.LocalizationSource==PhysicalLineDemoPolicy.Source &&
                    (robotType!="PHYSICAL" || !PhysicalLineDemoPolicy.Allows(configuration,parts[2])))
                    result=new(false,"Line demo reports require an explicitly enabled registered PHYSICAL robot.");
                else if (report.Event is "CHARGE_WAYPOINT" or "CHARGE_DOCK_STATUS" or "CHARGE_FAILED" or "CHARGE_STOPPED")
                    result = await scope.ServiceProvider.GetRequiredService<ChargingService>().Progress(parts[2], report, stoppingToken);
                else if (report.Event is "WAYPOINT_REACHED" or "VERIFICATION_STATUS" or "ROUTE_REVIEW")
                    result = await scope.ServiceProvider.GetRequiredService<MissionExecutionService>().ProgressAsync(parts[2], report, stoppingToken);
                else
                {
                    var localization = routes.ReceiveProgress(parts[2], report);
                    result = new(localization.Accepted, localization.Reason);
                }
                var canChargeInPlace = report.Event == "READY" && result.Accepted && robotType == "SIMULATION"
                    && robot.OperationalStatus is "AVAILABLE" or "CHARGING";
                var ack = publisher.PublishAsync($"smartfleet/robot/{parts[2]}/qr-progress-ack", JsonSerializer.Serialize(new
                { eventId = report.EventId, missionId = report.MissionId, accepted = result.Accepted,
                    reason = result.Reason, action = result.Action, route = result.Route, canChargeInPlace }, Options), stoppingToken);
                try
                {
                    if (result.CheckpointAdvanced && report.MapRevision is int acceptedRevision)
                    {
                        await realtime.RobotCheckpointUpdatedAsync(parts[2], report.ArucoId,
                            acceptedRevision, DateTime.UtcNow, stoppingToken);
                    }
                    else if (result.Accepted && tracksLocalization)
                    {
                        var current = routes.GetRobotLocalizations().GetValueOrDefault(parts[2]);
                        if (report.Event == "LOCALIZATION_LOST" || current?.ArucoId != previous?.ArucoId || current?.MapRevision != previous?.MapRevision)
                            await realtime.RobotCheckpointUpdatedAsync(parts[2], current?.ArucoId,
                                current?.MapRevision ?? routes.CurrentMapRevision, current?.ReceivedAtUtc ?? DateTime.UtcNow, stoppingToken);
                    }
                    if (result.NotifyWorkspace)
                        await realtime.MissionProgressUpdatedAsync(report.MissionId, stoppingToken);
                    if (result.Accepted && report.Event == "CHARGE_FAILED")
                        await realtime.NotificationsChangedAsync(stoppingToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                { logger.LogWarning(ex, "Progress accepted; realtime broadcast failed"); }
                finally { await ack; }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
            catch (Exception ex) { logger.LogError(ex, "QR progress failed; robot will remain stopped and retry the same event"); }
        };
        var options = MqttService.CreateOptions(configuration, $"SmartFleetBE-qr-progress-{Guid.NewGuid():N}");
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!client.IsConnected)
                {
                    await client.ConnectAsync(options, stoppingToken);
                    var result = await client.SubscribeAsync(new MqttClientSubscribeOptionsBuilder()
                        .WithTopicFilter(f => f.WithTopic("smartfleet/robot/+/qr-progress")
                            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)).Build(), stoppingToken);
                    if (result.Items.Any(x => (int)x.ResultCode >= 128)) throw new IOException("QR subscription rejected");
                    logger.LogInformation("Persistent mission progress subscriber ready");
                }
                await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "QR progress worker reconnecting");
                if (client.IsConnected) try { await client.DisconnectAsync(); } catch (Exception) { }
                try { await Task.Delay(TimeSpan.FromSeconds(3), stoppingToken); }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            }
        }
    }
}
