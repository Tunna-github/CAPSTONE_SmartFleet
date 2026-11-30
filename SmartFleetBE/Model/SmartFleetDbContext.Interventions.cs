using Microsoft.EntityFrameworkCore;
using SmartFleetBE.Model;

namespace SmartFleetBE;

public partial class SmartFleetDbContext
{
    public DbSet<TaskIntervention> TaskInterventions => Set<TaskIntervention>();
    public DbSet<DeferredManualAssignment> DeferredManualAssignments => Set<DeferredManualAssignment>();

    partial void OnModelCreatingPartial(ModelBuilder modelBuilder)
    {
        ConfigureExecution(modelBuilder);
        ConfigureCatalog(modelBuilder);
        ConfigureOperatorStations(modelBuilder);
        ConfigureSimulationDemo(modelBuilder);
        ConfigureEnergy(modelBuilder);
        modelBuilder.Entity<TaskIntervention>(e =>
        {
            e.ToTable("TaskInterventions");
            e.HasKey(x => x.TaskId);
            e.Property(x => x.State).HasMaxLength(40);
            e.Property(x => x.CommandId).HasMaxLength(36);
            e.HasOne<TransportTask>().WithOne().HasForeignKey<TaskIntervention>(x => x.TaskId);
        });
    }
}
