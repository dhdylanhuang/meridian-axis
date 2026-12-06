// A private, compressed panel of re-based GBP price indices, uploaded by the Mac.
export const HISTORY_LIMIT = 120_000;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const TICKER = /^[A-Za-z0-9_.-]{1,128}$/;

export async function decodeHistory(encoded) {
  if (!encoded || encoded.length > HISTORY_LIMIT || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw Error('history_encoding_invalid');
  }
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let count = 0, json = '';
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      count += value.length;
      if (count > 512_000) throw Error('history_size_invalid');
      json += decoder.decode(value, {stream:true});
    }
  } finally {
    await reader.cancel();
  }
  const panel = JSON.parse(json + decoder.decode());
  const {dates, series} = panel;
  if (panel.source !== 'london_strategic_edge' || !Array.isArray(dates) ||
      dates.length < 61 || dates.length > 253 || dates.some((day,i) => {
        const t = Date.parse(day);
        return typeof day !== 'string' || !Number.isFinite(t) ||
          new Date(t).toISOString().slice(0,10) !== day || (i > 0 && dates[i-1] >= day);
      }) || !Array.isArray(series) || series.length < 2 || series.length > 128) throw Error('history_panel_invalid');
  const seen = new Set();
  for (const row of series) {
    if (!TICKER.test(row.ticker) || !ISIN.test(row.isin) || seen.has(row.ticker) ||
        !Array.isArray(row.levels) || row.levels.length !== dates.length ||
        row.levels.some(v => v !== null && (!Number.isSafeInteger(v) || v < 1 || v > 1e12))) {
      throw Error('history_series_invalid');
    }
    seen.add(row.ticker);
  }
  return panel;
}

export async function historicalInputs(service, holdings, benchmark) {
  const response = await service.fetch('https://sync.internal/meridian-history');
  if (!response.ok) return null;
  const stored = await response.text();
  if (!stored) return null;
  const {dates, series} = await decodeHistory(stored);
  const levels = Object.create(null), review = Object.create(null);
  for (const row of series) {
    if (!Object.hasOwn(holdings,row.ticker) || holdings[row.ticker] !== row.isin) continue;
    levels[row.ticker] = row.levels.map(v => v === null ? null : String(v));
    review[row.ticker] = row.levels.map(v => v === null ? 'missing' : 'ok');
  }
  if (!Object.hasOwn(levels, benchmark) || Object.keys(levels).length < 2) return null;
  return {broker_cutoff:{dates,levels}, beta_review:review, beta_benchmark:benchmark, historical_prices:true};
}
