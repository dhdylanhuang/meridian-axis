import assert from "node:assert/strict";
import test from "node:test";
import { mergeHistoricalWithCutoff } from "../src/meridian_history.mjs";

test("mergeHistoricalWithCutoff appends post-backfill Trading 212 dates using anchor scaling", () => {
  const historic = {
    broker_cutoff: {
      dates: ["2026-12-03", "2026-12-04"],
      levels: {
        VUAGl_EQ: ["1000000", "1010000"],
        SHELl_EQ: ["2000000", "2020000"],
      },
    },
    beta_review: {
      VUAGl_EQ: ["ok", "ok"],
      SHELl_EQ: ["ok", "ok"],
    },
    beta_benchmark: "VUAGl_EQ",
    historical_prices: true,
  };
  const cutoff = {
    dates: ["2026-12-04", "2026-12-07", "2026-12-08"],
    levels: {
      VUAGl_EQ: ["101.00", "102.01", "103.0301"],
      SHELl_EQ: ["20.20", null, "20.402"],
      NEW_EQ: ["5.00", "5.10", "5.20"],
    },
    review: {
      VUAGl_EQ: ["ok", "ok", "ok"],
      SHELl_EQ: ["ok", "missing", "ok"],
      NEW_EQ: ["ok", "ok", "ok"],
    },
  };

  const merged = mergeHistoricalWithCutoff(historic, cutoff);
  assert.deepEqual(merged.broker_cutoff.dates, ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"]);
  assert.equal(merged.broker_cutoff.levels.VUAGl_EQ[2], "1020100.000000");
  assert.equal(merged.broker_cutoff.levels.VUAGl_EQ[3], "1030301.000000");
  assert.equal(merged.broker_cutoff.levels.SHELl_EQ[2], null);
  assert.equal(merged.broker_cutoff.levels.SHELl_EQ[3], "2040200.000000");
  assert.deepEqual(merged.beta_review.SHELl_EQ, ["ok", "ok", "missing", "ok"]);
  assert.deepEqual(merged.broker_cutoff.levels.NEW_EQ, [null, null, "5.10", "5.20"]);
  assert.deepEqual(merged.beta_review.NEW_EQ, ["missing", "missing", "ok", "ok"]);
});

test("mergeHistoricalWithCutoff caps combined dates at 253", () => {
  const dates = Array.from({ length: 253 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 0, 1 + i));
    return d.toISOString().slice(0, 10);
  });
  const historic = {
    broker_cutoff: {
      dates,
      levels: { VUAGl_EQ: dates.map(() => "1000000") },
    },
    beta_review: { VUAGl_EQ: dates.map(() => "ok") },
    beta_benchmark: "VUAGl_EQ",
    historical_prices: true,
  };
  const cutoff = {
    dates: [dates[252], "2026-12-15", "2026-12-16"],
    levels: { VUAGl_EQ: ["100", "101", "102"] },
    review: { VUAGl_EQ: ["ok", "ok", "ok"] },
  };
  const merged = mergeHistoricalWithCutoff(historic, cutoff);
  assert.equal(merged.broker_cutoff.dates.length, 253);
  assert.equal(merged.broker_cutoff.dates[0], dates[2]);
  assert.equal(merged.broker_cutoff.dates[252], "2026-12-16");
  assert.equal(merged.broker_cutoff.levels.VUAGl_EQ.length, 253);
});
