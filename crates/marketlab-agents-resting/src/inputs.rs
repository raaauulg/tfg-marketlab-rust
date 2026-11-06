//! Loaders of the input files of the resting population and the event taker (SHA-256 of the
//! stored bytes, gunzip if `.gz`, strict JSON) with their validations: the resting inputs
//! ([`RestingInputs`]), the gap-conditioning grids ([`GapGrids`]), the renewal-by-move table
//! ([`RenewalByMove`]), the event taker's `mt_ppm` table ([`EventTakerInputs`]), the aggressor
//! sizes and the conditional-event file ([`ArbConditional`]).

use crate::common::*;
use anyhow::{anyhow, bail, Context, Result};
use marketlab_config::Ratio;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// A verified, parsed document and its digest.
type CachedDoc = (Rc<Value>, String);

/// Read `path`, check its SHA-256 (of the stored bytes), gunzip a `.gz` and parse strict JSON.
/// Returns the document and the digest.
///
/// # Errors
/// Returns an error if the file cannot be read, its SHA-256 differs from `sha256` or the content is not strict JSON.
pub fn read_checked_json(path: &str, sha256: &str, label: &str) -> Result<(Rc<Value>, String)> {
    // The same inputs file is often read by several groups (the resting population and event_taker share
    // the resting inputs): the verified, parsed document is cached per (path, sha256) for the process.
    // The cache only skips repeated work: the bytes are verified against the same sha256.
    thread_local! {
        static CACHE: RefCell<HashMap<(String, String), CachedDoc>> = RefCell::new(HashMap::new());
    }
    let key = (path.to_string(), sha256.to_lowercase());
    if let Some(hit) = CACHE.with(|c| c.borrow().get(&key).cloned()) {
        return Ok(hit);
    }
    let raw = std::fs::read(path).with_context(|| format!("{label} {path:?}: cannot read"))?;
    let digest = hex::encode(Sha256::digest(&raw));
    if digest != sha256.to_lowercase() {
        bail!("{label} {path:?}: sha256 mismatch (configured {sha256}, file {digest})");
    }
    let bytes = if path.ends_with(".gz") {
        use std::io::Read;
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&raw[..])
            .read_to_end(&mut out)
            .map_err(|e| anyhow!("{label} {path:?}: invalid gzip ({e})"))?;
        out
    } else {
        raw
    };
    let doc: Value = serde_json::from_slice(&bytes).map_err(|e| anyhow!("{label} {path:?}: not valid JSON ({e})"))?;
    let out = (Rc::new(doc), digest);
    CACHE.with(|c| c.borrow_mut().insert(key, out.clone()));
    Ok(out)
}

fn need<'a>(doc: &'a Value, label: &str, path: &[&str]) -> Result<&'a Value> {
    let mut cur = doc;
    for (i, k) in path.iter().enumerate() {
        cur = cur
            .as_object()
            .and_then(|m| m.get(*k))
            .ok_or_else(|| anyhow!("{label}: missing key {:?} ({k:?})", path[..=i].join(".")))?;
    }
    Ok(cur)
}

/// A JSON number as `f64`.
fn num(v: &Value, what: &str) -> Result<f64> {
    v.as_f64().ok_or_else(|| anyhow!("{what}: not a number ({v})"))
}

/// A JSON number as an integer (floats truncate toward zero).
fn json_int(v: &Value, what: &str) -> Result<i64> {
    if let Some(i) = v.as_i64() {
        return Ok(i);
    }
    let f = num(v, what)?;
    Ok(f.trunc() as i64)
}

fn grid_at(doc: &Value, label: &str, path: &[&str]) -> Result<Grid> {
    let v = need(doc, label, path)?;
    let a = v.as_array().filter(|a| a.len() == GRID_POINTS).ok_or_else(|| {
        anyhow!(
            "{label}: {:?} must be a list of {GRID_POINTS} quantiles ({:?})",
            path.join("."),
            path[path.len() - 1]
        )
    })?;
    let g: Vec<f64> = a.iter().map(|x| num(x, label)).collect::<Result<_>>()?;
    Ok(g.into())
}

fn rows_of(obs: &Value, label: &str, where_: &str, check_rows: bool) -> Result<Rows> {
    let a = obs
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| anyhow!("{label}: {where_} must be non-empty"))?;
    let mut out = Vec::with_capacity(a.len());
    for r in a {
        let r = match r.as_array() {
            Some(r) if !check_rows || r.len() == 3 => r,
            _ => bail!("{label}: {where_} rows must be [x, q_u, w]"),
        };
        if r.len() < 3 {
            bail!("{label}: {where_} rows must be [x, q_u, w]");
        }
        out.push((json_int(&r[0], label)?, num(&r[1], label)?, num(&r[2], label)?));
    }
    Ok(out.into())
}

/// Index of a net-change cell by side, sign, age and queue bucket.
#[inline]
pub fn nc_idx(side: usize, sign: usize, age: usize, bucket: usize) -> usize {
    ((side * 4 + sign) * 2 + age) * 8 + bucket
}
/// Index of a trade-conditioned net-change cell.
#[inline]
pub fn tr_idx(side: usize, sign: usize, age: usize, bucket: usize, tr: usize) -> usize {
    nc_idx(side, sign, age, bucket) * 2 + tr
}
/// Index of an event-response cell by side, move class and queue bucket.
#[inline]
pub fn ev_idx(side: usize, mv: usize, bucket: usize) -> usize {
    (side * 3 + mv) * 8 + bucket
}
/// Index of a cell by side and sign.
#[inline]
pub fn ss_idx(side: usize, sign: usize) -> usize {
    side * 4 + sign
}

/// The measured inputs of the resting population. Grids are indexed with [`nc_idx`] / [`tr_idx`] /
/// [`ev_idx`] / [`ss_idx`]; sides of `q2` are the improving side.
#[derive(Clone, Debug)]
pub struct RestingInputs {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of the stored bytes.
    pub sha256: String,
    /// Queue unit in lots.
    pub u_lots: i64,
    /// `dust_lots[side] = [d1, d2]`.
    pub dust_lots: [[i64; 2]; 2],
    /// Order-size grid: `(probability, USDT)` points; orders are drawn log-linearly between them.
    pub e2_grid: Vec<(f64, f64)>,
    /// Net queue change (in units of `u`) by [`nc_idx`].
    pub net_change: Vec<Grid>,
    /// Renewal rows by [`ss_idx`].
    pub renewal: Vec<Rows>,
    /// Gap-closing quantity (in units of `u`) by [`ss_idx`].
    pub q2: Vec<Grid>,
    /// Net change excluding event periods, by [`nc_idx`] (event response).
    pub net_change_ex_event: Option<Vec<Grid>>,
    /// Event response (fraction of the queue) by [`ev_idx`].
    pub event_response: Option<Vec<Grid>>,
    /// Trade-conditioned net change by [`tr_idx`].
    pub net_change_tr: Option<Vec<Grid>>,
    /// Trade-conditioned net change excluding event periods, by [`tr_idx`].
    pub net_change_ex_event_tr: Option<Vec<Grid>>,
    /// Observed renewal rows by [`ss_idx`].
    pub renewal_observed: Option<Vec<Rows>>,
}

/// Which optional blocks of the inputs to read (`load_resting_inputs` keyword arguments with an
/// explicit `True` / `False`, as `RestingPopulationParams.from_group_config` passes them).
#[derive(Clone, Copy, Debug, Default)]
pub struct InputBlocks {
    /// Load the event-response blocks.
    pub event_blocks: bool,
    /// Load the trade-conditioned net change.
    pub net_change_tr: bool,
    /// Load the trade-conditioned net change excluding events.
    pub net_change_ex_event_tr: bool,
    /// Load the observed renewal rows.
    pub renewal_observed: bool,
}

fn tr_table(doc: &Value, name: &str) -> Result<Vec<Grid>> {
    let l = "resting inputs";
    let mut out = Vec::with_capacity(256);
    need(doc, l, &[name])?;
    for side in SIDES {
        for sign in SIGNS {
            for age in AGES {
                for b in BUCKETS {
                    for tr in TRS {
                        out.push(grid_at(doc, l, &[name, side, sign, age, b, tr, "grid_u"])?);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// `load_resting_inputs(path, sha256, **blocks)`.
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
pub fn load_resting_inputs(path: &str, sha256: &str, blocks: InputBlocks) -> Result<RestingInputs> {
    let (doc, digest) = read_checked_json(path, sha256, "resting inputs")?;
    let l = "resting inputs";
    let u_lots = json_int(need(&doc, l, &["meta", "u_lots"])?, l)?;
    if u_lots != U_LOTS {
        bail!("resting inputs: meta.u_lots must be {U_LOTS}, got {u_lots} ('u_lots')");
    }
    let mut dust = [[0i64; 2]; 2];
    for (s, side) in SIDES.iter().enumerate() {
        let pair = need(&doc, l, &["dust_lots", side])?;
        let p = pair
            .as_array()
            .filter(|a| a.len() == 2)
            .ok_or_else(|| anyhow!("resting inputs: dust_lots.{side} must be [d1, d2] ({side:?})"))?;
        dust[s] = [json_int(&p[0], l)?, json_int(&p[1], l)?];
    }
    let e2_raw = need(&doc, l, &["sizes_e2", "grid"])?
        .as_array()
        .filter(|a| a.len() >= 2)
        .ok_or_else(|| anyhow!("resting inputs: sizes_e2.grid must list at least two points ('grid')"))?;
    let mut e2 = Vec::new();
    for p in e2_raw {
        let p = p
            .as_array()
            .filter(|a| a.len() == 2)
            .ok_or_else(|| anyhow!("resting inputs: sizes_e2.grid points must be [p, usdt]"))?;
        e2.push((num(&p[0], l)?, num(&p[1], l)?));
    }
    let mut net = Vec::with_capacity(128);
    let mut renewal = Vec::with_capacity(8);
    let mut q2 = Vec::with_capacity(8);
    for side in SIDES {
        need(&doc, l, &["net_change", side])?;
        need(&doc, l, &["renewal", side])?;
        need(&doc, l, &["q2_new_touch", side])?;
        for sign in SIGNS {
            need(&doc, l, &["net_change", side, sign])?;
            for age in AGES {
                need(&doc, l, &["net_change", side, sign, age])?;
                for b in BUCKETS {
                    net.push(grid_at(&doc, l, &["net_change", side, sign, age, b, "grid_u"])?);
                }
            }
            let obs = need(&doc, l, &["renewal", side, sign, "obs"])?;
            renewal.push(rows_of(obs, l, &format!("renewal.{side}.{sign}.obs"), false)?);
            q2.push(grid_at(&doc, l, &["q2_new_touch", side, sign, "grid_u"])?);
        }
    }
    let (mut net_ex, mut ev) = (None, None);
    if blocks.event_blocks {
        let mut ne = Vec::with_capacity(128);
        let mut eg = Vec::with_capacity(48);
        need(&doc, l, &["net_change_ex_event"])?;
        need(&doc, l, &["event_response"])?;
        for side in SIDES {
            for sign in SIGNS {
                for age in AGES {
                    for b in BUCKETS {
                        ne.push(grid_at(
                            &doc,
                            l,
                            &["net_change_ex_event", side, sign, age, b, "grid_u"],
                        )?);
                    }
                }
            }
            for mv in MOVES {
                for b in BUCKETS {
                    eg.push(grid_at(&doc, l, &["event_response", side, mv, b, "grid_r"])?);
                }
            }
        }
        net_ex = Some(ne);
        ev = Some(eg);
    }
    let tr_plain = if blocks.net_change_tr {
        Some(tr_table(&doc, "net_change_tr")?)
    } else {
        None
    };
    let tr_ex = if blocks.net_change_ex_event_tr {
        Some(tr_table(&doc, "net_change_ex_event_tr")?)
    } else {
        None
    };
    let observed = if blocks.renewal_observed {
        need(&doc, l, &["renewal_observed", "v_sign"])?;
        let mut o = Vec::with_capacity(8);
        for side in SIDES {
            for sign in SIGNS {
                let obs = need(&doc, l, &["renewal_observed", "v_sign", side, sign, "obs"])?;
                o.push(rows_of(
                    obs,
                    l,
                    &format!("renewal_observed.v_sign.{side}.{sign}.obs"),
                    true,
                )?);
            }
        }
        Some(o)
    } else {
        None
    };
    Ok(RestingInputs {
        path: path.to_string(),
        sha256: digest,
        u_lots,
        dust_lots: dust,
        e2_grid: e2,
        net_change: net,
        renewal,
        q2,
        net_change_ex_event: net_ex,
        event_response: ev,
        net_change_tr: tr_plain,
        net_change_ex_event_tr: tr_ex,
        renewal_observed: observed,
    })
}

// ------------------------------------------------------------------- gap and renewal files

/// Schema identifier of the gap-grid file (part of the file format).
pub const GAP_SCHEMA: &str = "s7b-gap-grids-v1";
/// Schema identifier of the renewal-by-move file (part of the file format).
pub const RENEWAL_BY_MOVE_SCHEMA: &str = "s7b-renewal-by-move-v1";
/// Reference-move signs of the gap grids.
pub const GAP_SIGNS: [&str; 3] = ["up", "down", "none"];

/// Bucketing variant of the gap grids.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GapVariant {
    /// Neutral plus favourable and three adverse buckets.
    A,
    /// Neutral plus favourable and one adverse bucket.
    B,
}

impl GapVariant {
    /// The variant letter as written in the file.
    pub fn name(self) -> &'static str {
        match self {
            GapVariant::A => "A",
            GapVariant::B => "B",
        }
    }
    /// Names of the gap buckets: `neutral` first, then the variant's buckets.
    pub fn bucket_names(self) -> &'static [&'static str] {
        match self {
            GapVariant::A => &["neutral", "fav", "adv1", "adv2", "adv3"],
            GapVariant::B => &["neutral", "fav", "adv"],
        }
    }
    fn n_edges(self) -> usize {
        match self {
            GapVariant::A => 3,
            GapVariant::B => 1,
        }
    }
}

/// The gap-conditioning file: `cells[(gap bucket index in bucket_names, side, sign, age, queue bucket)]`.
#[derive(Clone, Debug)]
pub struct GapGrids {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of the stored bytes.
    pub sha256: String,
    /// Bucketing variant.
    pub variant: GapVariant,
    /// Offset between the reference price and the traded price, in ticks.
    pub base_ticks: i64,
    /// Bucket edges in ticks.
    pub edge_ticks: Vec<i64>,
    /// Grids by `(gap bucket, side, sign, age, queue bucket)`.
    pub cells: HashMap<(usize, usize, usize, usize, usize), Grid>,
}

fn real(v: &Value) -> bool {
    v.is_number() && v.as_f64().is_some_and(f64::is_finite)
}

fn entries<'a>(
    node: &'a Value,
    known: &[&str],
    where_: &str,
    label: &str,
) -> Result<&'a serde_json::Map<String, Value>> {
    let m = node
        .as_object()
        .ok_or_else(|| anyhow!("{label}: {where_} must be a mapping"))?;
    for k in m.keys() {
        if !known.contains(&k.as_str()) {
            bail!(
                "{label}: unknown key {k:?} at {where_} (known: {}) ({k:?})",
                known.join(", ")
            );
        }
    }
    Ok(m)
}

fn optional_count(cell: &Value, key: &str, where_: &str, label: &str) -> Result<()> {
    if let Some(v) = cell.get(key) {
        if !(v.is_i64() || v.is_u64()) || v.as_i64().is_some_and(|x| x < 0) {
            bail!("{label}: {where_}.{key} must be a non-negative integer ({key:?})");
        }
    }
    Ok(())
}

fn cell_node<'a>(node: &'a Value, where_: &str, label: &str) -> Result<&'a Value> {
    if !node.is_object() {
        bail!("{label}: {where_} must be a cell mapping");
    }
    optional_count(node, "n", where_, label)?;
    Ok(node)
}

/// Gap bucket edges in ticks: `floor(bps * start / 10^4)` computed exactly from the decimal text of `bps`.
///
/// # Errors
/// Returns an error if an edge is not a decimal number.
pub fn gap_edge_ticks(edges_bps: &[Value], start_price_ticks: i64) -> Result<Vec<i64>> {
    edges_bps
        .iter()
        .map(|e| {
            let r = match e.as_i64() {
                Some(i) => Ratio::from_int(i as i128),
                None => Ratio::from_f64_repr(e.as_f64().ok_or_else(|| anyhow!("edge not a number"))?)?,
            };
            Ok(r.mul(Ratio::from_int(start_price_ticks as i128))
                .div(Ratio::from_int(10_000))
                .floor() as i64)
        })
        .collect()
}

/// `load_gap_grids(path, sha256, base_ticks, start_price_ticks)`.
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn load_gap_grids(path: &str, sha256: &str, base_ticks: i64, start_price_ticks: i64) -> Result<GapGrids> {
    let (doc, _) = read_checked_json(path, sha256, "gap_conditioning file")?;
    let label = format!("gap_conditioning file {path:?}");
    if !doc.is_object() {
        bail!("{label}: the document must be a JSON object");
    }
    if doc.get("schema").and_then(Value::as_str) != Some(GAP_SCHEMA) {
        bail!(
            "{label}: schema must be {GAP_SCHEMA:?}, got {:?} ('schema')",
            doc.get("schema")
        );
    }
    let variant = match doc.get("variant").and_then(Value::as_str) {
        Some("A") => GapVariant::A,
        Some("B") => GapVariant::B,
        other => bail!("{label}: variant must be one of ('A', 'B'), got {other:?} ('variant')"),
    };
    let edges = doc.get("edges_bps").and_then(Value::as_array);
    let ok = edges.is_some_and(|e| {
        e.len() == variant.n_edges()
            && e.iter().all(|x| real(x) && x.as_f64().unwrap() > 0.0)
            && e.windows(2).all(|w| w[0].as_f64().unwrap() < w[1].as_f64().unwrap())
    });
    if !ok {
        bail!(
            "{label}: edges_bps must list {} positive, strictly increasing numbers for variant {} ('edges_bps')",
            variant.n_edges(),
            variant.name()
        );
    }
    let edges = edges.unwrap();
    let edge_ticks = gap_edge_ticks(edges, start_price_ticks)?;
    if edge_ticks[0] < 1 {
        bail!("{label}: the first edge is below one tick at the start price {start_price_ticks} ('edges_bps')");
    }
    optional_count(&doc, "min_n", "<root>", &label)?;
    let root = "net_change_ex_event_gap";
    let node = doc.get(root).ok_or_else(|| anyhow!("{label}: missing key {root:?}"))?;
    let names = variant.bucket_names();
    let mut cells = HashMap::new();
    for (bucket, by_side) in entries(node, &names[1..], root, &label)? {
        let gb = index_of(names, bucket).unwrap();
        let w1 = format!("{root}.{bucket}");
        for (side, by_sign) in entries(by_side, &SIDES, &w1, &label)? {
            let w2 = format!("{w1}.{side}");
            for (sign, by_age) in entries(by_sign, &GAP_SIGNS, &w2, &label)? {
                let w3 = format!("{w2}.{sign}");
                for (age, by_queue) in entries(by_age, &AGES, &w3, &label)? {
                    let w4 = format!("{w3}.{age}");
                    for (queue, cell) in entries(by_queue, &BUCKETS, &w4, &label)? {
                        let where_ = format!("{w4}.{queue}");
                        let cell = cell_node(cell, &where_, &label)?;
                        let g = cell
                            .get("grid_u")
                            .ok_or_else(|| anyhow!("{label}: missing key '{where_}.grid_u'"))?;
                        let g = g.as_array().filter(|a| a.len() == GRID_POINTS).ok_or_else(|| {
                            anyhow!("{label}: '{where_}.grid_u' must be a list of {GRID_POINTS} quantiles")
                        })?;
                        if !g.iter().all(real) {
                            bail!("{label}: '{where_}.grid_u' must hold finite numbers only");
                        }
                        let grid: Vec<f64> = g.iter().map(|x| x.as_f64().unwrap()).collect();
                        let key = (
                            gb,
                            index_of(&SIDES, side).unwrap(),
                            index_of(&GAP_SIGNS, sign).unwrap(),
                            index_of(&AGES, age).unwrap(),
                            index_of(&BUCKETS, queue).unwrap(),
                        );
                        cells.insert(key, grid.into());
                    }
                }
            }
        }
    }
    Ok(GapGrids {
        path: path.to_string(),
        sha256: sha256.to_lowercase(),
        variant,
        base_ticks,
        edge_ticks,
        cells,
    })
}

/// The renewal-by-move file: `cells[(move, side, sign)]` = renewal rows.
#[derive(Clone, Debug)]
pub struct RenewalByMove {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of the stored bytes.
    pub sha256: String,
    /// Renewal rows by `(move, side, sign)`.
    pub cells: HashMap<(usize, usize, usize), Rows>,
}

/// `load_renewal_by_move(path, sha256)`.
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn load_renewal_by_move(path: &str, sha256: &str) -> Result<RenewalByMove> {
    let (doc, _) = read_checked_json(path, sha256, "renewal_by_move file")?;
    let label = format!("renewal_by_move file {path:?}");
    if !doc.is_object() {
        bail!("{label}: the document must be a JSON object");
    }
    if doc.get("schema").and_then(Value::as_str) != Some(RENEWAL_BY_MOVE_SCHEMA) {
        bail!(
            "{label}: schema must be {RENEWAL_BY_MOVE_SCHEMA:?}, got {:?} ('schema')",
            doc.get("schema")
        );
    }
    let root = "renewal_observed_by_move";
    let node = doc.get(root).ok_or_else(|| anyhow!("{label}: missing key {root:?}"))?;
    let mut cells = HashMap::new();
    for (mv, by_side) in entries(node, &MOVES, root, &label)? {
        let w1 = format!("{root}.{mv}");
        for (side, by_sign) in entries(by_side, &SIDES, &w1, &label)? {
            let w2 = format!("{w1}.{side}");
            for (sign, cell) in entries(by_sign, &GAP_SIGNS, &w2, &label)? {
                let where_ = format!("{w2}.{sign}");
                let cell = cell_node(cell, &where_, &label)?;
                let obs = cell
                    .get("obs")
                    .ok_or_else(|| anyhow!("{label}: missing key '{where_}.obs'"))?;
                let a = obs
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(|| anyhow!("{label}: '{where_}.obs' must be a non-empty list of [x, q_u, w]"))?;
                let mut rows = Vec::with_capacity(a.len());
                for r in a {
                    let r = r
                        .as_array()
                        .filter(|r| r.len() == 3 && r.iter().all(real))
                        .ok_or_else(|| {
                            anyhow!("{label}: '{where_}.obs' rows must be [x, q_u, w] with finite numbers")
                        })?;
                    let (x, q, w) = (r[0].as_f64().unwrap(), r[1].as_f64().unwrap(), r[2].as_f64().unwrap());
                    if x != x.trunc() || q < 0.0 || w < 0.0 {
                        bail!("{label}: '{where_}.obs' rows need an integral x, q_u >= 0 and w >= 0");
                    }
                    rows.push((json_int(&r[0], &label)?, q, w));
                }
                if fsum(rows.iter().map(|r| r.2)) <= 0.0 {
                    bail!("{label}: '{where_}.obs' needs a positive total weight");
                }
                cells.insert(
                    (
                        index_of(&MOVES, mv).unwrap(),
                        index_of(&SIDES, side).unwrap(),
                        index_of(&GAP_SIGNS, sign).unwrap(),
                    ),
                    rows.into(),
                );
            }
        }
    }
    Ok(RenewalByMove {
        path: path.to_string(),
        sha256: sha256.to_lowercase(),
        cells,
    })
}

// --------------------------------------------------------------------------- event taker

/// `EventTakerInputs`: `mt_ppm[ev_idx(side, move, bucket)] = round(mean_traded * 1e6)` (half to
/// even) of the anchor of each cell (`merged_into` resolved).
#[derive(Clone, Debug)]
pub struct EventTakerInputs {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of the stored bytes.
    pub sha256: String,
    /// Mean traded fraction in ppm by [`ev_idx`].
    pub mt_ppm: Vec<i64>,
}

fn cell_key(target: &Value) -> Option<(usize, usize, usize)> {
    let a = target.as_array().filter(|a| a.len() == 3)?;
    Some((
        index_of(&SIDES, a[0].as_str()?)?,
        index_of(&MOVES, a[1].as_str()?)?,
        index_of(&BUCKETS, a[2].as_str()?)?,
    ))
}

fn resolve_chain(link: &[Option<usize>], start: usize, what: &str) -> Result<usize> {
    let mut cur = start;
    for _ in 0..=link.len() {
        match link[cur] {
            None => return Ok(cur),
            Some(n) => cur = n,
        }
    }
    bail!("{what}: merged_into of cell {start} loops ('merged_into')")
}

/// `load_event_taker_inputs(path, sha256)`.
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
pub fn load_event_taker_inputs(path: &str, sha256: &str) -> Result<EventTakerInputs> {
    let (doc, digest) = read_checked_json(path, sha256, "event_taker inputs")?;
    let l = "event_taker inputs";
    let mut raw = vec![0i64; 48];
    let mut link: Vec<Option<usize>> = vec![None; 48];
    need(&doc, l, &["event_response"])?;
    for (s, side) in SIDES.iter().enumerate() {
        for (m, mv) in MOVES.iter().enumerate() {
            for (b, bucket) in BUCKETS.iter().enumerate() {
                let cell = need(&doc, l, &["event_response", side, mv, bucket])?;
                let where_ = format!("event_response.{side}.{mv}.{bucket}");
                if !cell.is_object() {
                    bail!("{l}: {where_} must be a mapping ({bucket:?})");
                }
                let mt = need(&doc, l, &["event_response", side, mv, bucket, "mean_traded"])?;
                let x = mt
                    .as_f64()
                    .filter(|x| mt.is_number() && x.is_finite() && *x >= 0.0)
                    .ok_or_else(|| {
                        anyhow!("{l}: {where_}.mean_traded must be a finite number >= 0, got {mt} ('mean_traded')")
                    })?;
                raw[ev_idx(s, m, b)] = (x * 1e6).round_ties_even() as i64;
                let target = need(&doc, l, &["event_response", side, mv, bucket, "merged_into"])?;
                if !target.is_null() {
                    let k = cell_key(target).ok_or_else(|| anyhow!("{l}: {where_}.merged_into must be null or the key [side, move, bucket] of an existing cell, got {target} ('merged_into')"))?;
                    link[ev_idx(s, m, b)] = Some(ev_idx(k.0, k.1, k.2));
                }
            }
        }
    }
    let mut mt_ppm = vec![0i64; 48];
    for k in 0..48 {
        mt_ppm[k] = raw[resolve_chain(&link, k, l)?];
    }
    Ok(EventTakerInputs {
        path: path.to_string(),
        sha256: digest,
        mt_ppm,
    })
}

/// `load_aggressor_sizes`: the 1 001 positive non-decreasing USDT quantiles (`quantiles`).
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
pub fn load_aggressor_sizes(path: &str, sha256: &str) -> Result<Vec<f64>> {
    let (doc, _) = read_checked_json(path, sha256, "event_taker aggressor_sizes")?;
    let q = doc
        .get("quantiles")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("event_taker aggressor_sizes {path:?}: no valid 'quantiles' list"))?;
    let grid: Vec<f64> = q
        .iter()
        .map(|x| {
            x.as_f64()
                .ok_or_else(|| anyhow!("event_taker aggressor_sizes {path:?}: no valid 'quantiles' list"))
        })
        .collect::<Result<_>>()?;
    if grid.len() != GRID_POINTS {
        bail!(
            "event_taker aggressor_sizes: 'quantiles' must have {GRID_POINTS} values, got {}",
            grid.len()
        );
    }
    if !grid.iter().all(|g| g.is_finite() && *g > 0.0) {
        bail!("event_taker aggressor_sizes: 'quantiles' must be finite and > 0");
    }
    if grid.windows(2).any(|w| w[1] < w[0]) {
        bail!("event_taker aggressor_sizes: 'quantiles' must be non-decreasing");
    }
    Ok(grid)
}

/// One anchor cell of `arb_conditional`.
#[derive(Clone, Debug)]
pub struct ArbCell {
    /// Number of observations of the cell.
    pub n: i64,
    /// Edges of the response classes.
    pub edges: Vec<f64>,
    /// Probability of depleting the touch per class, in ppm.
    pub p_dep_ppm: Vec<i64>,
    /// Timing grids per class.
    pub t_grids: Vec<Vec<f64>>,
}

/// The `arb_conditional` file: `anchor[ev_idx]` is the anchor key of each cell, `cells[anchor]`.
#[derive(Clone, Debug)]
pub struct ArbConditional {
    /// Path of the file.
    pub path: String,
    /// SHA-256 of the stored bytes.
    pub sha256: String,
    /// Anchor cell of each cell (merged cells point to their anchor).
    pub anchor: Vec<usize>,
    /// The anchor cells.
    pub cells: HashMap<usize, ArbCell>,
}

impl ArbConditional {
    /// The anchor cell that serves cell `idx`.
    pub fn cell(&self, idx: usize) -> &ArbCell {
        &self.cells[&self.anchor[idx]]
    }
}

/// `"side/move/bucket"` of a cell index.
pub fn ev_key_name(idx: usize) -> String {
    let (s, rest) = (idx / 24, idx % 24);
    format!("{}/{}/{}", SIDES[s], MOVES[rest / 8], BUCKETS[rest % 8])
}

fn is_int(v: &Value) -> bool {
    v.is_i64() || v.is_u64()
}

fn parse_arb_cell(cell: &serde_json::Map<String, Value>, where_: &str) -> Result<ArbCell> {
    let l = "arb_conditional";
    let mut extra: Vec<&String> = cell
        .keys()
        .filter(|k| !["merged_into", "n", "edges", "bins"].contains(&k.as_str()))
        .collect();
    extra.sort();
    if !extra.is_empty() {
        bail!("{l}: {where_} has unknown keys {extra:?}");
    }
    let n = cell.get("n").ok_or_else(|| anyhow!("{l}: missing key 'n'"))?;
    if !is_int(n) || n.as_i64().is_none_or(|x| x < 0) {
        bail!("{l}: {where_}.n must be an integer >= 0, got {n} ('n')");
    }
    let er = cell.get("edges").ok_or_else(|| anyhow!("{l}: missing key 'edges'"))?;
    let er = er
        .as_array()
        .filter(|a| a.len() >= 2 && a.iter().all(real))
        .ok_or_else(|| anyhow!("{l}: {where_}.edges must be a list of >= 2 finite numbers ('edges')"))?;
    let edges: Vec<f64> = er.iter().map(|e| e.as_f64().unwrap()).collect();
    if edges.windows(2).any(|w| w[1] <= w[0]) {
        bail!("{l}: {where_}.edges must be strictly increasing ('edges')");
    }
    let bins = cell.get("bins").ok_or_else(|| anyhow!("{l}: missing key 'bins'"))?;
    let bins = bins.as_array().filter(|b| b.len() == edges.len() - 1).ok_or_else(|| {
        anyhow!(
            "{l}: {where_}.bins must be a list with one entry per bin ({}) ('bins')",
            edges.len() - 1
        )
    })?;
    let mut p_dep = Vec::new();
    let mut grids = Vec::new();
    for (j, entry) in bins.iter().enumerate() {
        let at = format!("{where_}.bins[{j}]");
        let e = entry
            .as_object()
            .ok_or_else(|| anyhow!("{l}: {at} must be a mapping ('bins')"))?;
        let mut extra: Vec<&String> = e
            .keys()
            .filter(|k| !["p_dep_ppm", "t_grid"].contains(&k.as_str()))
            .collect();
        extra.sort();
        if !extra.is_empty() {
            bail!("{l}: {at} has unknown keys {extra:?}");
        }
        let ppm = e
            .get("p_dep_ppm")
            .ok_or_else(|| anyhow!("{l}: missing key 'p_dep_ppm'"))?;
        if !is_int(ppm) || !ppm.as_i64().is_some_and(|p| (0..=1_000_000).contains(&p)) {
            bail!("{l}: {at}.p_dep_ppm must be an integer in [0, 10**6], got {ppm} ('p_dep_ppm')");
        }
        let g = e.get("t_grid").ok_or_else(|| anyhow!("{l}: missing key 't_grid'"))?;
        let g = g
            .as_array()
            .filter(|g| g.len() == 101 && g.iter().all(|x| real(x) && x.as_f64().unwrap() >= 0.0))
            .ok_or_else(|| anyhow!("{l}: {at}.t_grid must be 101 finite numbers >= 0 ('t_grid')"))?;
        let grid: Vec<f64> = g.iter().map(|x| x.as_f64().unwrap()).collect();
        if grid.windows(2).any(|w| w[1] < w[0]) {
            bail!("{l}: {at}.t_grid must be non-decreasing ('t_grid')");
        }
        p_dep.push(ppm.as_i64().unwrap());
        grids.push(grid);
    }
    Ok(ArbCell {
        n: n.as_i64().unwrap(),
        edges,
        p_dep_ppm: p_dep,
        t_grids: grids,
    })
}

/// `load_arb_conditional(path, sha256)`.
///
/// # Errors
/// Returns an error if the file cannot be read, fails its SHA-256 check or its content is invalid.
pub fn load_arb_conditional(path: &str, sha256: &str) -> Result<ArbConditional> {
    let (doc, digest) = read_checked_json(path, sha256, "arb_conditional")?;
    let l = "arb_conditional";
    let top = doc
        .as_object()
        .ok_or_else(|| anyhow!("{l}: the document must be a mapping"))?;
    let mut extra: Vec<&String> = top
        .keys()
        .filter(|k| !["arb_conditional", "meta"].contains(&k.as_str()))
        .collect();
    extra.sort();
    if !extra.is_empty() {
        bail!("{l}: unknown top-level keys {extra:?}");
    }
    if top.get("meta").is_some_and(|m| !m.is_object()) {
        bail!("{l}: 'meta' must be an object ('meta')");
    }
    need(&doc, l, &["arb_conditional"])?;
    let mut cells = HashMap::new();
    let mut link: Vec<Option<usize>> = vec![None; 48];
    for (s, side) in SIDES.iter().enumerate() {
        for (m, mv) in MOVES.iter().enumerate() {
            for (b, bucket) in BUCKETS.iter().enumerate() {
                let cell = need(&doc, l, &["arb_conditional", side, mv, bucket])?;
                let where_ = format!("arb_conditional.{side}.{mv}.{bucket}");
                let c = cell
                    .as_object()
                    .ok_or_else(|| anyhow!("{l}: {where_} must be a mapping ({bucket:?})"))?;
                let target = c
                    .get("merged_into")
                    .ok_or_else(|| anyhow!("{l}: missing key 'merged_into'"))?;
                let k = ev_idx(s, m, b);
                if target.is_null() {
                    cells.insert(k, parse_arb_cell(c, &where_)?);
                    continue;
                }
                let t = cell_key(target).ok_or_else(|| anyhow!("{l}: {where_}.merged_into must be null or the key [side, move, bucket] of an existing cell, got {target} ('merged_into')"))?;
                if c.len() != 1 {
                    bail!("{l}: {where_} is a merged member: only 'merged_into' allowed");
                }
                link[k] = Some(ev_idx(t.0, t.1, t.2));
            }
        }
    }
    let anchor = (0..48)
        .map(|k| resolve_chain(&link, k, l))
        .collect::<Result<Vec<usize>>>()?;
    Ok(ArbConditional {
        path: path.to_string(),
        sha256: digest,
        anchor,
        cells,
    })
}
