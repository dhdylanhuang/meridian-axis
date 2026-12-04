use axis_reconciliation::changes::calculate_json;
use serde_json::{json, Value};

fn position(ticker: &str, quantity: &str, value: &str) -> Value {
    json!({"ticker":ticker,"quantity":quantity,"current_value":value,"account_currency":"GBP"})
}

fn snapshot(date: &str, positions: Vec<Value>, sector: Value) -> Value {
    json!({
        "date": date, "status": "observed", "portfolio_value":"1000","invested_value":"900",
        "positions":positions,"cash":{"availableToTrade":"100"},"allocations":{"sectors":sector}
    })
}

fn sector(value: &str) -> Value {
    json!({
        "classified":{"value":value}, "observed":{"value":value},
        "buckets":[{"label":"Technology","value":value,"members":{"A_EQ":{"value":value}}}]
    })
}

#[test]
fn offsets_exclude_trades_and_use_the_opening_sector_mix() {
    let opening = json!({
        "classified":{"value":"150"}, "observed":{"value":"300"},
        "buckets":[
            {"label":"ICB · Technology","value":"50","members":{"UP":{"value":"50"}}},
            {"label":"Baillie Gifford · Healthcare","value":"100","members":{"DOWN":{"value":"100"}}}
        ]
    });
    let result: Value = serde_json::from_str(&calculate_json(&json!({
        "start":snapshot("2026-12-03",vec![position("UP","1","100"),position("DOWN","1","100"),position("TRADE","1","100")],opening),
        "end":snapshot("2026-12-04",vec![position("UP","1","130"),position("DOWN","1","50"),position("TRADE","2","200")],sector("0"))
    }).to_string()).unwrap()).unwrap();
    let offsets = &result["offsets"];
    assert_eq!(offsets["gains_gbp"], "30");
    assert_eq!(offsets["losses_gbp"], "-50");
    assert_eq!(offsets["net_gbp"], "-20");
    assert_eq!(offsets["loss_offset_pct"], "60");
    assert_eq!(offsets["excluded"], 1);
    assert_eq!(offsets["sector_coverage_pct"], "75");
    assert_eq!(offsets["holdings"].as_array().unwrap().len(), 2);
    assert_eq!(
        offsets["sectors"],
        json!([
            {"label":"Information Technology","change_gbp":"15","members":[{"ticker":"UP","change_gbp":"15"}]},
            {"label":"Health Care","change_gbp":"-50","members":[{"ticker":"DOWN","change_gbp":"-50"}]}
        ])
    );
}

#[test]
fn ranks_signed_changes_and_links_saved_contributions() {
    let report: Value = serde_json::from_str(&calculate_json(&json!({
        "start": snapshot("2026-11-19", vec![position("A_EQ","2","200.0001"),position("B_EQ","1","100")], sector("200.0001")),
        "end": snapshot("2026-11-20", vec![position("A_EQ","3","230"), position("C_EQ","2","50")], sector("230"))
    }).to_string()).unwrap()).unwrap();
    let rows = report["holdings"].as_array().unwrap();
    assert_eq!(
        rows.iter()
            .map(|row| row["ticker"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["C_EQ", "A_EQ", "B_EQ"]
    );
    assert_eq!(rows[0]["status"], "added");
    assert_eq!(rows[0]["value_change"], "50");
    assert_eq!(rows[1]["status"], "quantity_changed");
    assert_eq!(rows[1]["value_change"], "29.9999");
    assert_eq!(rows[1]["end"]["weight_pct"], "23");
    assert_eq!(rows[2]["status"], "closed");
    assert_eq!(rows[2]["value_change"], "-100");
    assert_eq!(rows[2]["end"]["quantity"], "0");
    assert_eq!(report["start"]["portfolio_denominator"], "1000");
    assert_eq!(report["top_five"]["weight_change_pp"], "-2");
    assert_eq!(report["cash"][0]["weight_change_pp"], "0");
    let sectors = &report["allocations"][0];
    assert_eq!(sectors["start_classified"], "200.0001");
    assert_eq!(sectors["buckets"][0]["weight_change_pp"], "3");
    assert_eq!(sectors["buckets"][0]["members"][0]["ticker"], "A_EQ");
    assert_eq!(report["allocations"][1]["comparable"], false);
}

#[test]
fn compares_broad_sectors_and_merges_each_holding_contribution() {
    let start = json!({
        "classified":{"value":"50"}, "observed":{"value":"90"},
        "buckets":[
            {"label":"J.P. Morgan · Pharmaceutical/Medical Technology","value":"20.25",
                "members":{"FUND_EQ":{"value":"20.25"}}},
            {"label":"J.P. Morgan · Health Services & Systems","value":"19.75",
                "members":{"FUND_EQ":{"value":"19.75"}}},
            {"label":"Baillie Gifford · Healthcare","value":"10",
                "members":{"TRUST_EQ":{"value":"10"}}},
            {"label":null,"value":"40","members":{}}
        ]
    });
    let end = json!({
        "classified":{"value":"65"}, "observed":{"value":"100"},
        "buckets":[
            {"label":"Health Care","value":"15","members":{"TRUST_EQ":{"value":"15"}}},
            {"label":"J.P. Morgan · Health Services & Systems","value":"50",
                "members":{"FUND_EQ":{"value":"50"}}},
            {"label":null,"value":"35","members":{}}
        ]
    });
    let report: Value = serde_json::from_str(&calculate_json(&json!({
        "start": snapshot("2026-11-19", vec![position("FUND_EQ","1","65"), position("TRUST_EQ","1","25")], start),
        "end": snapshot("2026-11-20", vec![position("FUND_EQ","1","70"), position("TRUST_EQ","1","30")], end)
    }).to_string()).unwrap()).unwrap();
    let sectors = &report["allocations"][0];
    assert_eq!(sectors["start_classified"], "50");
    assert_eq!(sectors["end_observed"], "100");
    let buckets = sectors["buckets"].as_array().unwrap();
    assert_eq!(buckets.len(), 2);
    assert!(buckets[0]["label"].is_null());
    assert_eq!(buckets[1], json!({
        "label":"Health Care","start_value":"50","end_value":"65","value_change":"15",
        "start_weight_pct":"5","end_weight_pct":"6.5","weight_change_pp":"1.5",
        "members":[
            {"ticker":"FUND_EQ","start_value":"40","end_value":"50"},
            {"ticker":"TRUST_EQ","start_value":"10","end_value":"15"}
        ]
    }));
}

#[test]
fn preserves_a_missing_endpoint_without_treating_it_as_an_empty_portfolio() {
    let report: Value = serde_json::from_str(
        &calculate_json(
            &json!({
                "start": {"date":"2026-11-19","status":"missing"},
                "end": snapshot("2026-11-20", vec![position("A_EQ","1","200")], sector("200"))
            })
            .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(report["start"]["status"], "missing");
    assert_eq!(report["end"]["status"], "observed");
    assert_eq!(report["holdings"], json!([]));
    assert!(report["top_five"].is_null());
}
