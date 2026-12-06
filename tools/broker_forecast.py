"""Mac-side weekly fits, daily shadow issues and five-session settlements."""
import csv
import hashlib
import json
import math
import sqlite3
import subprocess
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from statistics import pstdev

from price_only_baseline import outperformed


def features(rows, i):
    window = rows[max(0, i-20):i+1]
    if len(window) != 21 or any(None in pair for pair in window):
        return None
    spread = [math.log(h) - math.log(b) for h, b in window]
    moves = [b-a for a, b in zip(spread, spread[1:])]
    return [moves[-1], sum(moves[-5:]), sum(moves), pstdev(moves)]


def train(rows, i, executable):
    examples = []
    for start in range(max(20, i-256), i-4):
        x = features(rows, start)
        if x is not None and all(None not in pair for pair in rows[start:start+6]):
            examples.append([*x, int(outperformed(rows[start], rows[start+5]))])
    model = dict(n=len(examples), parameters=None, reason="insufficient_history")
    if len(examples) < 60:
        return model
    if len({row[-1] for row in examples}) == 1:
        model["reason"] = "one_outcome_class"
        return model
    result = subprocess.run([str(executable)], text=True, capture_output=True,
                            input="".join(" ".join(map(str, r))+"\n" for r in examples),
                            timeout=30)
    if result.returncode == 2:
        model["reason"] = "fit_failed"
        return model
    result.check_returncode()
    params = list(map(float, result.stdout.split()))
    if len(params) != 13 or not all(map(math.isfinite, params)):
        raise ValueError("invalid model parameters")
    return dict(n=len(examples), parameters=params, reason=None)


def predict(rows, i, model):
    x = features(rows, i)
    if model["reason"] or x is None:
        return None, None, model["reason"] or "missing_feature_window"
    p = model["parameters"]
    z = p[8] + sum(p[9+j]*(x[j]-p[j])/p[j+4] for j in range(4))
    outcomes = [outperformed(rows[j], rows[j+5]) for j in range(max(0,i-256),i-4)
                if all(None not in pair for pair in rows[j:j+6])]
    if len(outcomes) < 60:
        return None, None, "insufficient_history"
    return 1/(1+math.exp(-max(-700,min(700,z)))), sum(outcomes)/len(outcomes), None


def replay(first_csv, second_csv, issue, executable):
    def prices(path):
        with open(path) as f:
            return {r["Date"]: Decimal(r["Close"]) for r in csv.DictReader(f)
                    if r["Close"] not in ("", "null")}
    h, b = prices(first_csv), prices(second_csv)
    days = sorted(h.keys() | b.keys())
    i = days.index(issue)
    rows = [(h.get(d), b.get(d)) for d in days]
    fit = i
    while fit and date.fromisoformat(days[fit-1]).isocalendar()[:2] == date.fromisoformat(issue).isocalendar()[:2]:
        fit -= 1
    model = train(rows, fit, executable)
    probability, baseline, reason = predict(rows, i, model)
    if reason or i+5 >= len(days) or None in rows[i+5]:
        raise ValueError("replay lacks a qualified issue or outcome")
    return dict(pair=f"{Path(first_csv).stem} / {Path(second_csv).stem}", issue=issue,
                fit=days[fit], n=model["n"], probability=probability, baseline=baseline,
                end=days[i+5], outcome=int(outperformed(rows[i], rows[i+5])))


def shadow_report(root, origin, panel, counts, now=None):
    now = now or datetime.now(timezone.utc)
    replay_path = root / "historical-replay.json"
    dates = panel["dates"]
    if not dates:
        return None
    demo = json.loads(replay_path.read_text()) if replay_path.exists() else None
    key = [origin, panel["basis"], panel["holding"], panel["benchmark"], "broker-logistic-v1"]
    namespace = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()
    as_of = dates[-1]
    tickers = [panel[leg]["ticker"] for leg in ("holding", "benchmark")]
    review_file = root / "comparable-prices.json"
    review = json.loads(review_file.read_text()) if review_file.exists() else {}
    # Reviewed spans cover both listings and exclude unresolved split intervals.
    ranges = review.get(namespace, [])
    previous_end = ""
    for first, last in ranges:
        if not previous_end < first <= last or date.fromisoformat(first).isoformat() != first or date.fromisoformat(last).isoformat() != last:
            raise ValueError("invalid price review dates")
        previous_end = last

    def span(d):
        return next((i for i,(a,b) in enumerate(ranges) if a <= d <= b), None)
    codes = panel.get("review", [["unverified"] * len(dates) for _ in range(2)])
    reviewed = []
    exceptions = []
    allowed = {"ok","missing","listing","split","action","quantity","move","unverified"}
    if len(codes) != 2:
        raise ValueError("expected two price review series")
    last_span = None
    for d,h,b,h_code,b_code in zip(dates,panel["holding_levels"],panel["benchmark_levels"],*codes,strict=True):
        if h_code not in allowed or b_code not in allowed:
            raise ValueError("invalid price review")
        current = span(d)
        # Preserve existing manual restrictions. They cannot override broker evidence.
        restricted = namespace in review and (current is None or
                      (last_span is not None and last_span != current))
        last_span = current
        reasons = [h_code if h is not None else "missing" if h_code == "ok" else h_code,
                   b_code if b is not None else "missing" if b_code == "ok" else b_code]
        if restricted:
            reasons = ["manual" if r == "ok" else r for r in reasons]
        if reasons != ["ok", "ok"]:
            exceptions.append([d,*reasons])
            reviewed.append((None,None))
        else:
            reviewed.append((Decimal(h),Decimal(b)))
    rows = reviewed
    # A training example needs a continuous feature window and all five outcome intervals.
    eligible = sum(all(None not in pair for pair in rows[j-20:j+6])
                   for j in range(max(20,len(rows)-257),len(rows)-5))
    summary = dict(sessions=len(rows), eligible=eligible, exceptions=exceptions)
    week = str(date.fromisoformat(as_of).isocalendar()[:2])
    with sqlite3.connect(root/"shadow-ledger.sqlite", timeout=20) as db:
        db.execute("CREATE TABLE IF NOT EXISTS records (scope TEXT,kind TEXT,slot TEXT,data TEXT,PRIMARY KEY(scope,kind,slot))")
        db.execute("BEGIN IMMEDIATE")
        def get(kind,slot):
            entry = db.execute("SELECT data FROM records WHERE scope=? AND kind=? AND slot=?", (namespace,kind,slot)).fetchone()
            return json.loads(entry[0]) if entry else None
        def save(kind,slot,data):
            db.execute("INSERT INTO records VALUES(?,?,?,?)",(namespace,kind,slot,json.dumps(data)))
        issue = get("issue",as_of)
        if issue is None:
            reason = None
            if counts["eligible"] < 60:
                reason = "insufficient_history"
            elif eligible < 60 or None in rows[-1]:
                reason = "price_review_pending"
            elif now.date().isoformat() != as_of or now.hour < 22:
                reason = "missed_issue_window"
            model = None
            if not reason:
                anchor = get("reviewed-fit-date",week)
                if anchor is None:
                    anchor = as_of
                    save("reviewed-fit-date",week,anchor)
                idx = dates.index(anchor)
                material = [[str(h), str(b)] for h,b in rows[:idx+1]]
                revision = hashlib.sha256(json.dumps([dates[:idx+1], material]).encode()).hexdigest()
                slot = week + revision
                model = get("reviewed-fit",slot)
                if model is None:
                    model = train(rows,idx,root/"axis-forecast-fit")
                    model["date"] = anchor
                    save("reviewed-fit",slot,model)
            prob, base = None,None
            if not reason:
                prob,base,reason = predict(rows,len(rows)-1,model)
            issue = dict(issue=as_of, pair=" / ".join(tickers), probability=prob,baseline=base,
                         reason=reason, fit=model["date"] if model else None,
                         n=model["n"] if model else eligible, created=now.isoformat())
            save("issue",as_of,issue)
            if prob is not None:
                save("start",as_of,[str(v) for v in rows[-1]])
            save("input",as_of,hashlib.sha256(json.dumps(panel,sort_keys=True).encode()).hexdigest())
        for slot,raw in db.execute("SELECT slot,data FROM records WHERE scope=? AND kind='issue' AND slot<?",
                                   (namespace,as_of)):
            item=json.loads(raw)
            if item["probability"] is None or slot not in dates or get("outcome",slot):
                continue
            j=dates.index(slot)
            if j+5 < len(rows) and all(None not in r for r in rows[j:j+6]):
                save("outcome",slot,dict(**item,end=dates[j+5],outcome=int(outperformed(tuple(map(Decimal,get("start",slot))),rows[j+5]))))
        latest=db.execute("SELECT data FROM records WHERE scope=? AND kind='outcome' ORDER BY slot DESC LIMIT 1",(namespace,)).fetchone()
    return dict(live=issue, settled=json.loads(latest[0]) if latest else None, replay=demo, review=summary)


if __name__ == "__main__":
    import argparse
    cli = argparse.ArgumentParser(description="Replay two historical same-currency closes on a common session grid.")
    cli.add_argument("holding_csv", type=Path)
    cli.add_argument("benchmark_csv", type=Path)
    cli.add_argument("--issue", required=True)
    cli.add_argument("--fit-binary", required=True, type=Path)
    args = cli.parse_args()
    print(json.dumps(replay(args.holding_csv, args.benchmark_csv, args.issue, args.fit_binary.resolve()), allow_nan=False))
