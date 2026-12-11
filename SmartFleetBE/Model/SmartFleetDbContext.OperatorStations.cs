using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE;

public partial class SmartFleetDbContext
{
    public DbSet<OperatorStationAssignment> OperatorStationAssignments => Set<OperatorStationAssignment>();

    private static void ConfigureOperatorStations(ModelBuilder model)
    {
        model.Entity<OperatorStationAssignment>(e => {
            e.ToTable("OperatorStationAssignments");
            e.HasKey(x => x.StationId);
            e.Property(x => x.Revision).IsConcurrencyToken();
            e.HasIndex(x => x.UserId);
            e.HasOne(x => x.Station).WithMany().HasForeignKey(x => x.StationId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne(x => x.User).WithMany().HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<User>().WithMany().HasForeignKey(x => x.AssignedBy).OnDelete(DeleteBehavior.Restrict);
        });
    }
}
