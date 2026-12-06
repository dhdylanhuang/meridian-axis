# The Meridian price-only forecast pilot

## Active pilot · 5 December 2026

AXIS collects paired broker GBP marks at the evening cutoff. The Mac fits a regularised logistic model in Rust on eligible weeks and evaluates each issue session against a historical-frequency baseline. The target is five-session relative per-share price performance, excluding dividends. The Mac retains issue records and outcomes in SQLite. Cloudflare serves the latest private report in The Meridian. The deployed historical replay uses archived US closes. A prospective portfolio probability and its subsequent settlement remain unobserved.

Live eligibility requires reviewed comparable price spans, a complete feature window, at least 60 usable training examples and both outcome classes. The sample requirement alone implies at least 85 complete sessions. Continue forward collection at zero incremental cost. The runner applies automated price review to both legs before model fitting and settlement. Portfolio beta attribution is the recommended follow-on for the market-neutrality objective. Deep learning, sentiment and a vendor-backed total-return forecast are deferred. [Engineering brief](next-milestone.md#meridian-price-review-and-market-exposure) · [Runner contract](mac-forecast-check-in.md#shadow-forecasts)

## Original total-return proposal · historical reference

The forecast definition, runtime design and work sequence below document the original proposal. The active broker-price pilot above supersedes them for implementation.

**Owner constraint: zero incremental spend.** Use existing hardware and free platform capacity. Exclude paid feeds, subscriptions and paid compute. A free historical source still needs verified coverage and permission for the intended use.

The first milestone is one holding, one benchmark and one forecast issued before its outcome is known. Five eligible sessions later, an engineer must be able to recover the original probability, independently calculate the outcome and explain any missing observation. The pilot is a private shadow exercise. Capital allocation requires a separate decision.

The [feasibility assessment](forecasting-feasibility.md) established that a local CPU can score archived models quickly. It also found a reversed upstream label and a displaced five-session target. Build a fresh price-only dataset and fit new models. The archived weights, sentiment fields and upstream model predictions have no dependency in this pilot.

## Forecast definition

Proposed first pair: a currently held equity with qualified history and the London GBP listing of VUAG, subject to its suitability as the comparison for that equity. Prefer a holding on the same exchange calendar for the first run. Publish the probability that the holding’s cumulative GBP total return strictly exceeds VUAG’s across the next five common scheduled sessions. A tie counts as zero. An unavailable endpoint leaves the outcome pending or unavailable.

For issue session D, the descriptive start level is the approved close on D and the end level is the approved close on common session D+5. If the holding moves from 100 to 102 and the benchmark from 100 to 103, the outcome is zero even though the stock rose. For each leg use its own eligible total-return level and calculate end/start minus one. Freeze the calendar and model revision at issue. A missing open-session close does not move the target to D+6. Issue only after both start levels and any required FX are available, and before the next common session opens. A later replay carries a backfill flag. Any eventual trading simulation needs a separate executable entry after issue.

## Runtime and ownership

| Component | Runs where | Responsibility |
| --- | --- | --- |
| Market-data adapter and private evidence store | Owner’s machine | Fetch permitted price, corporate-action and FX history. Preserve source revisions, session dates and known availability times. Keep vendor keys and licensed history local. |
| Feature generation and model jobs | Owner’s machine | Derive features once per session. Fit on matured labels, score new feature windows, and record decisions to issue or abstain. Python handles data adapters and model libraries. Reuse existing Rust return and eligibility rules where applicable. |
| Private forecast ledger | Supabase | Retain compact issued forecasts, abstentions, model versions and subsequent outcomes. Accept only authorised, idempotent writes. |
| Publication and display | Existing Cloudflare application | Validate the machine submission through a narrowly scoped server-side interface. Serve member-only summaries using AXIS sessions. Render the forecast beside the holding’s existing exposure evidence where available. |

## Work sequence

| Delivery and owner | Work product | Acceptance and dependency |
| --- | --- | --- |
| **1. Qualify the source · Data engineer** | Private inventory for the first pair covering ISIN, venue, ticker history, GBP/GBp, quote currency, inception, session close, adjustments, FX, date range, cost, storage and derived-display rights. Compare sampled observations with independent evidence, including a corporate action where available. | Identify a permitted backfill and ongoing feed. Record distinct gaps for each leg, usable history after alignment and the latest delivery time. Exclude sources requiring payment. Inventory the existing fixed-cutoff holding marks separately from the daily total-return input. |
| **2. Build the dated panel · Data and analytics engineers** | Append raw observations with provider revision, first-seen timestamp and retrieval time. Normalise splits, dividends and quote units exactly once. Convert each leg to GBP where needed. Derive lagged total returns, trailing volatility and relative momentum. Include volume only if consistently sourced and adjusted. | A small fixture covers a split, dividend, pence quote, holiday, missing FX and correction. Replaying with the original input revision yields the original values. Historical data with unknown first-availability times is explicitly labelled retrospective. Freeze the target and feature dictionaries before model comparison. |
| **3. Establish baselines · Research engineer** | Build a trailing event-frequency baseline and regularised logistic regression. Train a small price-only GRU as challenger on the same names, inputs, issue dates and five-session outcomes. Start with weekly refits and daily scores. | Use chronological train, validation, calibration and untouched test blocks. Purge training examples whose label endpoints overlap the next block. Fit transforms within training folds. Hand-check sign, horizon, ties and maturity. Future data must not change a historical issue. Record sample counts, dates, coverage and time per fit. |
| **4. Exercise the local daily job · Runtime engineer** | Schedule a local job after expected feed delivery. Check the exchange calendar and actual readiness on every wake. Track source watermarks, pending outcomes and a durable publication queue. Keep model/scaler versions and the last successful run available for recovery. | Demonstrate timely issue, laptop sleep through cutoff, late feed, duplicate invocation, provider revision and failed refit. Retries preserve the issue identity. A missed issue remains distinguishable from a forecast actually seen on time. Measure end-to-end runtime and missed deadlines including enrichment. |
| **5. Connect AXIS · Platform and UI engineers** | Define and test the publisher and member-read contracts using synthetic payloads. Display the experimental probability, baseline, pair, issue time, expiry and history of matured outcomes. Exclude forecasts from downloadable portfolio exports until derivative rights and export scope are confirmed. | Private staging proves an authorised publish, anonymous/nonmember denial, duplicate/revision handling, and visible stale, partial and unavailable states. Follow existing schema migration and membership rules. A failure to score must leave existing portfolio views usable. |
| **6. Judge prospective results · Independent reviewer** | Maintain the immutable shadow ledger for every eligible issue date. Join subsequent outcomes and compare baseline, logistic and GRU forecasts on identical cases. Report abstentions, calibration, Brier score and log loss, with block-based uncertainty for overlapping outcomes. | Before inspecting the holdout, agree the minimum useful improvement, precision, coverage and allowable operating cost. Widen the pilot only if it runs reliably and the candidate earns its added complexity. An inconclusive result keeps the simpler baseline in place. A decision about trading additionally requires executable after-cost results and permitted portfolio risk limits. |

## Publication contract to freeze before integration

Key each issue by instrument, benchmark, scheduled issue session, horizon, target version and model version. Record feature cutoff, actual issue time, first receipt time, input revision, probability or reason for abstention, validity deadline and prospective/backfill status. Record outcomes separately with target endpoints, return basis and revision. The server owns receipt time. A late upload cannot establish the probability was displayed before its outcome. Repeated identical submissions are idempotent. Conflicting payloads require a distinct audited revision. Keep decision evidence private and preserve the originally visible forecast.

## First assignment

The data engineer can start with **one coverage sheet and one worked target**. Use the private holdings list to nominate an eligible equity, document why VUAG is a suitable first comparator, and verify the exact two listings against provider documentation. Return a price-source comparison, entitlement and cost, example input-to-GBP calculation, one five-session label with its dates, and any unresolved evidence. Use synthetic examples in the public repository. The model and UI teams can review the target contract from that example. If rights or coverage remain unresolved, synthetic fixtures can progress independently.

**Decisions to record.** The first equity, benchmark suitability and feed entitlement remain open. Local CPU execution, daily scoring, weekly refits and the five-session horizon are proposed pilot defaults. Any alternative runner must remain within the zero-cost constraint. No new GPU, paid provider or broker permission is assumed.

## Local pilot delivery · 30 November

The private review selected a same-venue stock and benchmark from the dated holdings intake and compared two historical-data routes. Identity and quote units are corroborated. Neither reviewed vendor route established a permitted free feed. Reconfirm membership at issue time.

Two offline commands cover the first calculation. The panel reader takes a pinned JSON evidence bundle with an ordered common session grid, distinct holding and benchmark identifiers, a series-to-quote-unit dictionary and observations. Each observation carries its source, revision, session, availability timestamp, unit, positive decimal-string level or null withdrawal, and reviewed total-return basis. The exporter is responsible for calendar completeness, closing-time verification, source approval and corporate actions. The reader converts GBX to GBP once and selects the latest visible mark at the explicit cutoff. Use the original issue-time cutoff for a historical replay. A download made today cannot establish historical first availability.

From the repository root, run the following against private inputs. Output paths are illustrative.

~~~sh
python3 tools/price_only_panel.py /private/path/evidence.json --cutoff 2026-11-23T19:00:00Z > /private/path/panel.csv
python3 tools/price_only_baseline.py /private/path/panel.csv --issue-session 2026-11-23
~~~

The baseline estimates the fraction of matured five-session pairs that strictly outperformed, using up to 252 scheduled endpoints. Blank endpoint values exclude a pair without moving its dates. The initial operational minimum is 60 valid labels. Overlap makes the effective sample smaller. This count establishes a display convention only. The result is a retrospective local control for subsequent model comparison. The two test modules supply synthetic inputs, a GBP/GBX worked example, a withdrawal and an end-to-end label check.

### Chronological model comparison

Run `python tools/price_only_walkforward.py EVIDENCE.json --evaluate-from YYYY-MM-DD --through YYYY-MM-DD` using Python with scikit-learn (verified with 1.5.1). Both bounds must be scheduled sessions. This small offline harness reconstructs each session’s evidence as of 19:00 UTC, a proposed cutoff for the two London listings. Confirm actual vendor delivery and historical first availability before interpreting results. Freeze the evaluation range before reviewing any scores.

The logistic model uses one-, five- and twenty-session relative log momentum and twenty-session relative volatility. It standardises features on the training rows and fits fixed L2 regularisation on the first scheduled session of each ISO week. Each training example uses features available on its original issue date. Each five-session label uses compatible start and end levels from the vintage visible at maturity. An absent endpoint at that cutoff is excluded. Labels then remain frozen for this replay. Both models use the latest 252 scheduled maturity endpoints where eligible. The base rate updates daily. The challenger requires 60 usable examples and both classes at refit. It abstains on an incomplete 21-session feature window.

The output preserves every evaluation session, the fit date and sample counts, each model’s probability or abstention, and the maturity state. Brier and log loss use only cases with both probabilities and an observed outcome. Log loss floors the realised event probability at 1e-15. A replay result is retrospective even when timestamps are complete. The synthetic tests exercise the cutoff, late corrections, weekly fit, paired scoring and pending outcomes. Neither synthetic accuracy nor repeated experimentation on a chosen holdout qualifies the model for capital allocation.

### Free-only data decision · 1 December

The existing Meridian integration retains broker-reported holding marks on the 22:00 UTC pilot calendar. A zero-cost audit can count matched sessions, gaps and candidate corporate-action breaks for the selected pair using existing private evidence. Use the documented GBP value per positive share and require matching listing identity. The number of usable sessions remains unverified. [Meridian input contract](correlation.md#the-meridian-workspace-tab)

These observations can support a separately defined experiment on changes in broker-marked prices. That target measures which per-share GBP mark increases more over five sessions. Dividends are absent from the price comparison and a split can introduce a false move. Require comparable marks and exclude unresolved corporate-action intervals. Any broker-mark experiment needs its own target version, capture-aware issue cutoff after 22:00 UTC and checks on permissible use. Passing these marks into the 19:00 total-return replay would violate its input contract. Keep the original target gated until a permitted free total-return history qualifies. Continue exercising the existing code with synthetic fixtures in the interim.

## Evaluation after prospective issues mature

Compare the model with the historical outperformance frequency on identical unseen dates. Report coverage and Brier score with uncertainty that accounts for overlapping five-session outcomes. The historical replay verifies execution. It cannot establish skill or justify using the probability for position sizing.
