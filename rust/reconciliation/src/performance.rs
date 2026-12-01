//! Observed account returns. Broker marks and completed funding evidence are inputs.
use crate::{currency, decimal, identity, instant, text, Error, Result};
use bigdecimal::{BigDecimal, RoundingMode};
use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, Weekday};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[path = "performance_benchmark.rs"]
mod benchmark;

#[path = "performance_drawdown.rs"]
mod drawdown;

#[path = "performance_risk.rs"]
mod risk;

#[derive(Deserialize)]
pub struct Request {
    days: Vec<Day>,
    coverage: Option<Coverage>,
    events: Vec<Event>,
    benchmark: Option<serde_json::Value>,
    benchmark_as_of: Option<String>,
    risk_range: Option<RiskRange>,
    risk_daily: Option<serde_json::Value>,
    risk_as_of: Option<String>,
    cutoff_marks: Option<Vec<risk::cutoff::Capture>>,
    cutoff_as_of: Option<String>,
    cutoff_approval: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct RiskRange {
    start: NaiveDate,
    end: NaiveDate,
}

#[derive(Deserialize)]
struct Day {
    date: NaiveDate,
    status: String,
    total_value: Option<String>,
    captured_at: Option<String>,
    vuag_mark: Option<benchmark::BrokerMark>,
}

#[derive(Deserialize, Serialize)]
struct Coverage {
    start_at: String,
    end_at: String,
    completed_at: String,
}

#[derive(Deserialize, Serialize)]
struct Event {
    reference: String,
    kind: String,
    currency: String,
    amount: String,
    at: String,
}

#[derive(Serialize)]
struct Funding<'a> {
    #[serde(flatten)]
    event: &'a Event,
    signed_gbp: bool,
}

struct CheckedEvent<'a> {
    row: &'a Event,
    time: DateTime<FixedOffset>,
    amount: BigDecimal,
}

impl CheckedEvent<'_> {
    fn signed_gbp(&self) -> bool {
        self.row.currency == "GBP"
            && match self.row.kind.as_str() {
                "DEPOSIT" => self.amount > 0,
                "WITHDRAW" => self.amount < 0,
                _ => false,
            }
    }

    fn internal(&self) -> bool {
        matches!(
            self.row.kind.as_str(),
            "FEE" | "INTEREST_ON_FREE_CASH" | "LENDING_INTEREST"
        )
    }
}

#[derive(Serialize)]
struct Interval {
    start_date: NaiveDate,
    end_date: NaiveDate,
    start_at: Option<String>,
    end_at: Option<String>,
    reason: Option<&'static str>,
    return_pct: Option<String>,
    external_flow_count: Option<usize>,
    net_external_flow: Option<String>,
    #[serde(skip)]
    growth: Option<BigDecimal>,
}

#[derive(Serialize)]
struct Stretch {
    start_date: NaiveDate,
    end_date: NaiveDate,
    days: usize,
}

#[derive(Serialize)]
struct Summary {
    reason: Option<&'static str>,
    start_date: Option<NaiveDate>,
    end_date: Option<NaiveDate>,
    intervals: usize,
    return_pct: Option<String>,
}

struct Mark {
    time: DateTime<FixedOffset>,
    value: BigDecimal,
}

fn mark(day: &Day) -> Result<Option<Mark>> {
    if day.status != "observed" {
        return Ok(None);
    }
    Ok(Some(Mark {
        time: instant(
            day.captured_at
                .as_deref()
                .ok_or(Error("performance_mark_invalid"))?,
        )?,
        value: decimal(
            day.total_value
                .as_deref()
                .ok_or(Error("performance_mark_invalid"))?,
        )?,
    }))
}

fn round(value: &BigDecimal, scale: i64) -> BigDecimal {
    value.with_scale_round(scale, RoundingMode::HalfEven)
}

fn pct(growth: &BigDecimal) -> String {
    text(&round(&((growth - 1) * 100), 6))
}

fn growth(
    start: &Mark,
    end: &Mark,
    covered: Option<(DateTime<FixedOffset>, DateTime<FixedOffset>)>,
    events: &[CheckedEvent],
) -> std::result::Result<(BigDecimal, BigDecimal, usize), &'static str> {
    let duration = (end.time - start.time)
        .num_microseconds()
        .filter(|duration| *duration > 0)
        .ok_or("capture_order_invalid")?;
    if start.value <= 0 || end.value <= 0 {
        return Err("nonpositive_account_value");
    }
    if !covered.is_some_and(|(first, through)| first <= start.time && through >= end.time) {
        return Err("funding_coverage_unverified");
    }
    let mut flow = BigDecimal::from(0);
    let mut weighted = &start.value * duration;
    let mut count = 0;
    for event in events
        .iter()
        .filter(|event| start.time <= event.time && event.time <= end.time)
    {
        if event.internal() {
            continue;
        }
        if !event.signed_gbp() {
            return Err("unclassified_or_unsupported_funding");
        }
        if event.time == start.time || event.time == end.time {
            return Err("funding_valuation_order_unknown");
        }
        let remaining = (end.time - event.time)
            .num_microseconds()
            .ok_or("capture_order_invalid")?;
        flow += &event.amount;
        weighted += &event.amount * remaining;
        count += 1;
    }
    if weighted <= 0 {
        return Err("nonpositive_weighted_capital");
    }
    // Multiply both sides of the Dietz fraction by elapsed microseconds. The
    // weights stay exact until the single decimal division.
    let gain = (&end.value - &start.value - &flow) * duration;
    if &weighted + &gain <= 0 {
        return Err("nonpositive_growth");
    }
    Ok((round(&((&weighted + gain) / weighted), 24), flow, count))
}

fn longest_span(eligible: impl IntoIterator<Item = bool>) -> Option<(usize, usize)> {
    let mut current_start = 0;
    let mut best = None;
    for (i, available) in eligible.into_iter().enumerate() {
        if !available {
            current_start = i + 1;
        } else if best.is_none_or(|(start, end)| i - current_start >= end - start) {
            best = Some((current_start, i));
        }
    }
    best
}

fn summarize(intervals: &[Interval], start: NaiveDate, end: NaiveDate) -> Summary {
    let mut result = Summary {
        reason: Some("period_boundary_unavailable"),
        start_date: Some(start),
        end_date: Some(end),
        intervals: 0,
        return_pct: None,
    };
    let Some(first) = intervals.iter().position(|row| row.start_date == start) else {
        return result;
    };
    let Some(last) = intervals.iter().position(|row| row.end_date == end) else {
        return result;
    };
    if last < first {
        return result;
    }
    let mut product = BigDecimal::from(1);
    for row in &intervals[first..=last] {
        let Some(value) = &row.growth else {
            result.reason = row.reason;
            return result;
        };
        product = round(&(product * value), 24);
        result.intervals += 1;
    }
    result.reason = None;
    result.return_pct = Some(pct(&product));
    result
}

type FundingWindow = Option<(DateTime<FixedOffset>, DateTime<FixedOffset>)>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FundingEvidence {
    coverage: Option<Coverage>,
    events: Vec<Event>,
}

fn checked_funding<'a>(
    coverage: Option<&Coverage>,
    rows: &'a [Event],
) -> Result<(FundingWindow, Vec<CheckedEvent<'a>>)> {
    if rows.len() > 1024 {
        return Err(Error("performance_funding_limit"));
    }
    let covered = coverage
        .map(|coverage| {
            let start = instant(&coverage.start_at)?;
            let end = instant(&coverage.end_at)?;
            if start > end || end > instant(&coverage.completed_at)? {
                return Err(Error("performance_coverage_invalid"));
            }
            Ok((start, end))
        })
        .transpose()?;
    let mut events = Vec::with_capacity(rows.len());
    let mut seen = BTreeSet::new();
    for row in rows {
        identity(&row.reference)?;
        currency(&row.currency)?;
        if !seen.insert(&row.reference) {
            return Err(Error("performance_duplicate_event"));
        }
        events.push(CheckedEvent {
            row,
            time: instant(&row.at)?,
            amount: decimal(&row.amount)?,
        });
    }
    events.sort_by(|a, b| {
        b.time
            .cmp(&a.time)
            .then(a.row.reference.cmp(&b.row.reference))
    });
    Ok((covered, events))
}

pub(crate) fn session_readiness(
    raw: &serde_json::Value,
    review: &crate::risk_sessions::Reviewed,
    as_of: &str,
    funding: Option<&[u8]>,
) -> Result<serde_json::Value> {
    use serde_json::json;
    let supplied = funding
        .map(|bytes| {
            if bytes.len() > 128 * 1024 {
                return Err(Error("performance_funding_limit"));
            }
            serde_json::from_slice::<FundingEvidence>(bytes)
                .map_err(|_| Error("performance_funding_invalid"))
        })
        .transpose()?;
    let (coverage, rows) = supplied.as_ref().map_or((None, &[][..]), |data| {
        (data.coverage.as_ref(), data.events.as_slice())
    });
    let (covered, events) = checked_funding(coverage, rows)?;
    let cutoff = instant(as_of)?;
    if coverage.is_some_and(|data| instant(&data.completed_at).ok() > Some(cutoff))
        || events.iter().any(|event| event.time > cutoff)
    {
        return Err(Error("performance_funding_after_cutoff"));
    }
    let dates = &review.sessions;
    let range = RiskRange {
        start: dates[0].date,
        end: dates[dates.len() - 1].date,
    };
    let report = risk::calculate(
        &[],
        &[],
        &range,
        risk::Evidence {
            input: Some(raw),
            as_of: Some(as_of),
            covered,
            events: &events,
        },
    );
    let mut reasons = std::collections::BTreeMap::<&str, usize>::new();
    for row in report["session_performance"]["rows"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let Some(reason) = row["reason"].as_str() {
            *reasons.entry(reason).or_default() += 1;
        }
    }
    let measures: serde_json::Map<String, serde_json::Value> = report["measures"]
        .as_array().into_iter().flatten().filter_map(|row| {
            Some((row["key"].as_str()?.to_owned(), json!({
                "eligible":row["n"], "available":!row["value"].is_null(), "reason":row["reason"],
            })))
        }).collect();
    let holdings = &report["holding_correlation"];
    Ok(json!({
        "funding_window_available":covered.is_some(),
        "portfolio_and_benchmark":report["daily_coverage"],
        "isa_gap_reasons":reasons,
        "daily_risk":measures,
        "holding_correlation":{
            "state":holdings["state"],
            "common_returns":holdings["n"],
            "included_holdings":holdings["included_holdings"],
            "submitted_holdings":holdings["universe_holdings"],
        },
    }))
}

fn observed_intervals(
    days: &[Day],
    marks: &[Option<Mark>],
    covered: Option<(DateTime<FixedOffset>, DateTime<FixedOffset>)>,
    events: &[CheckedEvent],
) -> Vec<Interval> {
    let mut intervals = Vec::with_capacity(days.len().saturating_sub(1));
    let mut i = 0;
    while i + 1 < days.len() {
        let weekend = i + 3 < days.len()
            && days[i].date.weekday() == Weekday::Fri
            && days[i + 1..i + 3].iter().all(|day| day.status == "missing")
            && [i, i + 3].into_iter().all(|index| {
                marks[index].as_ref().is_some_and(|mark| {
                    mark.time.date_naive() == days[index].date
                })
            });
        let end = i + if weekend { 3 } else { 1 };
        let mut row = Interval {
            start_date: days[i].date,
            end_date: days[end].date,
            start_at: days[i].captured_at.clone(),
            end_at: days[end].captured_at.clone(),
            reason: Some("missing_valuation"),
            return_pct: None,
            external_flow_count: None,
            net_external_flow: None,
            growth: None,
        };
        if let (Some(start), Some(finish)) = (&marks[i], &marks[end]) {
            match growth(start, finish, covered, events) {
                Ok((factor, flow, count)) => {
                    row.reason = None;
                    row.return_pct = Some(pct(&factor));
                    row.growth = Some(factor);
                    row.external_flow_count = Some(count);
                    row.net_external_flow = Some(text(&flow));
                }
                Err(reason) => row.reason = Some(reason),
            }
        }
        intervals.push(row);
        i = end;
    }
    intervals
}

pub fn calculate_json(input: &str) -> Result<String> {
    if input.len() > 640 * 1024 {
        return Err(Error("performance_input_limit"));
    }
    let request: Request = serde_json::from_str(input).map_err(|_| Error("request_invalid"))?;
    if !(90..=367).contains(&request.days.len())
        || request.events.len() > 1024
        || request
            .days
            .windows(2)
            .any(|pair| pair[0].date.succ_opt() != Some(pair[1].date))
    {
        return Err(Error("performance_window_invalid"));
    }
    let (covered, events) = checked_funding(request.coverage.as_ref(), &request.events)?;
    let marks = request.days.iter().map(mark).collect::<Result<Vec<_>>>()?;
    if let Some(range) = request.risk_range {
        let start = request.days
            .iter()
            .position(|row| row.date == range.start);
        let end = request.days.iter().position(|row| row.date == range.end);
        let (Some(first), Some(last)) = (start, end) else {
            return Err(Error("risk_range_invalid"));
        };
        if first >= last {
            return Err(Error("risk_range_invalid"));
        }
        let days = &request.days[first..=last];
        let selected = observed_intervals(days, &marks[first..=last], covered, &events);
        let mut metrics = risk::calculate(
            &selected,
            days,
            &range,
            risk::Evidence {
                input: request.risk_daily.as_ref(),
                as_of: request.risk_as_of.as_deref(),
                covered,
                events: &events,
            },
        );
        if let Some(marks) = &request.cutoff_marks {
            metrics["cutoff_returns"] = risk::cutoff::calculate(
                marks,
                &range,
                request.cutoff_as_of.as_deref(),
                request.cutoff_approval.as_ref(),
                covered,
                &events,
            )
            .unwrap_or_else(|| serde_json::json!({"state":"unavailable"}));
        }
        return serde_json::to_string(&serde_json::json!({
            "method": "modified_dietz_observed_v1",
            "drawdown": drawdown::calculate(&selected),
            "metrics": metrics,
        }))
        .map_err(|_| Error("performance_output_invalid"));
    }
    let chart_start = request.days.len() - 90;
    let first_chart_date = request.days[chart_start].date;
    let intervals = observed_intervals(&request.days, &marks, covered, &events);
    let chart_intervals = &intervals[intervals.partition_point(|row| row.start_date < first_chart_date)..];
    let funding: Vec<_> = events
        .iter()
        .filter(|event| !event.internal() && event.time.date_naive() >= first_chart_date)
        .map(|event| Funding {
            event: event.row,
            signed_gbp: event.signed_gbp(),
        })
        .collect();
    let latest = chart_intervals
        .iter()
        .rev()
        .find(|row| row.growth.is_some());
    let longest_valuation =
        longest_span(marks[chart_start..].iter().map(Option::is_some)).map(|(first, last)| {
            Stretch {
                start_date: request.days[chart_start + first].date,
                end_date: request.days[chart_start + last].date,
                days: last - first + 1,
            }
        });
    let longest_eligible = longest_span(chart_intervals.iter().map(|row| row.growth.is_some()))
        .map(|(first, last)| {
            summarize(
                chart_intervals,
                chart_intervals[first].start_date,
                chart_intervals[last].end_date,
            )
        });
    let end = request.days.last().expect("90-day window").date;
    let month_start = end
        .with_day(1)
        .and_then(|date| date.pred_opt())
        .ok_or(Error("date_invalid"))?;
    let year_start =
        NaiveDate::from_ymd_opt(end.year() - 1, 12, 31).ok_or(Error("date_invalid"))?;
    let eligible_end = latest.map_or(end, |row| row.end_date);
    let month_to_date = summarize(
        &intervals,
        month_start,
        if eligible_end > month_start {
            eligible_end
        } else {
            end
        },
    );
    let year_to_date = summarize(
        &intervals,
        year_start,
        if eligible_end > year_start {
            eligible_end
        } else {
            end
        },
    );
    serde_json::to_string(&serde_json::json!({
        "method": "modified_dietz_observed_v1",
        "funding_coverage": request.coverage,
        "funding": funding,
        "intervals": chart_intervals,
        "latest_eligible": latest,
        "longest_valuation": longest_valuation,
        "longest_eligible": longest_eligible,
        "month_to_date": month_to_date,
        "year_to_date": year_to_date,
        "drawdown": drawdown::calculate(chart_intervals),
        "benchmark": benchmark::compare(chart_intervals, &request.days[chart_start..], request.benchmark.as_ref(), request.benchmark_as_of.as_deref()),
    }))
    .map_err(|_| Error("performance_output_invalid"))
}
