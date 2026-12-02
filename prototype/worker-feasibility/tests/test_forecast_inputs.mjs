import test from 'node:test';
import assert from 'node:assert/strict';
import {readForecastInputs, summarizeForecastInputs} from '../src/forecast_inputs.mjs';

test('configured pair only, broker basis and missing scheduled marks', async () => {
  const legs = {holding:{ticker:'A', isin:'GB0000000001'},benchmark:{ticker:'B',isin:'GB0000000002'}};
  const dates = ['01','02','03','04','05','08','09'].map(d => '2026-06-'+d);
  const env = {FORECAST_PAIR_JSON:JSON.stringify(legs),SYNC:{idFromName:s=>s,get:()=>({
    async fetch(req) {
      assert.deepEqual(await req.json(),{holdings:{A:legs.holding.isin,B:legs.benchmark.isin}});
      return Response.json({dates,levels:{A:['10','11','12','13','14','15',null],B:Array(7).fill('9')}});
    }
  })}};
  const inputs = await readForecastInputs(env);
  assert.equal(inputs.basis,'broker_gbp_price_v1');
  assert.deepEqual(summarizeForecastInputs(inputs),{scheduled_sessions:7,matched_sessions:6,
    latest_matched_session:dates[5],matured_pairs:1});
  env.FORECAST_PAIR_JSON = '{}';
  await assert.rejects(readForecastInputs(env));
});
