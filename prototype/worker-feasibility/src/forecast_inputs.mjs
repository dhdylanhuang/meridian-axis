// The gateway operator pins the two listings. Request parameters cannot widen access.
export async function readForecastInputs(env, priceReview = false) {
  const config = JSON.parse(env.FORECAST_PAIR_JSON);
  const {holding, benchmark} = config;
  for (const leg of [holding, benchmark]) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(leg?.ticker ?? '') ||
        !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(leg?.isin ?? '')) throw Error('invalid_pair');
  }
  if (holding.ticker === benchmark.ticker || holding.isin === benchmark.isin) throw Error('invalid_pair');
  const holdings = Object.fromEntries([holding, benchmark].map(leg => [leg.ticker, leg.isin]));
  const service = env.SYNC.get(env.SYNC.idFromName('shared-isa'));
  const reply = await service.fetch(new Request('https://sync.internal/cutoff-holdings', {
    method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({holdings, ...(priceReview ? {price_review:true} : {})})
  }));
  if (!reply.ok) throw Error('cutoff_unavailable');
  const {dates, levels, review} = await reply.json();
  if (!Array.isArray(dates) || dates.length > 253 || dates.some((day,i) =>
    typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || (i && day <= dates[i-1]))) {
    throw Error('invalid_grid');
  }
  function marks(ticker) {
    const values = levels?.[ticker] ?? (dates.length === 0 ? [] : null);
    if (!Array.isArray(values) || values.length !== dates.length || values.some(v =>
      v !== null && (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v) || !/[1-9]/.test(v)))) {
      throw Error('invalid_levels');
    }
    return values;
  }
  const reviewCodes = new Set(['ok','split','action','listing','missing','move','quantity','unverified']);
  function statuses(ticker) {
    const list = review?.[ticker] ?? (dates.length === 0 ? [] : null);
    if (!Array.isArray(list) || list.length !== dates.length || list.some(c => !reviewCodes.has(c))) {
      throw Error('invalid_price_review');
    }
    return list;
  }
  return {...(priceReview ? {review: [statuses(holding.ticker), statuses(benchmark.ticker)]} : {}), basis:'broker_gbp_price_v1', holding, benchmark, dates,
    holding_levels:marks(holding.ticker), benchmark_levels:marks(benchmark.ticker)};
}

export function summarizeForecastInputs(inputs) {
  const matched = inputs.dates.map((_,i) =>
    inputs.holding_levels[i] !== null && inputs.benchmark_levels[i] !== null);
  const latest = matched.lastIndexOf(true);
  return {scheduled_sessions:matched.length, matched_sessions:matched.filter(Boolean).length,
    latest_matched_session:latest < 0 ? null : inputs.dates[latest],
    matured_pairs:matched.filter((ok,i) => i >= 5 && ok && matched[i-5]).length};
}
