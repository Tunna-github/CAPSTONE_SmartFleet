using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE.Controllers;

[ApiController, Authorize]
[Route("api/v1/notifications")]
public sealed class NotificationsController(SmartFleetDbContext db, IConfiguration configuration) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> List(CancellationToken ct)
    {
        if (!int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId)) return Unauthorized();
        return Ok(await RecentNotices(Recipients(userId), ct));
    }

    [HttpGet("inbox")]
    public async Task<IActionResult> Inbox([FromQuery] bool unreadOnly, CancellationToken ct)
    {
        if (!int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId)) return Unauthorized();
        var recipients = Recipients(userId);
        var unread = recipients.Where(r => !r.IsRead);
        var items = await RecentNotices(unreadOnly ? unread : recipients, ct);
        return Ok(new
        {
            Items = items,
            UnreadCount = await unread.CountAsync(ct),
            TestEnabled
        });
    }

    [HttpPost("test")]
    public async Task<IActionResult> SendTest(CancellationToken ct)
    {
        if (!TestEnabled) return NotFound();
        if (!int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId)) return Unauthorized();

        var notice = new Notification
        {
            NotificationCategory = "SYSTEM_ALERT",
            Title = "Test notification",
            Message = "Your SmartFleet inbox is receiving notifications. Mark this message as read to check the unread badge.",
            Severity = "INFO",
            CreatedAt = DateTime.UtcNow,
            NotificationRecipients = { new NotificationRecipient { UserId = userId } }
        };
        db.Notifications.Add(notice);
        await db.SaveChangesAsync(ct);
        return Ok(new { notice.NotificationId });
    }

    [HttpPost("read-all")]
    public async Task<IActionResult> MarkAllRead(CancellationToken ct)
    {
        if (!int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId)) return Unauthorized();
        var now = DateTime.UtcNow;
        await Recipients(userId).Where(r => !r.IsRead).ExecuteUpdateAsync(setters => setters
            .SetProperty(r => r.IsRead, true)
            .SetProperty(r => r.ReadAt, now), ct);
        return NoContent();
    }

    [HttpPost("{notificationId:long}/read")]
    public async Task<IActionResult> MarkRead(long notificationId, CancellationToken ct)
    {
        if (!int.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var userId)) return Unauthorized();
        var recipient = Recipients(userId).Where(r => r.NotificationId == notificationId);
        var now = DateTime.UtcNow;
        var updated = await recipient.Where(r => !r.IsRead).ExecuteUpdateAsync(setters => setters
            .SetProperty(r => r.IsRead, true)
            .SetProperty(r => r.ReadAt, now), ct);
        return updated > 0 || await recipient.AnyAsync(ct) ? NoContent() : NotFound();
    }

    private bool TestEnabled => configuration.GetValue<bool>("Notifications:EnableTest");

    private IQueryable<NotificationRecipient> Recipients(int userId) =>
        db.NotificationRecipients.AsNoTracking().Where(r => r.UserId == userId);

    private static Task<List<Notice>> RecentNotices(IQueryable<NotificationRecipient> recipients, CancellationToken ct) =>
        recipients.OrderByDescending(r => r.Notification.CreatedAt).ThenByDescending(r => r.NotificationId)
            .Take(100).Select(r => new Notice(r.NotificationId, r.IsRead, r.ReadAt, r.Notification.Title,
                r.Notification.Message, r.Notification.Severity, r.Notification.CreatedAt,
                r.Notification.RelatedMissionId)).ToListAsync(ct);

    private sealed record Notice(long NotificationId, bool IsRead, DateTime? ReadAt, string Title,
        string Message, string Severity, DateTime CreatedAt, long? RelatedMissionId);
}
