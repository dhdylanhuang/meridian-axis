import { historicalInputs, mergeHistoricalWithCutoff } from "./meridian_history.mjs";
import gateway from './session_gateway.mjs';
import { readForecastInputs, summarizeForecastInputs } from './forecast_inputs.mjs';
import { portfolioChangesJSON, portfolioMeridianJSON, portfolioProjectionJSON, portfolioSectorRollupJSON, portfolioStressJSON, reconcileCashJSON } from './cash_reconciliation.mjs';
export { CashReconciliation } from './cash_reconciliation_rpc.mjs';

export default {
  scheduled: gateway.scheduled,
  async fetch(request, env) {
    const response = await gateway.fetch(request, env, portfolioChangesJSON, {
      forecastInputs: () => readForecastInputs(env, true),
      forecastCoverage: async () => summarizeForecastInputs(await readForecastInputs(env)),
      exportConfig: env.AXIS_EXPORT_CONFIG,
      exportEvidence: async inputs => {
        const start = inputs.changes.start.account_captured_at;
        const end = inputs.changes.end.account_captured_at;
        const weekly = Object.fromEntries((inputs.weekly ?? [])
          .filter(row => row.status === "observed").map(row => [row.date, row.account_captured_at]));
        const service = env.SYNC.get(env.SYNC.idFromName("shared-isa"));
        const reply = await service.fetch(new Request("https://sync.internal/export-evidence", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ start: start < end ? start : null, end, weekly,
            turnover_open: inputs.turnover_open, securities_gbp: inputs.changes.end.invested_value }),
        }));
        return reply.ok ? reply.json() : null;
      },
      meridian: async (snapshot, options) => {
        const holdings = Object.fromEntries(snapshot.positions
          .filter(row => typeof row.isin === 'string' && /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(row.isin))
          .map(row => [row.ticker, row.isin]));
        // Use the pinned London benchmark even when it is outside the current holdings.
        const benchmark = JSON.parse(env.FORECAST_PAIR_JSON || '{}').benchmark;
        const valid = benchmark?.isin === 'IE00BFMXXD54' && /^[A-Za-z0-9_.-]{1,128}$/.test(benchmark.ticker)
          && (!holdings[benchmark.ticker] || holdings[benchmark.ticker] === benchmark.isin);
        if (valid) holdings[benchmark.ticker] = benchmark.isin;
        const id = env.SYNC.idFromName("shared-isa");
        const service = env.SYNC.get(id);
        // Meridian and the AI brief explicitly request the same historical basis,
        // extended forward with Trading 212 22:00 UTC cutoff captures.
        if (valid && options.historical) {
          const [historicResult, cutoffResult] = await Promise.allSettled([
            historicalInputs(service, holdings, benchmark.ticker),
            service.fetch(new Request("https://sync.internal/cutoff-holdings", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ holdings, attribution_review: valid }),
            })).then(r => (r.ok ? r.json() : null)),
          ]);
          const historic = historicResult.status === "fulfilled" ? historicResult.value : null;
          const cutoff = cutoffResult.status === "fulfilled" ? cutoffResult.value : null;
          if (historic) {
            const {historical, ...view} = options;
            const combined = mergeHistoricalWithCutoff(historic, cutoff);
            return portfolioMeridianJSON(JSON.stringify({
              snapshot, now: new Date().toISOString(), ...view, ...combined,
            }));
          }
        }
        const reply = await env.SYNC.get(id).fetch(new Request("https://sync.internal/cutoff-holdings", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ holdings, attribution_review: valid }),
        }));
        let panel = reply.ok ? await reply.json() : {};
        if (!reply.ok && valid) {
          const fallback = await env.SYNC.get(id).fetch(new Request("https://sync.internal/cutoff-holdings", {
            method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({holdings}),
          }));
          if (fallback.ok) panel = await fallback.json();
        }
        const {review, ...broker_cutoff} = panel;
        const {historical, ...view} = options;
        return portfolioMeridianJSON(JSON.stringify({
          snapshot, broker_cutoff, beta_review: review || {}, beta_benchmark: valid ? benchmark.ticker : null, now: new Date().toISOString(), ...view,
        }));
      },
      projections: portfolioProjectionJSON,
      sectorRollup: portfolioSectorRollupJSON,
      "stress-tests": portfolioStressJSON,
    });
    if (new URL(request.url).pathname !== '/health' || !response.ok) return response;
    // Fixed operational self-check only. No caller data, database or real portfolio.
    let ready = false;
    try {
      const report = JSON.parse(reconcileCashJSON(JSON.stringify({
        schema_version:1, scope:{account_id:'synthetic-health',environment:'demo'},
        cutoff:'2000-01-01T00:00:00Z', observations:[], opening_cash:[], closing_cash:[],broker_cash:null,
      })));
      ready = report.method === 'cash_reconciliation_rust_v1';
    } catch {}
    const headers = new Headers(response.headers);
    headers.set('X-Meridian-Reconciliation', ready ? 'rust-wasm-ready' : 'unavailable');
    return new Response(response.body,{status:response.status,headers});
  },
};
