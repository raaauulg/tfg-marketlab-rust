//! The parameters and the injections as the API offers them: the catalogue of `marketlab_live::params`
//! with the defaults of each preset, the checks of a set of overrides (`POST /api/validate`, `respec`,
//! `POST /api/sessions`) and the ranges of the injections (`limits.inject` of `/api/meta`).

use marketlab_live::params::{self as catalog, Target};
use marketlab_live::Model;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

/// Nanoseconds in a second.
const SECOND_NS: i64 = 1_000_000_000;

/// Constant latency of a desk seat, both ways, unless `desk.latency` says otherwise (2 ms).
pub const SEAT_LATENCY_NS: i64 = 2_000_000;

/// Size of a desk order, in units of the base asset (0.01 to 50 BTC).
pub const ORDER_BASE: (f64, f64) = (0.01, 50.0);
/// Default desk order: 5 BTC at market.
pub const ORDER_DEFAULT_BASE: f64 = 5.0;
/// Magnitude of a perpetual shock, in basis points (either sign).
pub const SHOCK_BP: (f64, f64) = (1.0, 200.0);
/// Duration of a perpetual shock (absent = to the end of the tape).
pub const SHOCK_DURATION_NS: (i64, i64) = (SECOND_NS, 1_800 * SECOND_NS);
/// Default perpetual shock: -20 bp for 60 s, a step.
pub const SHOCK_DEFAULT: (f64, i64) = (-20.0, 60 * SECOND_NS);
/// Fraction of the groups a withdrawal takes away.
pub const WITHDRAWAL_FRACTION: (f64, f64) = (0.1, 1.0);
/// Duration of a withdrawal.
pub const WITHDRAWAL_DURATION_NS: (i64, i64) = (SECOND_NS, 300 * SECOND_NS);
/// Default withdrawal: half of the market makers for 10 s.
pub const WITHDRAWAL_DEFAULT: (f64, i64) = (0.5, 10 * SECOND_NS);
/// Groups a withdrawal takes by default.
pub const WITHDRAWAL_GROUPS: [&str; 2] = ["mm", "mmq"];

/// The defaults of every parameter for a preset: the keys of its configuration and sidecar
/// (`preset_values`), the seed of the session and the latency of the desk.
pub fn defaults(preset_values: &BTreeMap<String, f64>, seed: u64) -> BTreeMap<String, f64> {
    let mut d = preset_values.clone();
    d.insert("seed".into(), seed as f64);
    d.insert("desk.latency".into(), SEAT_LATENCY_NS as f64 / 1e6);
    d
}

/// The outcome of checking a set of overrides.
#[derive(Clone, Debug, Default)]
pub struct Checked {
    /// The values that differ from the preset, by id (the seed included).
    pub values: BTreeMap<String, f64>,
    /// `(param, message)` of every refused entry.
    pub errors: Vec<(Option<String>, String)>,
    /// Ids whose value lies outside the domain the model was validated on.
    pub outside: Vec<String>,
}

impl Checked {
    /// The errors as the API reports them: `[{param?, message}]`.
    pub fn errors_json(&self) -> Value {
        Value::Array(
            self.errors
                .iter()
                .map(|(p, m)| {
                    let mut o = Map::new();
                    if let Some(p) = p {
                        o.insert("param".into(), Value::from(p.clone()));
                    }
                    o.insert("message".into(), Value::from(m.clone()));
                    Value::Object(o)
                })
                .collect(),
        )
    }

    /// The errors in one line (for an `ack`).
    pub fn errors_text(&self) -> String {
        self.errors
            .iter()
            .map(|(_, m)| m.as_str())
            .collect::<Vec<_>>()
            .join("; ")
    }
}

/// Checks a set of overrides (`{id: value}`) against the catalogue of a model and the defaults of one of its
/// presets: every
/// entry is a known, editable parameter that the preset has, with a number of the right kind inside the
/// range of the controls. Values equal to the default are dropped. A fixed parameter is accepted with
/// its own value (no change; any other value is refused). Only the catalogue is consulted: the reader of
/// the simulator is the other half of the validation.
pub fn check_overrides(model: &dyn Model, defaults: &BTreeMap<String, f64>, raw: &Map<String, Value>) -> Checked {
    let mut out = Checked::default();
    for (id, v) in raw {
        let Some(x) = v.as_f64() else {
            out.errors
                .push((Some(id.clone()), format!("{id} must be a number, got {v}")));
            continue;
        };
        if model.param(id).is_some_and(|d| d.fixed.is_some()) && defaults.get(id) == Some(&x) {
            continue;
        }
        if let Err(m) = model.check(id, x) {
            out.errors.push((Some(id.clone()), m));
            continue;
        }
        let Some(d) = model.param(id) else {
            out.errors.push((Some(id.clone()), format!("unknown parameter {id:?}")));
            continue;
        };
        let Some(&default) = defaults.get(id) else {
            out.errors.push((
                Some(id.clone()),
                format!("{id} does not apply to this preset (its configuration has no such key)"),
            ));
            continue;
        };
        if catalog::outside_domain(d, x, default) {
            out.outside.push(id.clone());
        }
        if x != default {
            out.values.insert(id.clone(), x);
        }
    }
    out
}

/// The overrides of a session that patch the world (not the seed nor the desk), by the catalogue of the
/// session's model: a parameter the model does not have patches nothing (the checks refuse it first).
pub fn world_patches(model: &dyn Model, values: &BTreeMap<String, f64>) -> BTreeMap<String, f64> {
    values
        .iter()
        .filter(|(id, _)| model.param(id).is_some_and(|d| d.target.is_world_patch()))
        .map(|(k, &v)| (k.clone(), v))
        .collect()
}

/// The ids among `values` that lie outside the domain the session's model was validated on.
pub fn outside(model: &dyn Model, defaults: &BTreeMap<String, f64>, values: &BTreeMap<String, f64>) -> Vec<String> {
    values
        .iter()
        .filter(|(id, &x)| {
            model
                .param(id)
                .is_some_and(|d| defaults.get(*id).is_some_and(|&def| catalog::outside_domain(d, x, def)))
        })
        .map(|(id, _)| id.clone())
        .collect()
}

/// The controls of a preset for `/api/meta`: every parameter of the catalogue of its model the preset has,
/// in the order of the panel, with its default.
pub fn params_json(model: &dyn Model, defaults: &BTreeMap<String, f64>) -> Value {
    Value::Array(
        model
            .catalog()
            .iter()
            .filter_map(|d| {
                let default = *defaults.get(d.id)?;
                let mut v = catalog::describe(d, default);
                if d.target == Target::Seed {
                    // any seed the generator takes; the preset's is the one of the reference runs
                    v["calibrated"] = Value::Null;
                }
                Some(v)
            })
            .map(|mut v| {
                if let Some(o) = v.as_object_mut() {
                    o.retain(|_, x| !x.is_null());
                }
                v
            })
            .collect(),
    )
}

/// `limits.inject` of `/api/meta`.
pub fn inject_limits_json() -> Value {
    json!({
        "large_order": {
            "qty_base": [ORDER_BASE.0, ORDER_BASE.1],
            "note": "qty is sent in lots: qty_base / lot_size of the feed",
            "default": {"side": 1, "qty_base": ORDER_DEFAULT_BASE, "limit_price": null},
        },
        "perp_shock": {
            "bp_abs": [SHOCK_BP.0, SHOCK_BP.1],
            "duration_ns": [SHOCK_DURATION_NS.0, SHOCK_DURATION_NS.1],
            "ramp_ns": [0, SHOCK_DURATION_NS.1],
            "default": {"bp": SHOCK_DEFAULT.0, "duration_ns": SHOCK_DEFAULT.1, "ramp_ns": 0},
        },
        "liquidity_withdrawal": {
            "fraction": [WITHDRAWAL_FRACTION.0, WITHDRAWAL_FRACTION.1],
            "duration_ns": [WITHDRAWAL_DURATION_NS.0, WITHDRAWAL_DURATION_NS.1],
            "groups": WITHDRAWAL_GROUPS,
            "default": {"fraction": WITHDRAWAL_DEFAULT.0, "duration_ns": WITHDRAWAL_DEFAULT.1,
                        "groups": WITHDRAWAL_GROUPS},
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use marketlab_live::model::C99h1;

    #[test]
    fn overrides_are_checked_field_by_field_and_normalised() {
        let mut pv = BTreeMap::new();
        pv.insert("population.zi".to_string(), 150.0);
        pv.insert("mm.gain_fast".to_string(), 0.77);
        let d = defaults(&pv, 1);
        let raw = json!({"population.zi": 150, "mm.gain_fast": 0.97, "seed": 7, "desk.latency": "x",
                         "latency.slow": 50, "population.arb": 2})
        .as_object()
        .unwrap()
        .clone();
        let c = check_overrides(&C99h1, &d, &raw);
        assert_eq!(c.values.len(), 1, "{:?}", c.values);
        assert_eq!(c.values["seed"], 7.0);
        let mut params: Vec<&str> = c.errors.iter().filter_map(|(p, _)| p.as_deref()).collect();
        params.sort_unstable();
        assert_eq!(
            params,
            ["desk.latency", "latency.slow", "mm.gain_fast", "population.arb"]
        );
        assert!(c.errors_text().contains("endogeneity"));
        assert_eq!(c.errors_json().as_array().unwrap().len(), 4);
        let c = check_overrides(&C99h1, &d, json!({"population.zi": 300}).as_object().unwrap());
        assert!(c.errors.is_empty() && c.outside == ["population.zi"]);
        assert_eq!(world_patches(&C99h1, &c.values).len(), 1);
        // a fixed parameter with its own value is no change; with another, it is refused
        pv.insert("population.arb".to_string(), 1.0);
        let d = defaults(&pv, 1);
        let c = check_overrides(&C99h1, &d, json!({"population.arb": 1}).as_object().unwrap());
        assert!(c.errors.is_empty() && c.values.is_empty(), "{:?}", c.errors);
        let c = check_overrides(&C99h1, &d, json!({"population.arb": 2}).as_object().unwrap());
        assert_eq!(c.errors.len(), 1);
    }

    #[test]
    fn the_controls_carry_their_defaults() {
        let mut pv = BTreeMap::new();
        pv.insert("population.arb".to_string(), 1.0);
        pv.insert("zi.wakeup".to_string(), 0.2);
        let p = params_json(&C99h1, &defaults(&pv, 103));
        let ids: Vec<&str> = p
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["seed", "population.arb", "zi.wakeup", "desk.latency"]);
        assert_eq!(p[0]["default"], 103);
        assert!(p[0].get("calibrated").is_none());
        assert_eq!(p[1]["fixed"], true);
        assert_eq!(p[2]["calibrated"], json!([0.1, 0.4]));
        assert_eq!(p[3]["default"], 2.0);
    }
}
