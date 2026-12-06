"""Build and publish re-based split-adjusted GBP indices for private Meridian research."""
import argparse
import base64
import csv
import gzip
import hashlib
import http.client
import json
import xml.etree.ElementTree as ET
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlsplit

from forecast_check_in import keychain_token, origin_url

BENCHMARK = "IE00BFMXXD54"


def prepare(cache, inventory, manifest, fx_path):
    listings = {row["ticker"]: row for row in inventory["listings"]}
    approved = {row["listing"]: row for row in manifest}
    latest = {}
    for line in (cache / "imports.jsonl").read_text().splitlines():
        record = json.loads(line)
        ticker, market, symbol, unit, *_ = record["selection"]
        mapping = approved.get(ticker, {})
        if record.get("adjusted") == "1" and (market, symbol, unit) == (
            mapping.get("market"), mapping.get("symbol"), mapping.get("unit")
        ):
            latest[ticker] = record
    fx = {row.get("time"): {rate.get("currency"): Decimal(rate.get("rate")) for rate in row}
          for row in ET.parse(fx_path).iter() if row.get("time")}
    levels = {}
    for ticker, record in latest.items():
        if ticker not in listings:
            continue
        listing = listings[ticker]
        _, _, _, unit, *_ = record["selection"]
        if unit != listing["instrument_currency"]:
            continue
        digest = record["sha256"]
        raw = (cache / f"{digest}.csv").read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError("candle hash mismatch")
        prices = {}
        for candle in csv.DictReader(raw.decode("utf-8-sig").splitlines()):
            day = candle.get("date") or candle["timestamp"][:10]
            close = Decimal(candle["close"])
            if unit == "GBX":
                prices[day] = close / 100
            elif unit == "GBP":
                prices[day] = close
            else:
                rates = fx.get(day, {})
                divisor = 1 if unit == "EUR" else rates.get(unit)
                if rates.get("GBP") and divisor:
                    prices[day] = close * rates["GBP"] / divisor
        levels[ticker] = prices
    benchmark = next(t for t in levels if listings[t]["isin"] == BENCHMARK
                     and listings[t]["instrument_currency"] == "GBP")
    dates = sorted(levels[benchmark])[-253:]
    series = []
    for ticker, prices in sorted(levels.items()):
        base = next((prices[d] for d in dates if d in prices), None)
        if base is not None:
            indices = [int((prices[d] / base * 1_000_000).to_integral_value()) if d in prices else None
                       for d in dates]
            series.append(dict(ticker=ticker, isin=listings[ticker]["isin"], levels=indices))
    return dict(source="london_strategic_edge", dates=dates, series=series)


def publish(origin, panel):
    host = urlsplit(origin_url(origin))
    data = base64.b64encode(gzip.compress(json.dumps(panel, separators=(",", ":")).encode(), mtime=0))
    if len(data) > 120_000:
        raise ValueError("compressed panel exceeds gateway limit")
    conn = http.client.HTTPSConnection(host.hostname, host.port, timeout=30)
    try:
        conn.request("POST", "/api/v1/forecast/meridian-history", body=data,
                     headers={"Authorization": "Bearer " + keychain_token(origin)})
        with conn.getresponse() as response:
            if response.status != 204:
                raise RuntimeError(f"Meridian history publication returned HTTP {response.status}")
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cache", "inventory", "manifest", "fx"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--origin")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    panel = prepare(args.cache, json.loads(args.inventory.read_text()),
                    json.loads(args.manifest.read_text()), args.fx)
    if args.origin:
        publish(args.origin, panel)
    if args.output:
        args.output.write_text(json.dumps(panel, separators=(",", ":")))
    print(f"{len(panel['series'])} series, {len(panel['dates'])} sessions, through {panel['dates'][-1]}")


if __name__ == "__main__":
    main()
