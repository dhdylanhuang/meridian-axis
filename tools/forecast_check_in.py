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
from decimal import Decimal, InvalidOperation, localcontext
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
        legs = []
        for key in ("holding_levels", "benchmark_levels"):
            levels = panel[key]
            if not isinstance(levels, list) or len(levels) != len(days):
                raise ValueError()
            values = []
            for level in levels:
                price = None
                if level is not None:
                    if not isinstance(level, str):
                        raise ValueError()
                    price = Decimal(level)
                    if not price.is_finite() or price <= 0:
                        raise ValueError()
                values.append(price)
            legs.append(values)
        return panel, readiness(days, *legs)
    except (ValueError, KeyError, TypeError, InvalidOperation) as exc:
        raise RuntimeError("AXIS returned an invalid broker input panel.") from exc


def readiness(days, holding, benchmark):
    """Partition starts for the most recent 252 maturity dates and 5 pending starts."""
    counts = dict(as_of=days[-1].isoformat() if days else None, eligible=0, wins=0,
                  warmup=0, missing_features=0, missing_endpoint=0, pending=0)
    present = [h is not None and b is not None for h, b in zip(holding, benchmark)]
    first = max(0, len(days) - 252 - 5)
    for start in range(first, len(days)):
        end = start + 5
        if end >= len(days):
            counts["pending"] += 1
        elif not present[start] or not present[end]:
            counts["missing_endpoint"] += 1
        elif start < 20:
            counts["warmup"] += 1
        elif not all(present[start - 20:start + 1]):
            counts["missing_features"] += 1
        else:
            counts["eligible"] += 1
            with localcontext() as ctx:
                points = (holding[end], benchmark[start], benchmark[end], holding[start])
                ctx.prec = 2 * max(len(value.as_tuple().digits) for value in points)
                if holding[end] * benchmark[start] > benchmark[end] * holding[start]:
                    counts["wins"] += 1
    return counts


def archive_panel(origin, panel, root):
    directory = root / hashlib.sha256(origin.encode()).hexdigest()[:16]
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    received = datetime.now(timezone.utc)
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, suffix=".tmp", delete=False) as archive:
        temporary = Path(archive.name)
        try:
            json.dump({"received_at": received.isoformat(), "panel": panel}, archive,
                      separators=(",", ":"), allow_nan=False)
            archive.flush()
            os.fsync(archive.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    final = received.strftime("%Y%m%dT%H%M%S%fZ") + "-" + temporary.stem + ".json"
    os.replace(temporary, directory / final)


def check_in(origin, *, only_if_pending=False):
    parts = urlsplit(origin_url(origin))
    token = keychain_token(origin)
    conn = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=20)
    try:
        headers = {"Authorization": "Bearer " + token}
        if only_if_pending:
            conn.request("GET", "/api/v1/forecast/pending", headers=headers)
            status = conn.getresponse()
            if status.status != 200:
                raise RuntimeError(f"AXIS queue read returned HTTP {status.status}.")
            try:
                raw = status.read(1025)
                if len(raw) > 1024:
                    raise ValueError()
                queued = json.loads(raw)["pending"]
                if type(queued) is not bool:
                    raise ValueError()
            except (ValueError, TypeError, KeyError) as exc:
                raise RuntimeError("Invalid AXIS queue response.") from exc
            if not queued:
                return
        conn.request("GET", "/api/v1/forecast/inputs", headers=headers)
        panel, counts = read_inputs(conn.getresponse())
        archive_panel(origin, panel, Path.home() / "Library" / "Application Support" /
                      "Meridian AXIS" / "forecast-panels")
        from broker_forecast import shadow_report
        report = shadow_report(Path.home() / "Library" / "Application Support" / "Meridian AXIS",
                               origin, panel, counts)
        if report is not None:
            counts["forecast"] = report
        body = json.dumps(counts, separators=(",", ":")).encode("ascii")
        conn.request("POST", ENDPOINT, body=body,
                     headers={**headers, "Content-Type": "application/json"})
        response = conn.getresponse()
        if not 200 <= response.status < 300:
            raise RuntimeError(f"AXIS check-in returned HTTP {response.status}.")
        try:
            receipt = json.loads(response.read(32768))
            if receipt["readiness"] != counts:
                raise ValueError()
        except (KeyError, ValueError, TypeError) as exc:
            raise RuntimeError("AXIS did not confirm this readiness report.") from exc
        return counts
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
        completed = marker.read_text().strip() >= slot
    except FileNotFoundError:
        completed = False
    if completed:
        check_in(origin, only_if_pending=True)
        return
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
        print(json.dumps(check_in(args.origin)))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.TimeoutExpired, http.client.HTTPException) as error:
        sys.exit(str(error))
