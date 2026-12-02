"""Offline baseline checks on an explicitly scheduled synthetic grid."""

import io
import unittest
from datetime import date, timedelta

from price_only_baseline import outperformed, price, replay


def fixture(rows, issue_index):
    origin = date(2026, 1, 1)
    days = [origin + timedelta(days=i) for i in range(len(rows) * 2)]
    days = [day for day in days if day.weekday() < 5]
    csv_text = "session,holding_gbp,benchmark_gbp\n" + "".join(
        f"{day},{holding},{benchmark}\n"
        for day, (holding, benchmark) in zip(days, rows)
    )
    return replay(io.StringIO(csv_text), days[issue_index])


class BaselineTest(unittest.TestCase):
    def test_worked_grid_missing_endpoint_and_future(self):
        # Sixty-five scheduled labels through index 69. A missing interior
        # level excludes the two pairs where it is an endpoint. A constant
        # first interval ties, leaving 62 successes out of 63 eligible.
        rows = [(str(100 + i), "100") for i in range(72)]
        rows[5] = rows[0]
        rows[20] = ("", "100")
        result = fixture(rows, 69)
        self.assertEqual(result["scheduled_matured_pairs"], 65)
        self.assertEqual(result["eligible_matured_pairs"], 63)
        self.assertEqual(result["outperformances"], 62)
        self.assertAlmostEqual(float(result["probability"]), 62 / 63)
        rows[70:] = [("1", "999"), ("", "")]
        self.assertEqual(fixture(rows, 69), result)

    def test_abstentions_and_bounded_window(self):
        rows = [("100", "100")] * 300
        self.assertEqual(fixture(rows, 63)["reason"], "insufficient_matured_labels")
        self.assertEqual(fixture(rows, 299)["eligible_matured_pairs"], 252)
        rows[299] = ("100", "")
        result = fixture(rows, 299)
        self.assertIsNone(result["probability"])
        self.assertEqual(result["reason"], "missing_issue_level")

    def test_precision_and_invalid_levels(self):
        one = price("1")
        self.assertTrue(outperformed((one, one), (price("1." + "0" * 30 + "1"), one)))
        for level in ("NaN", "Infinity", "-1", "0", "abc"):
            with self.subTest(level=level), self.assertRaises(ValueError):
                price(level)
