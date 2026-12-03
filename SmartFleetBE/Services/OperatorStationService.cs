using System.Data;
using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Constants;
using SmartFleetBE.Model;

namespace SmartFleetBE.Services;

public sealed record StationOperatorRequest(int UserId, bool CanPickup, bool CanDelivery,
    bool IsActive, int ExpectedRevision, string Reason);
public sealed record ProvisionStationOperatorsRequest(int WarehouseId);
public sealed record StationOperatorCredential(int StationId, string StationName, int? ArucoId,
    string Username, string Password);

public sealed class OperatorStationService(SmartFleetDbContext db, IConfiguration? config = null)
{
    // Evaluated from the database, never from browser-supplied QR codes or cached JWT roles.
    public static IQueryable<OperatorStationAssignment> Effective(SmartFleetDbContext db, int userId) =>
        db.OperatorStationAssignments.Where(a => a.UserId == userId && a.IsActive && a.User.IsActive &&
            a.User.UserRoles.Any(r => r.Role.RoleName == AppRoles.WarehouseOperator) &&
            (a.Station.StationType == "PICKUP" || a.Station.StationType == "DELIVERY" || a.Station.StationType == "TRANSFER") &&
            a.Station.IsActive && a.Station.Zone.IsActive && a.Station.Zone.Warehouse.IsActive);

    public static Task<bool> CanVerifyAsync(SmartFleetDbContext db, int userId, int? stationId,
        int warehouseId, string stage, CancellationToken ct) => stationId == null
        ? Task.FromResult(false)
        : Effective(db, userId).AnyAsync(a => a.StationId == stationId &&
            a.Station.Zone.WarehouseId == warehouseId &&
            (stage == "PICKUP" ? a.CanPickup && (a.Station.StationType == "PICKUP" || a.Station.StationType == "TRANSFER") :
                stage == "DELIVERY" && a.CanDelivery && (a.Station.StationType == "DELIVERY" || a.Station.StationType == "TRANSFER")), ct);

    public async Task<object> ListAsync(int? userId, CancellationToken ct)
    {
        var query = userId.HasValue ? Effective(db, userId.Value) : db.OperatorStationAssignments.AsQueryable();
        return await query.AsNoTracking().OrderBy(a => a.Station.Zone.WarehouseId).ThenBy(a => a.Station.StationCode)
            .Select(a => new { a.StationId, a.UserId, a.User.Username, a.User.FullName,
                UserActive = a.User.IsActive, a.CanPickup, a.CanDelivery, a.IsActive, a.Revision,
                a.UpdatedAt, a.Station.Zone.WarehouseId, WarehouseName = a.Station.Zone.Warehouse.WarehouseName,
                StationName = a.Station.StationName, StationCode = a.Station.StationCode,
                StationType = a.Station.StationType, StationActive = a.Station.IsActive,
                ArucoId = a.Station.Checkpoint == null ? (int?)null : a.Station.Checkpoint.ArucoId }).ToListAsync(ct);
    }

    public async Task AssignAsync(int stationId, StationOperatorRequest request, int actor, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request.Reason) || request.Reason.Length > 400 ||
            request.ExpectedRevision < 0 || request.IsActive && !request.CanPickup && !request.CanDelivery)
            throw new ArgumentException("A reason, expected revision and at least one active transfer permission are required.");
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var station = await db.Stations.Include(s => s.Zone).ThenInclude(z => z.Warehouse)
            .SingleOrDefaultAsync(s => s.StationId == stationId, ct) ?? throw new KeyNotFoundException("Station not found.");
        if (request.IsActive && (!station.IsActive || !station.Zone.IsActive || !station.Zone.Warehouse.IsActive ||
            station.StationType is not ("PICKUP" or "DELIVERY" or "TRANSFER")))
            throw new ArgumentException("Assign only active goods-transfer stations.");
        if (request.IsActive && (request.CanPickup && station.StationType == "DELIVERY" || request.CanDelivery && station.StationType == "PICKUP"))
            throw new ArgumentException("Transfer permissions must match the station's pickup/delivery capability.");
        if (!await db.Users.AnyAsync(u => u.UserId == request.UserId && u.IsActive &&
            u.UserRoles.Any(r => r.Role.RoleName == AppRoles.WarehouseOperator), ct))
            throw new ArgumentException("Select an active Warehouse Operator account.");
        var row = await db.OperatorStationAssignments.SingleOrDefaultAsync(a => a.StationId == stationId, ct);
        if ((row?.Revision ?? 0) != request.ExpectedRevision)
            throw new InvalidOperationException("Station responsibility changed. Refresh before assigning again.");
        if (row == null) db.OperatorStationAssignments.Add(row = new() { StationId = stationId, Revision = 0 });
        var before = new { row.UserId, row.CanPickup, row.CanDelivery, row.IsActive, row.Revision };
        row.UserId = request.UserId; row.CanPickup = request.CanPickup; row.CanDelivery = request.CanDelivery;
        row.IsActive = request.IsActive; row.Revision++; row.AssignedBy = actor; row.UpdatedAt = DateTime.UtcNow;
        Audit(actor, stationId, "ASSIGN_STATION_OPERATOR",
            $"Before user={before.UserId}, pickup={before.CanPickup}, delivery={before.CanDelivery}, active={before.IsActive}, revision={before.Revision}; " +
            $"After user={row.UserId}, pickup={row.CanPickup}, delivery={row.CanDelivery}, active={row.IsActive}, revision={row.Revision}; reason={request.Reason.Trim()}");
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct);
    }

    public async Task<object> ProvisionAsync(int warehouseId, int actor, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        if (!await db.Warehouses.AnyAsync(w => w.WarehouseId == warehouseId && w.IsActive, ct))
            throw new ArgumentException("Select an active warehouse.");
        // Friendly map numbers are explicit: in the shared deployment Map 1 is
        // warehouse 2 and Map 2 is warehouse 1. Never invert them from the ID.
        var mapNumber = config?.GetValue<int?>($"OperatorStations:MapNumbers:{warehouseId}") ?? warehouseId;
        if (mapNumber < 1) throw new InvalidOperationException("Configure a positive map number for this warehouse.");
        var roleId = await db.Roles.Where(r => r.RoleName == AppRoles.WarehouseOperator).Select(r => r.RoleId).SingleAsync(ct);
        var stations = await db.Stations.Include(s => s.Checkpoint).Where(s => s.Zone.WarehouseId == warehouseId &&
            s.IsActive && s.Zone.IsActive && s.Checkpoint != null && s.Checkpoint.WarehouseId == warehouseId &&
            (s.StationType == "PICKUP" || s.StationType == "DELIVERY" || s.StationType == "TRANSFER"))
            .OrderBy(s => s.StationId).ToListAsync(ct);
        var assigned = await db.OperatorStationAssignments.Where(a => a.Station.Zone.WarehouseId == warehouseId)
            .Select(a => a.StationId).ToListAsync(ct);
        var created = new List<StationOperatorCredential>();
        foreach (var s in stations.Where(s => !assigned.Contains(s.StationId)))
        {
            var username = $"operatorQR{s.Checkpoint!.ArucoId}map{mapNumber}";
            if (await db.Users.AnyAsync(u => u.Username.ToUpper() == username.ToUpper() ||
                u.Email.ToUpper() == (username + "@smartfleet.invalid").ToUpper(), ct))
                throw new InvalidOperationException($"Account {username} already exists without this assignment. Assign it explicitly; no account was overwritten.");
            var password = "12345678";
            var user = new User { Username = username, Email = username + "@smartfleet.invalid",
                FullName = $"Operator {s.StationName}", PasswordHash = BCrypt.Net.BCrypt.HashPassword(password),
                IsActive = true, CreatedAt = DateTime.UtcNow };
            user.UserRoles.Add(new() { RoleId = roleId });
            db.Users.Add(user);
            db.OperatorStationAssignments.Add(new() { StationId = s.StationId, User = user,
                CanPickup = s.StationType is "PICKUP" or "TRANSFER", CanDelivery = s.StationType is "DELIVERY" or "TRANSFER",
                AssignedBy = actor, UpdatedAt = DateTime.UtcNow });
            Audit(actor, s.StationId, "PROVISION_STATION_OPERATOR", $"Created separate Operator account {username}; warehouse={warehouseId}. Password omitted.");
            created.Add(new(s.StationId, s.StationName, s.Checkpoint.ArucoId, username, password));
        }
        await db.SaveChangesAsync(ct); await tx.CommitAsync(ct);
        return new { warehouseId, created, existingStationCount = assigned.Count,
            message = "Save newly created passwords privately now. Repeating this action preserves existing users and does not reveal or reset their passwords." };
    }

    private void Audit(int actor, int station, string action, string description) => db.SystemAuditLogs.Add(new() {
        UserId = actor, ActionCategory = "STATION_AUTHORIZATION", ActionName = action,
        EntityType = "Station", EntityId = station.ToString(), Description = description, CreatedAt = DateTime.UtcNow });
}
