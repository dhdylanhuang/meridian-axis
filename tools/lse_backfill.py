"""Download approved London Strategic Edge daily series to a private cache."""
import argparse
import csv
import hashlib
import io
import json
import os
import re
import subprocess
import tempfile
import time
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

ORIGIN = "https://download.londonstrategicedge.com"
SERVICE = "AXIS London Strategic Edge"
MAX_BYTES = 4 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def key():
    value = os.environ.get("LSE_KEY")
    if not value:
        try:
            result = subprocess.run(["security", "find-generic-password", "-s", SERVICE, "-w"],
                                    capture_output=True, text=True, timeout=60)
        except subprocess.TimeoutExpired as exc:
            raise ValueError("Keychain access timed out. Approve the macOS prompt and retry.") from exc
        value = result.stdout.strip() if result.returncode == 0 else ""
    if not value or not value.isascii() or not value.isprintable() or any(c.isspace() for c in value):
        raise ValueError(f"Set LSE_KEY locally or save the key in macOS Keychain as {SERVICE!r}.")
    return value


def request(token, endpoint, **params):
    query = "?" + urlencode(params) if params else ""
    req = Request(ORIGIN + "/v3/" + endpoint + query, headers={"X-API-Key": token})
    opener = build_opener(NoRedirect())
    for attempt in range(3):
        try:
            with opener.open(req, timeout=25) as response:
                data = response.read(MAX_BYTES + 1)
                if len(data) > MAX_BYTES:
                    raise ValueError("response exceeds the daily history limit")
                return data, response.headers
        except HTTPError as exc:
            retry = exc.headers.get("Retry-After", "")
            delay = int(retry) if retry.isdecimal() else 2 ** attempt
            if exc.code in (429, 502, 503, 504) and attempt < 2 and delay <= 30:
                time.sleep(delay)
                continue
            raise
    raise RuntimeError("request attempts exhausted")


def inspect_csv(data, first, last):
    rows = csv.DictReader(io.StringIO(data.decode("utf-8-sig")))
    columns = set(rows.fieldnames or [])
    time_column = next((c for c in ("timestamp", "date") if c in columns), None)
    if not time_column or not {"open", "high", "low", "close"} <= columns:
        raise ValueError("unexpected candle columns")
    days = set()
    for row in rows:
        day = date.fromisoformat(row[time_column][:10])
        if day in days or not first <= day <= last:
            raise ValueError("duplicate or out-of-range session")
        days.add(day)
        o, h, l, c = (Decimal(row[k]) for k in ("open", "high", "low", "close"))
        if not all(v.is_finite() and v > 0 for v in (o, h, l, c)) or not l <= min(o,c) <= max(o,c) <= h:
            raise ValueError("invalid OHLC prices")
    if not days:
        raise ValueError("provider returned no candles")
    return {"sessions": len(days), "first_session": min(days).isoformat(), "last_session": max(days).isoformat()}


def save(directory, data):
    digest = hashlib.sha256(data).hexdigest()
    target = directory / (digest + ".csv")
    if not target.exists():
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
            temp.write(data)
        os.replace(temp.name, target)
    return digest


def backfill(token, args):
    listings = json.loads(args.manifest.read_text())
    if not isinstance(listings, list) or not listings:
        raise ValueError("manifest must contain a list of verified listing mappings")
    args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.output.stat().st_mode & 0o077:
        raise ValueError("cache directory must be owner-only")
    failures = 0
    with (args.output / "imports.jsonl").open("a+", opener=lambda p, flags: os.open(p, flags, 0o600)) as log:
        log.seek(0)
        completed = {tuple(r["selection"]) for r in map(json.loads, log) if r.get("sha256")
                     and (args.output / (r["sha256"] + ".csv")).exists()}
        for item in listings:
            listing, market, symbol, unit = (item[k] for k in ("listing", "market", "symbol", "unit"))
            if not all(re.fullmatch(r"[A-Za-z0-9_.:/-]{1,100}", x) for x in (listing, market, symbol, unit)):
                raise ValueError("invalid listing mapping")
            selection = (listing, market, symbol, unit, args.start.isoformat(), args.end.isoformat())
            if selection in completed:
                continue
            try:
                data, headers = request(token, "export", market=market, symbol=symbol,
                                        timeframe="1d", format="csv",
                                        **{"from": selection[-2], "to": selection[-1]})
                details = inspect_csv(data, args.start, args.end)
                checksum = hashlib.sha256(data).hexdigest()
                if headers.get("X-Checksum-SHA256", checksum).lower() != checksum:
                    raise ValueError("export checksum mismatch")
                record = dict(details, selection=selection, sha256=save(args.output, data),
                              adjusted=headers.get("X-LSE3-Adjusted"),
                              retrieved_at=datetime.now(timezone.utc).isoformat())
            except (HTTPError, URLError, ValueError, InvalidOperation, TypeError) as exc:
                failures += 1
                record = dict(selection=selection, error=f"HTTP {exc.code}" if isinstance(exc, HTTPError) else type(exc).__name__)
            log.write(json.dumps(record) + "\n")
            log.flush()
            print(listing, record.get("sessions", record.get("error")))
            if record.get("error") in {"HTTP 401", "HTTP 429"}:
                break
    return int(failures > 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    search = commands.add_parser("search")
    search.add_argument("market")
    search.add_argument("query")
    commands.add_parser("usage")
    run = commands.add_parser("backfill")
    run.add_argument("manifest", type=Path)
    run.add_argument("--start", type=date.fromisoformat, required=True)
    run.add_argument("--end", type=date.fromisoformat, required=True)
    run.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        token = key()
        if args.command == "backfill":
            if args.start > args.end:
                raise ValueError("start must precede end")
            return backfill(token, args)
        if args.command == "search":
            data, _ = request(token, "pairs", market=args.market, q=args.query)
        else:
            data, _ = request(token, "usage")
        print(json.dumps(json.loads(data), indent=2))
    except HTTPError as exc:
        parser.exit(1, f"London Strategic Edge returned HTTP {exc.code}.\n")
    except (ValueError, KeyError, OSError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    raise SystemExit(main())
