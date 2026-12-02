"""Replay the five-session outperformance base rate on a supplied common session grid.

Input must include one row for every scheduled common session, including blank
prices. Each nonblank price must be a qualified GBP total-return level. The
caller supplies the calendar, level provenance and as-of source revision.
"""

import argparse
import csv
import json
from collections import deque
from datetime import date
from decimal import Decimal, InvalidOperation, localcontext
from pathlib import Path

COLUMNS = ["session", "holding_gbp", "benchmark_gbp"]
HORIZON = 5
LOOKBACK = 252
MINIMUM_LABELS = 60


def session_date(value):
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("expected YYYY-MM-DD")
    return parsed


def price(value):
    if value == "":
        return None
    try:
        parsed = Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("invalid decimal level") from exc
    if not parsed.is_finite() or parsed <= 0:
        raise ValueError("expected positive finite level or empty field")
    return parsed


def outperformed(start, end):
    # Products of finite decimals are exact with sufficient significant digits.
    with localcontext() as ctx:
        ctx.prec = max(len(x.as_tuple().digits) for x in (*start, *end)) * 2
        return end[0] * start[1] > end[1] * start[0]


def replay(stream, issue):
    reader = csv.reader(stream, strict=True)
    if next(reader, None) != COLUMNS:
        raise ValueError("expected header " + ",".join(COLUMNS))

    levels = deque(maxlen=LOOKBACK + HORIZON)
    previous = None
    for row in reader:
        if len(row) != len(COLUMNS):
            raise ValueError(f"row {reader.line_num}: expected three fields")
        day = session_date(row[0])
        if previous is not None and day <= previous:
            raise ValueError("session grid must increase strictly")
        previous = day
        if day > issue:
            continue
        levels.append((day, (price(row[1]), price(row[2]))))

    if not levels or levels[-1][0] != issue:
        raise ValueError("issue date absent from scheduled grid")

    data = list(levels)
    wins = count = 0
    for start, end in zip(data, data[HORIZON:]):
        if None in start[1] or None in end[1]:
            continue
        count += 1
        wins += outperformed(start[1], end[1])

    reason = None
    if None in data[-1][1]:
        reason = "missing_issue_level"
    elif count < MINIMUM_LABELS:
        reason = "insufficient_matured_labels"

    return {
        "mode": "local_retrospective",
        "model": "trailing_outperformance_frequency_v1",
        "issue_session": issue.isoformat(),
        "horizon_sessions": HORIZON,
        "lookback_endpoints": LOOKBACK,
        "minimum_labels": MINIMUM_LABELS,
        "scheduled_matured_pairs": max(0, len(data) - HORIZON),
        "eligible_matured_pairs": count,
        "outperformances": wins,
        "state": "abstained" if reason else "scored",
        "reason": reason,
        "probability": None if reason else str(Decimal(wins) / Decimal(count)),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--issue-session", required=True, type=session_date)
    args = parser.parse_args()
    try:
        with args.input.open(encoding="utf-8", newline="") as stream:
            print(json.dumps(replay(stream, args.issue_session), indent=2))
    except (ValueError, ArithmeticError, OSError, csv.Error) as exc:
        parser.exit(2, f"input error: {exc}\n")


if __name__ == "__main__":
    main()
