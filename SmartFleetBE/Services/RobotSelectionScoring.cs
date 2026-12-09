using System.Globalization;

namespace SmartFleetBE.Services;

internal static class RobotSelectionScoring
{
    internal sealed record Candidate(int RobotId, decimal CurrentBattery, double? PickupMeters,
        bool BatteryFresh, double? PredictedBattery, double? EtaSeconds, string? TimeBasis, decimal? TieBreakBattery = null);
    internal sealed record Ranked(Candidate Candidate, double? Score, double? DistanceScore,
        double? BatteryScore, double? TimeScore);
    internal sealed record Ranking(string Mode, string Reason, IReadOnlyList<Ranked> Candidates);
    internal sealed record Weights(double Distance, double Battery, double Time);

    internal const string Full = "FULL_WEIGHTED";
    internal const string Fallback = "DISTANCE_BATTERY_FALLBACK";
    internal const string Legacy = "LEGACY_BATTERY_FIRST";
    private const string Config = "AutoDispatch:WeightedSelection:";

    internal static bool TryWeights(IConfiguration config, out Weights full, out Weights fallback)
    {
        full = new(Read("DistanceWeight", .40), Read("BatteryWeight", .35), Read("TimeWeight", .25));
        fallback = new(Read("FallbackDistanceWeight", .60), Read("FallbackBatteryWeight", .40), 0);
        return Valid(full) && Valid(fallback);

        double Read(string key, double defaultValue) => config[Config + key] is not { } raw ? defaultValue :
            double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var weight) ? weight : double.NaN;
    }

    private static bool Valid(Weights w) => double.IsFinite(w.Distance) && double.IsFinite(w.Battery) &&
        double.IsFinite(w.Time) && w.Distance >= 0 && w.Battery >= 0 && w.Time >= 0 &&
        Math.Max(w.Distance, Math.Max(w.Battery, w.Time)) > 0;

    private static bool Nonnegative(double? v) => v is double n && double.IsFinite(n) && n >= 0;
    private static bool Percent(double? v) => Nonnegative(v) && v <= 100;

    internal static Ranking Rank(IReadOnlyList<Candidate> candidates, Weights full, Weights fallback)
    {
        var comparable = candidates.Count > 0 && candidates.All(c => Nonnegative(c.PickupMeters) &&
            c.BatteryFresh && c.CurrentBattery is >= 0 and <= 100);
        if (!comparable || !Valid(full) || !Valid(fallback))
            return new(Legacy, "Comparable pickup distances and fresh battery samples are unavailable, or weights are invalid.",
                Order(candidates.Select(c => new Ranked(c, null, null, null, null))));

        var fullMetrics = candidates.All(c => Percent(c.PredictedBattery) && Nonnegative(c.EtaSeconds) &&
            c.TimeBasis is "SIMULATION_SECONDS" or "WALL_SECONDS") &&
            candidates.Select(c => c.TimeBasis).Distinct().Count() == 1;
        var weights = fullMetrics ? full : fallback;
        var scale = Math.Max(weights.Distance, Math.Max(weights.Battery, weights.Time));
        var distanceWeight = weights.Distance / scale;
        var batteryWeight = weights.Battery / scale;
        var timeWeight = weights.Time / scale;
        var total = distanceWeight + batteryWeight + timeWeight;

        var distance = Range(candidates.Select(c => c.PickupMeters!.Value));
        var battery = Range(candidates.Select(Battery));
        var time = fullMetrics ? Range(candidates.Select(c => c.EtaSeconds!.Value)) : default;
        var ranked = candidates.Select(c =>
        {
            var d = Normalize(c.PickupMeters!.Value, distance, inverse: true);
            var b = Normalize(Battery(c), battery);
            double? t = fullMetrics ? Normalize(c.EtaSeconds!.Value, time, inverse: true) : null;
            return new Ranked(c, (distanceWeight * d + batteryWeight * b + timeWeight * (t ?? 0)) / total, d, b, t);
        });
        return new(fullMetrics ? Full : Fallback,
            fullMetrics ? "Comparable calibrated energy and ETA."
                : "Calibrated prediction or comparable ETA unavailable; uses fresh current battery.", Order(ranked));

        double Battery(Candidate c) => fullMetrics ? c.PredictedBattery!.Value : (double)c.CurrentBattery;
    }

    private static IReadOnlyList<Ranked> Order(IEnumerable<Ranked> candidates) => candidates
        .OrderByDescending(c => c.Score).ThenByDescending(c => c.Candidate.TieBreakBattery ?? c.Candidate.CurrentBattery)
        .ThenBy(c => c.Candidate.RobotId).ToArray();

    private static (double Min, double Max) Range(IEnumerable<double> values)
    {
        var list = values.ToArray();
        return (list.Min(), list.Max());
    }

    private static double Normalize(double value, (double Min, double Max) range, bool inverse = false) =>
        range.Min == range.Max ? .5 :
        (inverse ? range.Max - value : value - range.Min) / (range.Max - range.Min);
}
