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

const MAX_MERIDIAN_DATES = 253;

/**
 * Append Trading 212 22:00 UTC cutoff captures after the historical backfill's last date.
 * Each holding's post-backfill GBP marks are scaled by (LSE_anchor / T212_anchor) on the
 * latest overlapping "ok" session so daily returns across the boundary remain continuous.
 */
export function mergeHistoricalWithCutoff(historic, cutoffPanel) {
  if (!historic || !cutoffPanel || !Array.isArray(cutoffPanel.dates) || !cutoffPanel.dates.length || !cutoffPanel.levels) {
    return historic;
  }
  const lseDates = historic.broker_cutoff.dates;
  const lastLseDate = lseDates[lseDates.length - 1];
  const tailIndices = [];
  for (let j = 0; j < cutoffPanel.dates.length; j += 1) {
    if (typeof cutoffPanel.dates[j] === 'string' && cutoffPanel.dates[j] > lastLseDate) {
      tailIndices.push(j);
    }
  }
  if (!tailIndices.length) return historic;

  const lseDateIndex = new Map(lseDates.map((d, i) => [d, i]));
  const combinedDates = [...lseDates, ...tailIndices.map(j => cutoffPanel.dates[j])];
  const levels = Object.create(null);
  const review = Object.create(null);

  for (const ticker of Object.keys(historic.broker_cutoff.levels)) {
    const lseSeries = historic.broker_cutoff.levels[ticker];
    const lseRev = historic.beta_review[ticker];
    const t212Series = cutoffPanel.levels[ticker];
    const t212Rev = cutoffPanel.review?.[ticker];

    let scale = null;
    if (Array.isArray(t212Series)) {
      for (let j = cutoffPanel.dates.length - 1; j >= 0; j -= 1) {
        const day = cutoffPanel.dates[j];
        if (day > lastLseDate) continue;
        const iLse = lseDateIndex.get(day);
        if (iLse === undefined) continue;
        const lseRaw = lseSeries[iLse];
        const t212Raw = t212Series[j];
        if (lseRaw == null || t212Raw == null) continue;
        if (Array.isArray(t212Rev) && t212Rev[j] !== 'ok') continue;
        const lseNum = Number(lseRaw);
        const t212Num = Number(t212Raw);
        if (Number.isFinite(lseNum) && lseNum > 0 && Number.isFinite(t212Num) && t212Num > 0) {
          scale = lseNum / t212Num;
          break;
        }
      }
    }

    const tailLevels = [];
    const tailReview = [];
    for (const j of tailIndices) {
      const t212Raw = Array.isArray(t212Series) ? t212Series[j] : null;
      const rev = Array.isArray(t212Rev) && t212Rev[j] ? t212Rev[j] : (t212Raw == null ? 'missing' : 'ok');
      const t212Num = t212Raw == null ? NaN : Number(t212Raw);
      const scaled = scale !== null && Number.isFinite(t212Num) && t212Num > 0 ? t212Num * scale : NaN;
      if (Number.isFinite(scaled) && scaled > 0) {
        tailLevels.push(scaled.toFixed(6));
        tailReview.push(rev);
      } else {
        tailLevels.push(null);
        tailReview.push(rev === 'ok' ? 'missing' : rev);
      }
    }
    levels[ticker] = [...lseSeries, ...tailLevels];
    review[ticker] = [...lseRev, ...tailReview];
  }

  for (const ticker of Object.keys(cutoffPanel.levels)) {
    if (Object.hasOwn(levels, ticker)) continue;
    const t212Series = cutoffPanel.levels[ticker];
    const t212Rev = cutoffPanel.review?.[ticker];
    if (!Array.isArray(t212Series)) continue;
    const padLevels = new Array(lseDates.length).fill(null);
    const padReview = new Array(lseDates.length).fill('missing');
    for (const j of tailIndices) {
      const raw = t212Series[j];
      const num = raw == null ? NaN : Number(raw);
      const rev = Array.isArray(t212Rev) && t212Rev[j] ? t212Rev[j] : (raw == null ? 'missing' : 'ok');
      if (Number.isFinite(num) && num > 0) {
        padLevels.push(String(raw));
        padReview.push(rev);
      } else {
        padLevels.push(null);
        padReview.push(rev === 'ok' ? 'missing' : rev);
      }
    }
    levels[ticker] = padLevels;
    review[ticker] = padReview;
  }

  const keep = Math.max(0, combinedDates.length - MAX_MERIDIAN_DATES);
  if (keep > 0) {
    for (const ticker of Object.keys(levels)) {
      levels[ticker] = levels[ticker].slice(keep);
      review[ticker] = review[ticker].slice(keep);
    }
  }
  return {
    broker_cutoff: { dates: combinedDates.slice(keep), levels },
    beta_review: review,
    beta_benchmark: historic.beta_benchmark,
    historical_prices: true,
  };
}
