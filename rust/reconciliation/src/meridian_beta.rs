//! Frozen ISA weights applied to matched GBP simple price returns.
use super::{amount, PriceRows};
use bigdecimal::{BigDecimal, ToPrimitive};
use chrono::NaiveDate;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const WINDOW: usize = 90;
const MINIMUM: usize = 60;
type Reviews = BTreeMap<String, Vec<String>>;

fn series(prices: &PriceRows, review: &Reviews, ticker: &str, n: usize) -> Vec<Option<f64>> {
    let observations = prices.get(ticker).zip(review.get(ticker));
    (0..n)
        .map(|i| {
            let ((levels, _), flags) = observations?;
            if flags.len() != n + 1 || flags[i] != "ok" || flags[i + 1] != "ok" {
                return None;
            }
            let r = levels.get(i + 1)?.as_ref()? / levels.get(i)?.as_ref()? - 1.0;
            r.is_finite().then_some(r)
        })
        .collect()
}

struct Row {
    ticker: String,
    name: String,
    weight: Option<f64>,
    returns: Vec<Option<f64>>,
    matched: usize,
    eligible: bool,
}

fn estimate(
    rows: &[Row],
    bench: &[Option<f64>],
    cohort: &[usize],
    end: usize,
) -> (Vec<usize>, Option<Vec<f64>>) {
    let sample: Vec<_> = (end.saturating_sub(WINDOW)..end)
        .filter(|&i| bench[i].is_some() && cohort.iter().all(|&k| rows[k].returns[i].is_some()))
        .collect();
    if cohort.is_empty() || sample.len() < MINIMUM {
        return (sample, None);
    }
    let mean = sample.iter().map(|&i| bench[i].unwrap()).sum::<f64>() / sample.len() as f64;
    let centered: Vec<_> = sample.iter().map(|&i| bench[i].unwrap() - mean).collect();
    let variance = centered.iter().map(|x| x * x).sum::<f64>();
    if variance <= f64::EPSILON * sample.len() as f64 {
        return (sample, None);
    }
    let betas = cohort
        .iter()
        .map(|&k| {
            let ymean = sample
                .iter()
                .map(|&i| rows[k].returns[i].unwrap())
                .sum::<f64>()
                / sample.len() as f64;
            sample
                .iter()
                .zip(&centered)
                .map(|(&i, x)| x * (rows[k].returns[i].unwrap() - ymean))
                .sum::<f64>()
                / variance
        })
        .collect();
    (sample, Some(betas))
}

pub(super) fn calculate(
    positions: &[Value],
    isa: &BigDecimal,
    dates: &[NaiveDate],
    prices: &PriceRows,
    review: &Reviews,
    benchmark: &str,
    historical: bool,
) -> Value {
    let n = dates.len().saturating_sub(1);
    let bench = series(prices, review, benchmark, n);
    let left = n.saturating_sub(WINDOW);
    let rows: Vec<_> = positions
        .iter()
        .map(|p| {
            let ticker = p["ticker"].as_str().unwrap_or("");
            let weight = amount(&p["current_value"])
                .filter(|_| p["account_currency"] == "GBP")
                .and_then(|v| (v / isa).to_f64());
            let returns = series(prices, review, ticker, n);
            let matched = (left..n)
                .filter(|&i| bench[i].is_some() && returns[i].is_some())
                .count();
            let eligible = weight.is_some_and(|w| w > 0.0)
                && amount(&p["quantity"]).is_some_and(|q| q > 0)
                && matches!(p["instrument_type"].as_str(), Some("STOCK" | "ETF"));
            Row {
                ticker: ticker.into(),
                name: p["name"].as_str().unwrap_or(ticker).into(),
                weight,
                returns,
                matched,
                eligible,
            }
        })
        .collect();
    let mut cohort: Vec<_> = (0..rows.len())
        .filter(|&k| rows[k].eligible && rows[k].matched >= MINIMUM)
        .collect();
    if historical {
        cohort.sort_by(|&a, &b| {
            rows[b]
                .weight
                .unwrap()
                .total_cmp(&rows[a].weight.unwrap())
                .then(rows[a].ticker.cmp(&rows[b].ticker))
        });
        let mut shared: Vec<_> = (left..n).filter(|&i| bench[i].is_some()).collect();
        cohort.retain(|&k| {
            let candidate: Vec<_> = shared
                .iter()
                .copied()
                .filter(|&i| rows[k].returns[i].is_some())
                .collect();
            if candidate.len() < MINIMUM {
                return false;
            }
            shared = candidate;
            true
        });
    }
    let (sample, betas) = estimate(&rows, &bench, &cohort, n);
    let total = |b: &[f64]| {
        cohort
            .iter()
            .zip(b)
            .map(|(&k, slope)| rows[k].weight.unwrap() * slope)
            .sum::<f64>()
    };
    let mut contributions = vec![None; rows.len()];
    if let Some(b) = &betas {
        for (&k, &v) in cohort.iter().zip(b) {
            contributions[k] = Some(v);
        }
    }
    let holdings: Vec<_> = rows.iter().zip(contributions).enumerate().map(|(k,(r,b))| json!({
        "ticker":r.ticker,"name":r.name,"weight":r.weight,"matched":r.matched,"beta":b,
        "contribution":b.and_then(|v| r.weight.map(|w| w*v)),
        "reason": if b.is_some(){None} else if !r.eligible {Some("ineligible holding")}
            else if r.matched<MINIMUM {Some("short matched history")}
            else if !cohort.contains(&k) || sample.len()<MINIMUM {Some("short shared sample")} else {Some("flat benchmark")}
    })).collect();
    let history: Vec<_> = (MINIMUM..=n)
        .map(|end| {
            let (_, b) = estimate(&rows, &bench, &cohort, end);
            json!({"date":dates[end],"beta":b.as_deref().map(total)})
        })
        .collect();
    json!({"benchmark":benchmark,"window":WINDOW,"minimum":MINIMUM,"matched_benchmark":bench[left..].iter().flatten().count(),
        "start":dates.get(left),"end":dates.last(),"sample_start":sample.first().map(|&i|dates[i]),
        "sample_end":sample.last().map(|&i|dates[i+1]),"common":if cohort.is_empty(){0}else{sample.len()},
        "covered_weight":if betas.is_some(){cohort.iter().filter_map(|&k|rows[k].weight).sum::<f64>()}else{0.0},
        "beta":betas.as_deref().map(total),"holdings":holdings,"history":history})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_contributions_reconcile_with_gaps_and_partial_coverage() {
        let days: Vec<_> = (0..80)
            .map(|i| NaiveDate::from_ymd_opt(2026, 1, 1).unwrap() + chrono::Duration::days(i))
            .collect();
        let mut prices = PriceRows::new();
        let mut review = Reviews::new();
        for (ticker, beta) in [("index", 1.0), ("long", 2.0), ("offset", -1.0)] {
            let mut levels = vec![Some(100.0)];
            for i in 1..80 {
                let r = if i % 2 == 0 { 0.01 } else { -0.01 };
                levels.push(Some(levels[i - 1].unwrap() * (1.0 + beta * r)));
            }
            prices.insert(ticker.into(), (levels, None));
            review.insert(ticker.into(), vec!["ok".into(); 80]);
        }
        review.get_mut("long").unwrap()[40] = "split".into();
        let positions: Vec<_> = [("long","40"),("offset","20"),("missing","30")].iter()
            .map(|(t,w)|json!({"ticker":t,"quantity":"1","account_currency":"GBP","current_value":w,"instrument_type":"STOCK"})).collect();
        let result = calculate(
            &positions,
            &100.into(),
            &days,
            &prices,
            &review,
            "index",
            true,
        );
        assert_eq!(result["common"], 77);
        assert!((result["covered_weight"].as_f64().unwrap() - 0.6).abs() < 1e-12);
        assert!((result["beta"].as_f64().unwrap() - 0.6).abs() < 1e-12);
        assert!((result["holdings"][1]["contribution"].as_f64().unwrap() + 0.2).abs() < 1e-12);
        assert!(result["holdings"][2]["beta"].is_null());
    }
}
