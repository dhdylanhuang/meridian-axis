"""Build a local two-listing GBP total-return panel from a pinned evidence export."""
import argparse
import csv
import json
import sys
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, localcontext


def instant(value):
    timestamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if timestamp.utcoffset() is None:
        raise ValueError("timestamps require a UTC offset")
    return timestamp


def panel(bundle, cutoff):
    """Input levels must already include approved dividend and split treatment."""
    units = bundle["series"]
    if (len(units) != 2 or set(units) != {bundle["holding"], bundle["benchmark"]}
            or any(unit not in {"GBP", "GBX"} for unit in units.values())):
        raise ValueError("expected two distinct London GBP or GBX listing identifiers")
    sessions = [date.fromisoformat(s) for s in bundle["sessions"]]
    if not sessions or sessions != sorted(set(sessions)):
        raise ValueError("expected a nonempty, ordered, unique scheduled session grid")
    scheduled = set(sessions)
    selected = {}
    seen = {}
    for row in bundle["observations"]:
        available = instant(row["available_at"])
        if available > cutoff:
            continue
        session = date.fromisoformat(row["session"])
        listing = row["listing"]
        if (listing not in units or session not in scheduled or
                row["unit"] != units[listing] or row["basis"] != "gbp_compatible_total_return"
                or not row["revision"] or not row["source"]):
            raise ValueError("unmapped or unsupported observation")
        if session > available.date():
            raise ValueError("availability precedes session date")
        key = (session, listing)
        level = row["level"]
        if level is not None:
            if not isinstance(level, str):
                raise ValueError("level must be a decimal string or null withdrawal")
            level = Decimal(level)
            if not level.is_finite() or level <= 0:
                raise ValueError("level must be positive and finite")
            if units[listing] == "GBX":
                with localcontext() as ctx:
                    ctx.prec = max(ctx.prec, len(level.as_tuple().digits))
                    level = level.scaleb(-2)
        record = (row["source"], row["revision"], level)
        identity = (key, available)
        if identity in seen and seen[identity] != record:
            raise ValueError("ambiguous revisions at the same availability time")
        seen[identity] = record
        if key not in selected or available > selected[key][0]:
            selected[key] = (available, level)
    return [(s, *(selected.get((s, k), (None, None))[1]
                  for k in (bundle["holding"], bundle["benchmark"]))) for s in sessions]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle")
    parser.add_argument("--cutoff", required=True)
    args = parser.parse_args()
    try:
        with open(args.bundle, encoding="utf-8") as handle:
            rows = panel(json.load(handle), instant(args.cutoff))
    except (KeyError, ValueError, TypeError, OSError, InvalidOperation) as exc:
        parser.exit(2, f"Invalid evidence export: {exc}\n")
    writer = csv.writer(sys.stdout)
    writer.writerow(["session", "holding_gbp", "benchmark_gbp"])
    writer.writerows(rows)


if __name__ == "__main__":
    main()
