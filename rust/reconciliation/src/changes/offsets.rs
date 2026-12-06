//! Observed GBP movements on unchanged positions and their opening sector mix.
use super::{Allocation, HoldingChange};
use crate::exposures::nonnegative;
use crate::text;
use bigdecimal::{BigDecimal, RoundingMode};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize)]
pub(super) struct Offsets {
    gains_gbp: String,
    losses_gbp: String,
    net_gbp: String,
    loss_offset_pct: Option<String>,
    unchanged: usize,
    excluded: usize,
    sector_coverage_pct: Option<String>,
    holdings: Vec<HoldingMove>,
    sectors: Vec<SectorMove>,
}

#[derive(Serialize)]
struct HoldingMove {
    ticker: String,
    change_gbp: String,
    change_pct: String,
}

#[derive(Serialize)]
struct SectorMove {
    label: String,
    change_gbp: String,
    members: Vec<HoldingContribution>,
}

#[derive(Serialize)]
struct HoldingContribution {
    ticker: String,
    change_gbp: String,
}

fn pct(value: &BigDecimal, basis: &BigDecimal) -> String {
    text(&((value * 100i32) / basis).with_scale_round(4, RoundingMode::HalfEven))
}

pub(super) fn calculate(holdings: &[HoldingChange], sectors: Option<&Allocation>) -> Offsets {
    let mut eligible = BTreeMap::new();
    let mut total = BigDecimal::default();
    let mut gains = BigDecimal::default();
    let mut losses = BigDecimal::default();
    let mut movers = Vec::new();
    let mut unchanged = 0;
    for holding in holdings {
        if holding.status != "quantity_unchanged" {
            continue;
        }
        let opening = nonnegative(holding.start.value.as_deref()).filter(|value| value > &0);
        let Some((opening, change)) = opening.zip(super::parsed(holding.value_change.as_deref()))
        else {
            continue;
        };
        total += &opening;
        if change > 0 {
            gains += &change;
        } else if change < 0 {
            losses += &change;
        } else {
            unchanged += 1;
        }
        if change != 0 {
            movers.push(HoldingMove {
                ticker: holding.ticker.clone(),
                change_gbp: text(&change),
                change_pct: pct(&change, &opening),
            });
        }
        eligible.insert(holding.ticker.as_str(), (opening, change));
    }

    let mut mix = BTreeMap::<&str, Vec<(&str, BigDecimal)>>::new();
    for bucket in sectors
        .into_iter()
        .flat_map(|allocation| &allocation.buckets)
    {
        let Some(label) = bucket
            .label
            .as_deref()
            .filter(|label| !label.starts_with("Outside equity sectors · "))
        else {
            continue;
        };
        for (ticker, member) in &bucket.members {
            if let Some(value) = nonnegative(member.value.as_deref()).filter(|value| value > &0) {
                mix.entry(ticker.as_str()).or_default().push((label, value));
            }
        }
    }
    let mut covered = BigDecimal::default();
    let mut sector_moves = BTreeMap::<&str, (BigDecimal, Vec<HoldingContribution>)>::new();
    for (ticker, (opening, change)) in &eligible {
        let Some(weights) = mix.get(ticker) else {
            continue;
        };
        let allocated: BigDecimal = weights.iter().map(|(_, value)| value).sum();
        if &allocated > opening {
            continue;
        }
        covered += allocated;
        for (label, value) in weights {
            let contribution =
                ((change * value) / opening).with_scale_round(8, RoundingMode::HalfEven);
            if contribution == 0 {
                continue;
            }
            let (net, members) = sector_moves.entry(label).or_default();
            *net += &contribution;
            members.push(HoldingContribution {
                ticker: (*ticker).to_owned(),
                change_gbp: text(&contribution),
            });
        }
    }
    let mut ranked: Vec<_> = sector_moves
        .into_iter()
        .filter(|(_, (net, _))| net != &0)
        .collect();
    ranked.sort_by(|(a, (left, _)), (b, (right, _))| right.cmp(left).then_with(|| a.cmp(b)));
    let loss_magnitude = -&losses;
    Offsets {
        gains_gbp: text(&gains),
        losses_gbp: text(&losses),
        net_gbp: text(&(&gains + &losses)),
        loss_offset_pct: (loss_magnitude > 0)
            .then(|| pct(std::cmp::min(&gains, &loss_magnitude), &loss_magnitude)),
        unchanged,
        excluded: holdings.len() - eligible.len(),
        sector_coverage_pct: (total > 0 && sectors.is_some()).then(|| pct(&covered, &total)),
        holdings: movers,
        sectors: ranked
            .into_iter()
            .map(|(label, (net, members))| SectorMove {
                label: label.to_owned(),
                change_gbp: text(&net),
                members,
            })
            .collect(),
    }
}
