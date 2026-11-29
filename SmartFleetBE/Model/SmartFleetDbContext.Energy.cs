using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE;

public partial class SmartFleetDbContext
{
    public DbSet<RobotEnergyState> RobotEnergyStates => Set<RobotEnergyState>();
    public DbSet<MissionEnergyEstimate> MissionEnergyEstimates => Set<MissionEnergyEstimate>();
    public DbSet<SimulationRechargeRequest> SimulationRechargeRequests => Set<SimulationRechargeRequest>();
    private static void ConfigureEnergy(ModelBuilder model)
    {
        model.Entity<RobotEnergyState>(e => {
            e.ToTable("RobotEnergyStates"); e.HasKey(x => x.RobotId); e.Property(x => x.RobotId).ValueGeneratedNever();
            e.Property(x => x.Source).HasMaxLength(24); e.Property(x => x.ProfileRevision).IsConcurrencyToken();
            e.HasOne<Robot>().WithOne().HasForeignKey<RobotEnergyState>(x => x.RobotId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<User>().WithMany().HasForeignKey(x => x.UpdatedBy).OnDelete(DeleteBehavior.Restrict);
        });
        model.Entity<MissionEnergyEstimate>(e => {
            e.ToTable("MissionEnergyEstimates"); e.HasKey(x => x.MissionId); e.Property(x => x.MissionId).ValueGeneratedNever();
            e.HasOne<Mission>().WithOne().HasForeignKey<MissionEnergyEstimate>(x => x.MissionId).OnDelete(DeleteBehavior.Restrict);
        });
        model.Entity<SimulationRechargeRequest>(e => {
            e.ToTable("SimulationRechargeRequests"); e.HasKey(x=>x.Id);e.Property(x=>x.RequestHash).HasMaxLength(64);
            e.HasOne<Robot>().WithMany().HasForeignKey(x=>x.RobotId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<User>().WithMany().HasForeignKey(x=>x.RequestedBy).OnDelete(DeleteBehavior.Restrict);
        });
    }
}
