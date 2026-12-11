using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE;

public partial class SmartFleetDbContext
{
    public DbSet<SimulationDemoLayout> SimulationDemoLayouts => Set<SimulationDemoLayout>();
    public DbSet<SceneChangeRequest> SceneChangeRequests => Set<SceneChangeRequest>();
    public DbSet<SceneChangeControl> SceneChangeControls => Set<SceneChangeControl>();
    public DbSet<SceneChangeWorker> SceneChangeWorkers => Set<SceneChangeWorker>();
    private static void ConfigureSimulationDemo(ModelBuilder model)
    {
        model.Entity<SceneChangeRequest>(e => {
            e.ToTable("MapSwitchRequests"); e.HasKey(x => x.Id);
            e.Property(x => x.SourceKey).HasMaxLength(16); e.Property(x => x.TargetKey).HasMaxLength(16);
            e.Property(x => x.Kind).HasMaxLength(40).HasDefaultValue("MAP_SWITCH");
            e.Property(x => x.State).HasMaxLength(32).HasDefaultValue("REQUESTED");
            e.Property(x => x.Message).HasMaxLength(500).HasDefaultValue("Waiting for the simulation host.");
            e.Property(x => x.RequestedAt).HasDefaultValueSql("CURRENT_TIMESTAMP");
            e.Property(x => x.UpdatedAt).HasDefaultValueSql("CURRENT_TIMESTAMP");
            e.Property(x => x.Reason).HasMaxLength(500); e.Property(x => x.BackupSha256).HasMaxLength(64);
            e.HasOne<User>().WithMany().HasForeignKey(x => x.RequestedBy).OnDelete(DeleteBehavior.Restrict);
        });
        model.Entity<SceneChangeControl>(e => {
            e.ToTable("MapSwitchControl"); e.HasKey(x => x.Id); e.Property(x => x.Id).ValueGeneratedNever();
            e.Property(x => x.ActiveRequestId).IsConcurrencyToken();
            e.HasOne<SceneChangeRequest>().WithMany().HasForeignKey(x => x.ActiveRequestId).OnDelete(DeleteBehavior.Restrict);
        });
        model.Entity<SceneChangeWorker>(e => { e.ToTable("MapSwitchWorkers"); e.HasKey(x => x.HostId); });
        model.Entity<SimulationDemoLayout>(e => {
            e.ToTable("SimulationDemoLayouts"); e.HasKey(x => x.MapKey); e.Property(x => x.MapKey).HasMaxLength(16);
            e.Property(x => x.Revision).IsConcurrencyToken();
            e.HasOne<SceneChangeRequest>().WithMany().HasForeignKey(x => x.RequestId).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<User>().WithMany().HasForeignKey(x => x.UpdatedBy).OnDelete(DeleteBehavior.Restrict);
        });
    }
}
