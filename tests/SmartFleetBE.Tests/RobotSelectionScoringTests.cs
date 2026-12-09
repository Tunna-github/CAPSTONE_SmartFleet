using Microsoft.Extensions.Configuration;
using SmartFleetBE.Services;
using static SmartFleetBE.Services.RobotSelectionScoring;

namespace SmartFleetBE.Tests;

public sealed class RobotSelectionScoringTests
{
    private static readonly Weights FullWeights = new(.4, .35, .25);
    private static readonly Weights FallbackWeights = new(.6, .4, 0);

    [Fact]
    public void DistanceAndEtaCanBeatHigherBattery()
    {
        var result = Rank([new(1, 90, 2, true, 85, 160, "SIMULATION_SECONDS"),
            new(2, 85, .8, true, 82, 100, "SIMULATION_SECONDS")], FullWeights, FallbackWeights);
        Assert.Equal(Full, result.Mode);
        Assert.Equal(2, result.Candidates[0].Candidate.RobotId);
        Assert.Equal(.65, result.Candidates[0].Score!.Value, 8);
    }

    [Fact]
    public void FartherCandidateCanWinWhenPredictionAndEtaBothFavorIt()
    {
        var result = Rank([new(9, 90, 2, true, 86, 60, "WALL_SECONDS"),
            new(2, 85, 0, true, 62, 190, "WALL_SECONDS")], FullWeights, FallbackWeights);
        Assert.Equal(9, result.Candidates[0].Candidate.RobotId);
        Assert.Equal(.60, result.Candidates[0].Score!.Value, 8);
    }

    [Theory]
    [InlineData(null, "WALL_SECONDS")]
    [InlineData(double.NaN, "WALL_SECONDS")]
    [InlineData(double.PositiveInfinity, "WALL_SECONDS")]
    [InlineData(-1d, "WALL_SECONDS")]
    [InlineData(90d, "SIMULATION_SECONDS")]
    public void MissingInvalidOrIncompatibleEtaUsesOneFallbackMode(double? eta, string basis)
    {
        var result = Rank([new(1, 90, 2, true, 85, 100, "WALL_SECONDS"),
            new(2, 85, 0, true, 80, eta, basis)], FullWeights, FallbackWeights);
        Assert.Equal(Fallback, result.Mode);
        Assert.Equal(2, result.Candidates[0].Candidate.RobotId);
        Assert.All(result.Candidates, candidate => Assert.Null(candidate.TimeScore));
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData(-1d, true)]
    [InlineData(double.NaN, true)]
    [InlineData(0d, false)]
    public void MissingDistanceOrStaleBatteryUsesLegacyOrder(double? meters, bool fresh)
    {
        var result = Rank([new(1, 90, 2, true, 85, 100, "WALL_SECONDS"),
            new(2, 85, meters, fresh, 80, 70, "WALL_SECONDS")], FullWeights, FallbackWeights);
        Assert.Equal(Legacy, result.Mode);
        Assert.Equal(1, result.Candidates[0].Candidate.RobotId);
        Assert.All(result.Candidates, candidate => Assert.Null(candidate.Score));
    }

    [Fact]
    public void EqualMetricsAreNeutralAndTiesUseActualBatteryAndRobotId()
    {
        var candidate = new Candidate(17, 90, 0, true, 80, 100, "WALL_SECONDS", 95);
        var result = Rank([candidate with { RobotId = 5, TieBreakBattery = 85 }, candidate,
            candidate with { RobotId = 8 }], FullWeights, FallbackWeights);
        Assert.Equal(new[] { 8, 17, 5 }, result.Candidates.Select(r => r.Candidate.RobotId));
        Assert.All(result.Candidates, r => Assert.Equal(.5, r.Score!.Value, 10));
        Assert.Equal(.5, Rank([candidate], FullWeights, FallbackWeights).Candidates[0].Score);
        Assert.Empty(Rank([], FullWeights, FallbackWeights).Candidates);
    }

    [Theory]
    [InlineData("-1")]
    [InlineData("NaN")]
    [InlineData("Infinity")]
    [InlineData("invalid")]
    public void InvalidConfiguredWeightsAreRejected(string value)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AutoDispatch:WeightedSelection:FallbackDistanceWeight"] = value,
        }).Build();
        Assert.False(TryWeights(config, out _, out _));
    }

    [Fact]
    public void AnAllZeroSetIsInvalid()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["AutoDispatch:WeightedSelection:DistanceWeight"] = "0",
            ["AutoDispatch:WeightedSelection:BatteryWeight"] = "0",
            ["AutoDispatch:WeightedSelection:TimeWeight"] = "0",
        }).Build();
        Assert.False(TryWeights(config, out _, out _));
    }
}
