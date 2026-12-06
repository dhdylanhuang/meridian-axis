from meridian.adapters.broker_evidence import canonical


def test_price_review_retains_gap_and_excludes_split():
    import hashlib
    from datetime import UTC, datetime
    from decimal import Decimal
    from unittest.mock import Mock

    from meridian.application.cutoff_holdings import _action_flags, _review_mark

    dates = [datetime(2026, 11, day, 22, tzinfo=UTC) for day in range(23, 27)]
    event = canonical(
        {
            "order": {"instrument": {"ticker": "A"}},
            "fill": {"type": "STOCK_SPLIT", "filledAt": "2026-11-26T10:00:00Z"},
        }
    )
    db = Mock()
    db.scalar.return_value = dates[-1]
    db.execute.return_value.all.return_value = [(event, hashlib.sha256(event.encode()).hexdigest())]
    flags = _action_flags(db, dates, {"A": "example"}, dates[-1])
    marks = [["example", "2", "200"], ["example", "2", "208"], None, ["example", "4", "208"]]
    states = []
    previous = None
    for i, (mark, level) in enumerate(zip(marks, ["100", "104", None, "52"], strict=True)):
        states.append(_review_mark(mark, "example", level, previous, flags.get(("A", i))))
        previous = (Decimal(mark[1]), Decimal(level)) if mark else None
    assert states == ["ok", "ok", "missing", "split"]
    assert _review_mark(marks[1], "example", "130", (Decimal(2), Decimal(100)), None) == "move"
    assert (
        _review_mark(marks[1], "example", "104", (Decimal(1), Decimal(100)), None, Decimal(1))
        == "ok"
    )
    assert (
        _review_mark(marks[1], "example", "104", (Decimal(1), Decimal(100)), None, Decimal("0.5"))
        == "quantity"
    )
    assert (
        _review_mark(marks[1], "example", "104", (Decimal(1), Decimal(100)), "split", Decimal(1))
        == "split"
    )
