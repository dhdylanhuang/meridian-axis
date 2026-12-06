import csv
import io
import unittest
from datetime import date
from decimal import Decimal

from price_only_baseline import COLUMNS, outperformed, replay
from price_only_panel import instant, panel


def example():
    days = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19",
            "2026-11-20", "2026-11-23"]
    observations = []
    for index, day in enumerate(days):
        for listing, unit, level in (("stock", "GBX", 2500 + index * 10),
                                      ("index_fund", "GBP", 100 if index < 5 else 103)):
            observations.append(dict(session=day, listing=listing, unit=unit,
                                     basis="gbp_compatible_total_return", level=str(level),
                                     source="synthetic", revision="1",
                                     available_at=day + "T18:00:00Z"))
    return dict(holding="stock", benchmark="index_fund", sessions=days,
                series={"stock": "GBX", "index_fund": "GBP"}, observations=observations)


class PanelTest(unittest.TestCase):
    def test_normalisation_and_label(self):
        rows = panel(example(), instant("2026-11-23T19:00:00Z"))
        self.assertEqual(rows[0][1], Decimal("25.00"))
        self.assertEqual(rows[-1][1], Decimal("25.50"))
        self.assertFalse(outperformed(rows[0][1:], rows[-1][1:]))
        stream = io.StringIO()
        writer = csv.writer(stream)
        writer.writerow(COLUMNS)
        writer.writerows(rows)
        stream.seek(0)
        result = replay(stream, date(2026, 11, 23))
        self.assertEqual(result["eligible_matured_pairs"], 1)
        self.assertEqual(result["outperformances"], 0)
        self.assertEqual(result["state"], "abstained")

    def test_later_withdrawal_preserves_issue_vintage(self):
        b = example()
        b["observations"].append(dict(b["observations"][-1], revision="2",
                                      available_at="2026-11-24T10:00:00Z", level=None))
        self.assertEqual(panel(b, instant("2026-11-23T19:00:00Z"))[-1][2], Decimal(103))
        self.assertIsNone(panel(b, instant("2026-11-24T11:00:00Z"))[-1][2])
        with self.assertRaises(ValueError):
            panel(dict(b, observations=b["observations"] + [dict(b["observations"][0], level="12")]),
                  instant("2026-11-24T11:00:00Z"))
