"""Offline weekly logistic refits and daily paired forecasts on dated evidence."""
import argparse
import json
import math
import warnings
from datetime import date, datetime, time, timezone
from pathlib import Path
from statistics import fmean, pstdev

from sklearn.exceptions import ConvergenceWarning
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from price_only_baseline import HORIZON, LOOKBACK, MINIMUM_LABELS, outperformed
from price_only_panel import panel

# Pilot assumes two London listings and an explicit supplied common trading grid.
ISSUE_TIME = time(19, tzinfo=timezone.utc)


def features(rows):
    if len(rows) < 21 or any(None in row[1:] for row in rows[-21:]):
        return None
    # Log differences avoid dividing levels with very different magnitudes.
    relative_moves = []
    for prev, curr in zip(rows[-21:-1], rows[-20:]):
        relative_moves.append((math.log(curr[1]) - math.log(prev[1]))
                              - (math.log(curr[2]) - math.log(prev[2])))
    return [relative_moves[-1], sum(relative_moves[-5:]),
            sum(relative_moves), pstdev(relative_moves)]


def fit(examples):
    if len(examples) < MINIMUM_LABELS:
        return None, "insufficient_training"
    x, y = zip(*examples)
    if len(set(y)) == 1:
        return None, "one_training_class"
    pipeline = make_pipeline(StandardScaler(), LogisticRegression(C=1, max_iter=500))
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", ConvergenceWarning)
            pipeline.fit(x, y)
    except ConvergenceWarning:
        return None, "fit_did_not_converge"
    return pipeline, None


def compare(bundle, first, last):
    days = [date.fromisoformat(s) for s in bundle["sessions"]]
    if first not in days or last not in days or first > last:
        raise ValueError("evaluation bounds must be ordered scheduled sessions")
    last_index = days.index(last)
    history = []
    outcomes = {}
    issued = []
    fit_week = None
    for i, day in enumerate(days):
        if day > last:
            break
        cutoff = datetime.combine(day, ISSUE_TIME)
        rows = panel(bundle, cutoff)[:i + 1]
        history.append(features(rows))
        if i >= HORIZON:
            start, end = rows[-HORIZON - 1][1:], rows[-1][1:]
            if None not in start and None not in end:
                outcomes[i - HORIZON] = int(outperformed(start, end))

        # Window is in scheduled label endpoints. A missing endpoint never
        # replaces the interval with a longer one.
        matured = [(j, outcomes[j]) for j in range(max(0, i-HORIZON-LOOKBACK+1), i-HORIZON+1)
                   if j in outcomes]
        week = day.isocalendar()[:2]
        if week != fit_week:
            train = [(history[j], y) for j, y in matured if history[j] is not None]
            model, reason = fit(train)
            fit_week, fit_day, train_n = week, day, len(train)
        if day < first:
            continue
        baseline = (fmean(y for _, y in matured)
                    if len(matured) >= MINIMUM_LABELS and None not in rows[-1][1:] else None)
        probability = None
        issue_reason = reason
        if history[i] is None:
            issue_reason = "missing_feature_window"
        elif model is not None:
            probability = float(model.predict_proba([history[i]])[0, 1])
        issued.append((i, dict(issue_session=str(day), cutoff=cutoff.isoformat(),
                               fit_session=str(fit_day), training_labels=train_n,
                               baseline_labels=len(matured), baseline_probability=baseline,
                               logistic_probability=probability, abstention=issue_reason)))
    paired = []
    for i, record in issued:
        record["outcome"] = outcomes.get(i)
        record["outcome_state"] = ("pending" if i + HORIZON > last_index
                                   else "unavailable" if i not in outcomes else "observed")
        if all(record[k] is not None for k in ("outcome", "logistic_probability", "baseline_probability")):
            paired.append(record)
    metrics = {}
    for name in ("logistic", "baseline"):
        probs = [(r[name + "_probability"], r["outcome"]) for r in paired]
        metrics[name] = None if not probs else {
            "brier": fmean((p-y)**2 for p, y in probs),
            "log_loss": fmean(-math.log(max(1e-15, p if y else 1-p)) for p, y in probs)}
    return dict(mode="offline_replay", holding=bundle["holding"], benchmark=bundle["benchmark"],
                paired_count=len(paired), metrics=metrics, issues=[r for _, r in issued])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("evidence", type=Path)
    cli.add_argument("--evaluate-from", required=True, type=date.fromisoformat)
    cli.add_argument("--through", required=True, type=date.fromisoformat)
    args = cli.parse_args()
    try:
        data = json.loads(args.evidence.read_text())
        print(json.dumps(compare(data, args.evaluate_from, args.through), indent=2, allow_nan=False))
    except (ArithmeticError, KeyError, OSError, TypeError, ValueError) as exc:
        cli.exit(2, f"Invalid replay: {exc}\n")
