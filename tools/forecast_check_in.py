"""Send a Mac heartbeat to AXIS with an origin-bound Keychain credential."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

SERVICE = "Meridian AXIS forecast runner"
LABEL = "dev.meridian.axis.forecast-check-in"
ENDPOINT = "/api/v1/forecast/check-in"


def origin_url(value):
    parts = urlsplit(value)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.password is not None or parts.path or parts.query or parts.fragment
            or any(c.isspace() for c in value)):
        raise ValueError("Use an HTTPS origin without a path or credentials.")
    _ = parts.port  # Reject an invalid port before reading Keychain.
    return value


def keychain_token(origin):
    lookup = subprocess.run(
        ["/usr/bin/security", "find-generic-password", "-s", SERVICE, "-a", origin, "-w"],
        capture_output=True, timeout=15, check=False)
    token = lookup.stdout.rstrip(b"\r\n")
    if lookup.returncode or not token or any(c < 33 or c > 126 for c in token):
        raise RuntimeError("The forecast credential could not be read from Keychain.")
    return token.decode("ascii")


def read_inputs(response):
    if response.status != 200:
        raise RuntimeError(f"AXIS input read returned HTTP {response.status}.")
    data = response.read(256_001)
    if len(data) > 256_000:
        raise RuntimeError("AXIS input panel exceeded the runner limit.")
    try:
        panel = json.loads(data)
        dates = panel["dates"]
        if panel["basis"] != "broker_gbp_price_v1" or not isinstance(dates, list):
            raise ValueError()
        days = [date.fromisoformat(d) for d in dates]
        if days != sorted(set(days)):
            raise ValueError()
        for key in ("holding_levels", "benchmark_levels"):
            levels = panel[key]
            if not isinstance(levels, list) or len(levels) != len(days):
                raise ValueError()
            for level in levels:
                if level is not None:
                    if not isinstance(level, str):
                        raise ValueError()
                    price = Decimal(level)
                    if not price.is_finite() or price <= 0:
                        raise ValueError()
    except (ValueError, KeyError, TypeError, InvalidOperation) as exc:
        raise RuntimeError("AXIS returned an invalid broker input panel.") from exc


def check_in(origin):
    parts = urlsplit(origin_url(origin))
    token = keychain_token(origin)
    conn = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=20)
    try:
        headers = {"Authorization": "Bearer " + token}
        conn.request("GET", "/api/v1/forecast/inputs", headers=headers)
        read_inputs(conn.getresponse())
        conn.request("POST", ENDPOINT, body=b"", headers=headers)
        response = conn.getresponse()
        if not 200 <= response.status < 300:
            raise RuntimeError(f"AXIS check-in returned HTTP {response.status}.")
    finally:
        conn.close()


def due_slot(now):
    utc = now.astimezone(timezone.utc)
    day = utc.date()
    if (utc.hour, utc.minute) < (22, 5):
        day -= timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day.isoformat()


def scheduled(origin, marker, now):
    slot = due_slot(now)
    try:
        if marker.read_text().strip() >= slot:
            return
    except FileNotFoundError:
        pass
    check_in(origin)
    marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=marker.parent, delete=False) as saved:
        saved.write(slot)
    os.replace(saved.name, marker)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", required=True, type=origin_url)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--scheduled", action="store_true")
    mode.add_argument("--print-launch-agent", action="store_true")
    args = parser.parse_args()
    if args.print_launch_agent:
        agent = dict(Label=LABEL, RunAtLoad=True, StartInterval=600, ProgramArguments=[
            sys.executable, str(Path(__file__).resolve()), "--origin", args.origin, "--scheduled"])
        sys.stdout.buffer.write(plistlib.dumps(agent))
        return
    if args.scheduled:
        digest = hashlib.sha256(args.origin.encode()).hexdigest()[:16]
        marker = Path.home() / "Library" / "Application Support" / "Meridian AXIS" / (digest + ".slot")
        scheduled(args.origin, marker, datetime.now(timezone.utc))
    else:
        check_in(args.origin)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.TimeoutExpired, http.client.HTTPException) as error:
        sys.exit(str(error))
