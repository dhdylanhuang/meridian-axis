import unittest
from datetime import date, timedelta

from price_only_walkforward import compare


def bundle():
    days = []
    day = date(2025, 1, 6)
    while len(days) < 140:
        if day.weekday() < 5:
            days.append(day)
        day += timedelta(days=1)
    observations = []
    for i, d in enumerate(days):
        for k, level in (("a", 120 - abs(i % 20 - 10)), ("b", 100)):
            observations.append(dict(session=str(d), listing=k, unit="GBP", source="fixture",
                                     basis="gbp_compatible_total_return", revision="1",
                                     available_at=f"{d}T18:30:00Z", level=str(level)))
    return days, dict(sessions=list(map(str, days)), holding="a", benchmark="b",
                      series={"a": "GBP", "b": "GBP"}, observations=observations)


class WalkForwardTest(unittest.TestCase):
    def test_maturity_weekly_fit_and_paired_metrics(self):
        days, evidence = bundle()
        result = compare(evidence, days[105], days[119])
        self.assertEqual(result["paired_count"], 10)
        self.assertEqual(result["issues"][0]["training_labels"], 81)
        self.assertEqual(result["issues"][4]["fit_session"], str(days[105]))
        self.assertEqual(result["issues"][5]["fit_session"], str(days[110]))
        self.assertEqual(result["issues"][-5]["outcome_state"], "pending")
        rows = result["issues"][:10]
        self.assertAlmostEqual(result["metrics"]["logistic"]["brier"],
                               sum((r["outcome"]-r["logistic_probability"])**2 for r in rows)/10)

    def test_delayed_price_cannot_change_previous_forecast(self):
        days, evidence = bundle()
        obs = evidence["observations"][2*105]
        old = compare(evidence, days[105], days[112])["issues"][0]
        evidence["observations"].append(dict(obs, revision="2", level="200",
                                              available_at=f"{days[106]}T19:01:00Z"))
        new = compare(evidence, days[105], days[112])["issues"][0]
        self.assertEqual(old["logistic_probability"], new["logistic_probability"])
        self.assertEqual(old["baseline_probability"], new["baseline_probability"])
        obs["available_at"] = f"{days[105]}T19:01:00Z"
        first = compare(evidence, days[105], days[112])["issues"][0]
        self.assertEqual(first["abstention"], "missing_feature_window")
        self.assertIsNone(first["baseline_probability"])
