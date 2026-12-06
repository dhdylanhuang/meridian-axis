"""Private holding marks on the same fixed 22:00 UTC grid as the ISA pilot."""

import hashlib
import json
import re
from bisect import bisect_left
from datetime import timedelta
from decimal import localcontext

from sqlalchemy import JSON, cast, func, select, tuple_
from sqlalchemy.orm import Session

from meridian.adapters.broker_evidence import canonical, instant, number
from meridian.application.cutoff_pilot import (
    ACCOUNT,
    CALENDAR_REVIEWED_THROUGH,
    KIND,
    WINDOW,
    _save,
    targets,
)
from meridian.persistence.models import BrokerEventRevision, ImportRun, SourceRecord
from meridian.persistence.types import decimal_text

SCHEMA = "trading212_holdings_cutoff_v1"
MAX_HOLDINGS = 128
MAX_RECORD = 64 * 1024
ISIN = re.compile(r"[A-Z]{2}[A-Z0-9]{9}[0-9]")


def _id(target):
    return "isa-cutoff-holdings-" + target.date().isoformat()


def save_holdings(engine, target, started, captured, positions):
    if target is None or not target <= started <= captured < target + WINDOW:
        return
    try:
        rows = {}
        for position in positions:
            raw = position.raw_payload
            instrument = raw["instrument"]
            ticker = instrument["ticker"]
            if ticker in rows:
                raise ValueError("duplicate_holding")
            isin = instrument.get("isin")
            wallet = raw.get("walletImpact") or {}
            if (
                not isinstance(isin, str)
                or not ISIN.fullmatch(isin)
                or wallet.get("currency") != "GBP"
            ):
                continue
            if wallet.get("currentValue") is None or raw.get("quantity") is None:
                continue
            quantity = number(str(raw["quantity"]))
            value = number(str(wallet["currentValue"]))
            if quantity > 0 and value > 0:
                rows[ticker] = [isin, decimal_text(quantity), decimal_text(value)]
        if not rows or len(rows) > MAX_HOLDINGS:
            return
        row = dict(
            target_at=target.isoformat(),
            started_at=started.isoformat(),
            captured_at=captured.isoformat(),
            marks=rows,
        )
        if len(canonical(row).encode()) <= MAX_RECORD:
            _save(engine, _id(target), SCHEMA, started, captured, row)
    except Exception:
        print("cutoff_holdings_capture_unavailable")


def _valid_marks(record, target, as_of):
    if record is None:
        return {}
    payload, digest = record
    if len(payload.encode()) > MAX_RECORD or hashlib.sha256(payload.encode()).hexdigest() != digest:
        return {}
    try:
        row = json.loads(payload)
        started, captured = instant(row["started_at"]), instant(row["captured_at"])
        if (
            row["target_at"] == target.isoformat()
            and target <= started <= captured < target + WINDOW
            and captured <= as_of
            and isinstance(row["marks"], dict)
        ):
            return row["marks"]
    except (ValueError, TypeError, KeyError):
        pass
    return {}


def _level(mark, expected):
    try:
        isin, quantity, value = mark
        if isin != expected:
            return None
        quantity, value = number(quantity), number(value)
        if quantity > 0 and value > 0:
            with localcontext() as ctx:
                ctx.prec = 16
                return decimal_text(value / quantity)
    except (ValueError, TypeError, ArithmeticError):
        pass
    return None


def _action_flags(db, dates, holdings, now):
    # Any recorded non-trade revision remains review evidence, including superseded ones.
    # Return categories only. Neither account quantities nor event payloads leave the service.
    latest = db.scalar(
        select(func.max(ImportRun.started_at)).where(
            ImportRun.account_id == ACCOUNT,
            ImportRun.kind == "trading212_history_orders",
            ImportRun.status == "succeeded",
            ImportRun.finished_at <= now,
        )
    )
    flags = {
        (ticker, i): "unverified"
        for i, target in enumerate(dates)
        if latest is None or target - latest > timedelta(days=1)
        for ticker in holdings
    }
    events = db.execute(
        select(BrokerEventRevision.payload_json, BrokerEventRevision.digest)
        .where(
            BrokerEventRevision.account_id == ACCOUNT,
            BrokerEventRevision.family == "orders",
            BrokerEventRevision.quality == "corporate_action_review",
            BrokerEventRevision.observed_at <= now,
        )
        .limit(1001)
    ).all()
    if len(events) > 1000:
        return None
    for payload, digest in events:
        if hashlib.sha256(payload.encode()).hexdigest() != digest:
            return None
        row = json.loads(payload)
        ticker = row["order"]["instrument"]["ticker"]
        if ticker not in holdings:
            continue
        fill = row["fill"]
        when = instant(fill["filledAt"])
        if when < dates[0] - timedelta(days=4) or when > dates[-1] + WINDOW:
            continue
        i = bisect_left(dates, when)
        slots = {i}
        if i < len(dates) and when == dates[i]:
            slots.add(i + 1)
        # An event inside the capture window could precede or follow that mark.
        if i > 0 and when <= dates[i - 1] + WINDOW:
            slots.add(i - 1)
        for slot in slots:
            if slot < len(dates):
                key = (ticker, slot)
                if flags.get(key) != "split":
                    flags[key] = "split" if fill["type"] == "STOCK_SPLIT" else "action"
    return flags


def _trade_deltas(db, dates, holdings, now):
    event = BrokerEventRevision
    scope = (event.account_id == ACCOUNT, event.family == "orders", event.observed_at <= now)
    latest = (
        select(event.external_id, func.max(event.revision))
        .where(*scope)
        .group_by(event.external_id)
    )
    ticker = cast(event.payload_json, JSON)["order"]["instrument"]["ticker"].as_string()
    # SQLite JSON extraction on a TEXT column does not need a JSON cast.
    if db.get_bind().dialect.name == "sqlite":
        ticker = func.json_extract(event.payload_json, "$.order.instrument.ticker")
    query = (
        select(event.payload_json, event.digest)
        .where(
            *scope,
            tuple_(event.external_id, event.revision).in_(latest),
            event.external_id.like("fill:%"),
            ticker.in_(list(holdings)),
        )
        .limit(1001)
    )
    records = db.execute(query).all()
    if len(records) > 1000:
        return {}
    totals, ambiguous = {}, set()
    for payload, digest in records:
        if hashlib.sha256(payload.encode()).hexdigest() != digest:
            return {}
        row = json.loads(payload)
        order, fill = row["order"], row["fill"]
        if fill["type"] != "TRADE":
            continue
        instrument = order["instrument"]
        name = instrument["ticker"]
        when = instant(fill["filledAt"])
        i = bisect_left(dates, when)
        # Fills during the two-minute capture window cannot be reliably assigned.
        for j in (i - 1, i):
            if 0 <= j < len(dates) and dates[j] <= when <= dates[j] + WINDOW:
                ambiguous.update(((name, j), (name, j + 1)))
        if not 0 < i < len(dates):
            continue
        key = (name, i)
        qty = number(fill["quantity"])
        if instrument.get("isin") != holdings[name] or not (
            (order["side"] == "BUY" and qty > 0) or (order["side"] == "SELL" and qty < 0)
        ):
            ambiguous.add(key)
            continue
        with localcontext() as ctx:
            ctx.prec = 512
            totals[key] = totals.get(key, 0) + qty
    return {key: qty for key, qty in totals.items() if key not in ambiguous}


def _review_mark(mark, isin, level, previous, action, trade_delta=None):
    if mark and mark[0] != isin:
        return "listing"
    if level is None:
        return "missing"
    if action:
        return action
    if previous is not None:
        previous_qty, previous_level = previous
        with localcontext() as ctx:
            ctx.prec = 512
            delta = number(mark[1]) - previous_qty
        if delta and delta != trade_delta:
            return "quantity"
        # A large move is an investigation trigger, never a split classification.
        if abs(number(level) - previous_level) >= previous_level / 5:
            return "move"
    return "ok"


def read_holdings(engine, request, *, now):
    holdings = request["holdings"]
    if (
        not isinstance(holdings, dict)
        or len(holdings) > MAX_HOLDINGS
        or any(
            not (
                isinstance(key, str)
                and 0 < len(key) <= 128
                and isinstance(isin, str)
                and ISIN.fullmatch(isin)
            )
            for key, isin in holdings.items()
        )
    ):
        raise ValueError("cutoff_holdings_request_invalid")
    # Only finished, calendar-reviewed slots. Include missing sessions so returns never bridge them.
    dates = [
        target
        for target in targets(now.date() - timedelta(days=366), now.date())
        if target.date() <= CALENDAR_REVIEWED_THROUGH and target + WINDOW <= now
    ][-253:]
    if not dates or not holdings:
        return {"dates": [], "levels": {}}
    portfolio_review = request.get("attribution_review") is True
    reviewing = portfolio_review or request.get("price_review") is True
    if reviewing and not portfolio_review and len(holdings) != 2:
        raise ValueError("expected forecast pair")
    ids = [_id(target) for target in dates]
    with Session(engine) as db:
        rows = db.execute(
            select(SourceRecord.run_id, SourceRecord.payload_json, SourceRecord.digest).where(
                SourceRecord.account_id == ACCOUNT,
                SourceRecord.run_id.in_(ids),
                SourceRecord.row_number == 1,
                SourceRecord.kind == KIND,
                SourceRecord.schema_version == SCHEMA,
            )
        )
        actions = _action_flags(db, dates, holdings, now) if reviewing else {}
        trades = _trade_deltas(db, dates, holdings, now) if reviewing else {}
        saved = {run_id: (payload, digest) for run_id, payload, digest in rows}
    levels = {ticker: [] for ticker in holdings}
    review = {ticker: [] for ticker in holdings}
    previous = {}
    for i, target in enumerate(dates):
        marks = _valid_marks(saved.get(_id(target)), target, now)
        for ticker, isin in holdings.items():
            mark = marks.get(ticker)
            level = _level(mark, isin)
            levels[ticker].append(level)
            if reviewing:
                action = "unverified" if actions is None else actions.get((ticker, i))
                review[ticker].append(
                    _review_mark(
                        mark, isin, level, previous.get(ticker), action, trades.get((ticker, i))
                    )
                )
                previous[ticker] = (number(mark[1]), number(level)) if level is not None else None
    return {
        "dates": [target.date().isoformat() for target in dates],
        "levels": levels,
        **({"review": review} if reviewing else {}),
    }
