"""Cross-validate / train / export filter models on the development set (21 Sep - 15 Oct only).

  python -m mlf1.train cv    --base T5 --model tcn --ctx-s 10 --name tcn10 --seed 0 [--periods calibration]
  python -m mlf1.train final --base T5 --model tcn --ctx-s 10 --name final --seed 0 --margin 1.0 \
                             --periods calibration,pilot

`cv`: purged day folds (mlfcommon.cv) inside the chosen periods; per fold an inner time-ordered split selects the
decision margin and early-stops; out-of-fold predictions and per-window PnL (policy_pnl) are saved under
<out-dir>/cv/<name>_<base>_s<seed>/. `final`: trains on everything given and exports a traced TorchScript artifact
(scaler + model + decision constants) plus a meta JSON and SHA256SUMS.

Batch-job properties (GPU or CPU): device = CUDA if available; deterministic seeds; a checkpoint per fold and epoch
(fold<k>.ckpt) and a result file per fold (fold<k>.json / fold<k>_pred.npz), so a preempted job resumes where it
stopped; `job.json` records wall and GPU hours. `--data-dir` points to a copy of the development data.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import time
from pathlib import Path

import numpy as np

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
import torch  # noqa: E402

import mlfcommon.data as MD  # noqa: E402
from mlfcommon.cv import policy_pnl, purged_day_folds  # noqa: E402
from mlfcommon.events import FEATURES  # noqa: E402

from . import data as D  # noqa: E402
from . import losses as L  # noqa: E402
from . import models as M  # noqa: E402
from . import policy as P  # noqa: E402
from . import policy_ts as TS  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
MARGIN_GRID = np.round(np.arange(-4.0, 8.01, 0.25), 2)
TS_GRID = np.round(np.arange(-2.0, 10.01, 0.5), 2)
TS_FEES = ("vip9", "zero", "lp_rebate")
P_QUANTILES = (0.5, 0.7, 0.8, 0.9, 0.95, 0.98, 0.99, 0.995, 0.998, 0.999)
DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")


def setup_torch(seed: int):
    torch.set_num_threads(int(os.environ.get("TORCH_NUM_THREADS", "1")))
    torch.manual_seed(seed)
    np.random.seed(seed)
    if DEVICE.type == "cuda":
        torch.cuda.manual_seed_all(seed)
        torch.backends.cudnn.deterministic = True
        torch.backends.cudnn.benchmark = False


def log(fh, msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    if fh:
        fh.write(line + "\n")
        fh.flush()


def sha256(p: Path) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def write_sums(d: Path):
    files = sorted(p for p in d.iterdir() if p.is_file() and p.name != "SHA256SUMS")
    (d / "SHA256SUMS").write_text("".join(f"{sha256(p)}  {p.name}\n" for p in files))


# ---------------------------------------------------------------------------------------------------- batching
class Batcher:
    def __init__(self, arr, scaler, store, n_bars):
        self.a, self.sc, self.store, self.n_bars = arr, scaler, store, n_bars
        self.Z = scaler.transform(arr["Xtab"])

    def batch(self, idx):
        tab = torch.from_numpy(self.Z[idx])
        ctx = None
        if self.n_bars > 0:
            ctx = torch.from_numpy(self.store.gather(self.a["window"][idx], self.a["bar_k"][idx], self.a["side"][idx],
                                                     self.n_bars))
        g = torch.from_numpy(np.nan_to_num(self.a["gross"][idx], nan=0.0).astype(np.float32))
        y = torch.from_numpy(self.a["y"][idx])
        yh = torch.from_numpy(self.a["Yh"][idx])
        return ctx, tab, g, y, yh


def to_dev(ctx, tab):
    return (ctx.to(DEVICE, non_blocking=True) if ctx is not None else None), tab.to(DEVICE, non_blocking=True)


def model_kwargs(args, n_bars):
    kw = {"n_tab": D.N_TAB, "d": args.d, "dropout": args.dropout, "gambler": bool(args.gambler_o),
          "gate": args.direct_lam is not None, "n_h": len(D.H_S) if args.w_h > 0 else 0}
    if args.model in ("tcn", "gru", "tfm"):
        kw.update(n_ctx=D.N_CTX, c=args.c)
    if args.model == "tcn":
        kw.update(k=3, n_blocks=args.n_blocks)
    if args.model == "tfm":
        kw.update(dm=args.c, n_layers=2, n_heads=4, L=n_bars)
        kw.pop("c")
    if args.model == "mlp":
        kw.update(depth=2)
    return kw


def loss_cfg(args):
    return {"reg": args.reg, "nu": 3.0, "w_bce": args.w_bce, "pos_weight": args.pos_weight,
            "gambler_o": args.gambler_o, "direct_lam": args.direct_lam, "fee_rt": D.FEE_RT["vip9"], "w_h": args.w_h}


@torch.no_grad()
def predict(model, bt: Batcher, idx, bs=4096):
    model.eval()
    out = {"mu": [], "sigma": [], "p": []}
    for s in range(0, len(idx), bs):
        ii = idx[s:s + bs]
        ctx, tab, _, _, _ = bt.batch(ii)
        ctx, tab = to_dev(ctx, tab)
        o = {k: v.cpu() for k, v in model(ctx, tab).items()}
        out["mu"].append(o["mu"].numpy())
        out["sigma"].append(torch.exp(o["log_sigma"]).numpy())
        out["p"].append(torch.sigmoid(o["p_logit"]).numpy())
        if "mu_h" in o:
            out.setdefault("mu_h", []).append(o["mu_h"].numpy())
        if "gate_logit" in o:
            out.setdefault("gate", []).append(torch.sigmoid(o["gate_logit"]).numpy())
        if "gambler" in o:
            pr = torch.softmax(o["gambler"], 1).numpy()
            out.setdefault("g_win", []).append(pr[:, 0])
            out.setdefault("g_res", []).append(pr[:, 2])
    return {k: np.concatenate(v) for k, v in out.items()}


def train_torch(args, arr, store, tr, va, seed, fh, ckpt: Path | None = None):
    setup_torch(seed)
    n_bars = int(round(args.ctx_s * 10)) if args.model != "mlp" else 0
    scaler = D.RobustScaler().fit(arr["Xtab"][tr])
    bt = Batcher(arr, scaler, store, n_bars)
    model = M.build(args.model, **model_kwargs(args, n_bars)).to(DEVICE)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.wd)
    lcfg = loss_cfg(args)
    best, best_state, bad, hist, ep0 = float("inf"), None, 0, [], 0
    rng = np.random.default_rng(seed)
    if ckpt is not None and ckpt.exists():
        ck = torch.load(ckpt, map_location=DEVICE, weights_only=False)
        model.load_state_dict(ck["model"])
        opt.load_state_dict(ck["opt"])
        best, best_state, bad, hist, ep0 = ck["best"], ck["best_state"], ck["bad"], ck["hist"], ck["epoch"] + 1
        rng.bit_generator.state = ck["rng"]
        torch.set_rng_state(ck["torch_rng"])
        log(fh, f"resumed {ckpt.name} at epoch {ep0} (best val {best:.4f})")
    log(fh, f"model {args.model} params={M.n_params(model)} n_bars={n_bars} train={len(tr)} val={len(va)} "
            f"device={DEVICE}")
    for ep in range(ep0, args.epochs):
        model.train()
        perm = rng.permutation(tr)
        if args.max_train and len(perm) > args.max_train:
            perm = perm[:args.max_train]
        t0, tot, nb = time.time(), 0.0, 0
        for s in range(0, len(perm), args.bs):
            ii = np.sort(perm[s:s + args.bs])
            ctx, tab, g, y, yh = bt.batch(ii)
            ctx, tab = to_dev(ctx, tab)
            g, y, yh = g.to(DEVICE), y.to(DEVICE), yh.to(DEVICE)
            g = g.clamp(-args.clip_y, args.clip_y)
            out = model(ctx, tab)
            loss, _ = L.multitask(out, g, y, lcfg, yh)
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0)
            opt.step()
            tot += loss.item()
            nb += 1
        model.eval()
        vl, vn = 0.0, 0
        with torch.no_grad():
            for s in range(0, len(va), 4096):
                ii = va[s:s + 4096]
                ctx, tab, g, y, yh = bt.batch(ii)
                ctx, tab = to_dev(ctx, tab)
                g, y, yh = g.to(DEVICE), y.to(DEVICE), yh.to(DEVICE)
                out = model(ctx, tab)
                l, _ = L.multitask(out, g.clamp(-args.clip_y, args.clip_y), y, lcfg, yh)
                vl += l.item() * len(ii)
                vn += len(ii)
        vl /= max(vn, 1)
        hist.append({"epoch": ep, "train_loss": tot / max(nb, 1), "val_loss": vl, "s": round(time.time() - t0, 1)})
        log(fh, f"  ep {ep} train {tot / max(nb, 1):.4f} val {vl:.4f} ({time.time() - t0:.0f}s)")
        if vl < best - 1e-5:
            best, bad = vl, 0
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
        else:
            bad += 1
        if ckpt is not None:
            torch.save({"model": model.state_dict(), "opt": opt.state_dict(), "best": best, "best_state": best_state,
                        "bad": bad, "hist": hist, "epoch": ep, "rng": rng.bit_generator.state,
                        "torch_rng": torch.get_rng_state()}, ckpt)
        if bad >= args.patience:
            break
    if best_state is not None:
        model.load_state_dict(best_state)
    model.eval()
    return model, scaler, bt, hist


def train_sklearn(args, arr, tr, va, seed, fh):
    from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
    from sklearn.linear_model import LogisticRegression, Ridge
    X = arr["Xtab"]
    g = np.clip(np.nan_to_num(arr["gross"], nan=0.0), -args.clip_y, args.clip_y)
    y = arr["y"]
    scaler = D.RobustScaler().fit(X[tr])
    if args.model == "gbdt":
        reg = HistGradientBoostingRegressor(max_iter=args.gb_iter, learning_rate=0.05, max_leaf_nodes=31,
                                            min_samples_leaf=200, l2_regularization=1.0, random_state=seed,
                                            early_stopping=False)
        clf = HistGradientBoostingClassifier(max_iter=args.gb_iter, learning_rate=0.05, max_leaf_nodes=31,
                                             min_samples_leaf=200, l2_regularization=1.0, random_state=seed,
                                             early_stopping=False)
        Xtr = X[tr]
    else:
        reg = Ridge(alpha=10.0)
        clf = LogisticRegression(C=0.1, max_iter=500)
        Xtr = scaler.transform(X[tr])
    reg.fit(Xtr, g[tr])
    regs_h = []
    if args.w_h > 0:
        from sklearn.base import clone
        for j in range(arr["Yh"].shape[1]):
            yh = arr["Yh"][:, j]
            okh = np.isfinite(yh[tr])
            r = clone(reg)
            r.fit(Xtr[okh], np.clip(yh[tr][okh], -60, 60))
            regs_h.append(r)
    if y[tr].sum() >= 5:
        clf.fit(Xtr, y[tr].astype(int))
    else:
        clf = None
    resid = g[tr] - reg.predict(Xtr)
    sig = float(np.std(resid))

    def pred(idx):
        Xi = X[idx] if args.model == "gbdt" else scaler.transform(X[idx])
        mu = reg.predict(Xi)
        p = clf.predict_proba(Xi)[:, 1] if clf is not None else np.zeros(len(idx))
        out = {"mu": mu, "sigma": np.full(len(idx), sig), "p": p}
        if regs_h:
            out["mu_h"] = np.stack([r.predict(Xi) for r in regs_h], axis=1)
        return out
    log(fh, f"model {args.model} train={len(tr)} val={len(va)} resid_sd={sig:.3f}")
    return pred, scaler


def select_rules(df_va, pv, fh):
    m, table = P.choose_margin(df_va, pv["mu"], MARGIN_GRID)
    best_p, best_v = None, None
    for q in P_QUANTILES:
        thr = float(np.quantile(pv["p"], q))
        s = (pv["p"] > thr).astype(float)
        v = float(policy_pnl(df_va, s, fee="vip9")["pnl_vip9"].mean())
        if best_v is None or v > best_v:
            best_p, best_v = thr, v
    log(fh, f"  margin* = {m} (val PnL {table[m]['mean_bp']:.2f} bp, acc/win {table[m]['accepted_per_window']:.1f}); "
            f"p* = {best_p:.4f} (val PnL {best_v:.2f})")
    return m, best_p, table


def evaluate(df_te, pt, margin, p_thr, ts_margin=None):
    out = {}
    if ts_margin is not None and "mu_h" in pt:
        hold, acc = TS.choose(pt["mu_h"], ts_margin, "vip9")
        for fee in TS_FEES:
            out[f"ts_{fee}"] = {"table": TS.replay(df_te, hold, acc, fee), "size": acc.astype(float), "hold": hold}
    s_mu = P.size_threshold(pt["mu"], margin)
    out["mu_rule"] = {"table": policy_pnl(df_te, s_mu), "size": s_mu}
    s_p = (pt["p"] > p_thr).astype(float)
    out["p_rule"] = {"table": policy_pnl(df_te, s_p), "size": s_p}
    if "gate" in pt:
        s_g = (pt["gate"] > 0.5).astype(float)
        out["gate_rule"] = {"table": policy_pnl(df_te, s_g), "size": s_g}
    return out


def job_start(out: Path):
    info = {"host": platform.node(), "device": str(DEVICE), "started": time.time(),
            "gpu": torch.cuda.get_device_name(0) if DEVICE.type == "cuda" else None,
            "torch": torch.__version__}
    (out / "job.json").write_text(json.dumps(info, indent=1))
    return info


def job_end(out: Path, info: dict):
    info["finished"] = time.time()
    info["wall_hours"] = (info["finished"] - info["started"]) / 3600
    info["gpu_hours"] = info["wall_hours"] if DEVICE.type == "cuda" else 0.0
    (out / "job.json").write_text(json.dumps(info, indent=1))


def run_cv(args):
    if args.data_dir:
        MD.DEV = Path(args.data_dir)
    periods = args.periods.split(",")
    name = f"{args.name}_{args.base}_s{args.seed}"
    out = Path(args.out_dir) / "cv" / name
    out.mkdir(parents=True, exist_ok=True)
    fh = open(out / "log.txt", "a")
    info = job_start(out)
    log(fh, f"== cv {name} device={DEVICE} {vars(args)}")
    df = D.load([args.base], periods)
    arr = D.arrays(df)
    log(fh, f"events={len(df)} windows={df['window'].nunique()} days={df['day'].nunique()} "
            f"P(y)={arr['y'].mean():.4f} gross_mean={np.nanmean(arr['gross']):.3f}")
    n_bars = int(round(args.ctx_s * 10)) if args.model in ("tcn", "gru", "tfm") else 0
    store = D.BarStore().load(np.unique(arr["window"])) if n_bars else None
    folds = purged_day_folds(df, n_folds=args.folds, embargo_days=1.0, horizon_s=60.0)
    finite = np.isfinite(arr["gross"])
    n = len(df)
    oof = {k: np.full(n, np.nan) for k in ("mu", "sigma", "p", "size_mu", "size_p")}
    oof["mu_h"] = np.full((n, len(D.H_S)), np.nan, np.float32)
    oof["size_ts"] = np.full(n, np.nan)
    oof["hold_ts"] = np.full(n, np.nan)
    oof_fold = np.full(n, -1, np.int8)
    tables = {"mu_rule": [], "p_rule": [], "gate_rule": [], **{f"ts_{f}": [] for f in TS_FEES}}
    fold_meta = []
    import pandas as pd
    for k, (tr, te) in enumerate(folds):
        fjson, fpred = out / f"fold{k}.json", out / f"fold{k}_pred.npz"
        if fjson.exists() and fpred.exists():                       # resume: fold already done
            fm = json.loads(fjson.read_text())
            z = np.load(fpred, allow_pickle=True)
            for key in ("mu", "sigma", "p", "size_mu", "size_p"):
                oof[key][te] = z[key]
            for key in ("size_ts", "hold_ts"):
                if key in z.files:
                    oof[key][te] = z[key]
            if "mu_h" in z.files:
                oof["mu_h"][te] = z["mu_h"]
            oof_fold[te] = k
            for rule in tables:
                if rule in fm["tables"]:
                    tables[rule].append(pd.DataFrame(fm["tables"][rule]))
            fold_meta.append(fm["meta"])
            log(fh, f"-- fold {k}: loaded from disk")
            continue
        tr = tr[finite[tr]]
        tr_in, va = D.inner_split(df, tr, 0.25)
        t0 = time.time()
        log(fh, f"-- fold {k}: test days {sorted(df['day'].iloc[te].unique())} test={len(te)}")
        if args.model in ("gbdt", "linear"):
            pred, scaler = train_sklearn(args, arr, tr_in, va, args.seed + k, fh)
            pv, pt = pred(va), pred(te)
            hist = []
        else:
            model, scaler, bt, hist = train_torch(args, arr, store, tr_in, va, args.seed + k, fh, out / f"fold{k}.ckpt")
            pv, pt = predict(model, bt, va), predict(model, bt, te)
        df_va, df_te = df.iloc[va].reset_index(drop=True), df.iloc[te].reset_index(drop=True)
        margin, p_thr, mtable = select_rules(df_va, pv, fh)
        ts_margin, ts_table = (None, None)
        if "mu_h" in pv:
            ts_margin, ts_table = TS.select_margin(df_va, pv["mu_h"], TS_GRID, "vip9")
            log(fh, f"  ts margin* = {ts_margin} (val PnL {ts_table[ts_margin]['mean_bp']:.2f} bp, acc/win "
                    f"{ts_table[ts_margin]['acc']:.2f})")
        ev = evaluate(df_te, pt, margin, p_thr, ts_margin)
        ftables = {}
        for rule, r in ev.items():
            t = r["table"].assign(fold=k)
            tables[rule].append(t)
            ftables[rule] = json.loads(t.to_json(orient="records"))
        oof["mu"][te], oof["sigma"][te], oof["p"][te] = pt["mu"], pt["sigma"], pt["p"]
        oof["size_mu"][te], oof["size_p"][te] = ev["mu_rule"]["size"], ev["p_rule"]["size"]
        if "mu_h" in pt:
            oof["mu_h"][te] = pt["mu_h"]
        if "ts_vip9" in ev:
            oof["size_ts"][te], oof["hold_ts"][te] = ev["ts_vip9"]["size"], ev["ts_vip9"]["hold"]
        oof_fold[te] = k
        refs = P.references(df_te)
        s_mu = P.summarize(ev["mu_rule"]["table"])
        s_p = P.summarize(ev["p_rule"]["table"])
        s_ts = {f: TS.summarize(ev[f"ts_{f}"]["table"], f) for f in TS_FEES if f"ts_{f}" in ev}
        if s_ts:
            refs["ts_oracle_vip9"] = TS.oracle(df_te, "vip9")
            log(fh, f"  fold {k} ts_rule: vip9 {s_ts['vip9']['mean_bp']:.2f} bp [{s_ts['vip9']['ci_lo']:.2f},"
                    f"{s_ts['vip9']['ci_hi']:.2f}] acc/win {s_ts['vip9']['accepted_per_window']:.2f} gross/win "
                    f"{s_ts['vip9']['gross_per_window']:.2f} | zero {s_ts['zero']['mean_bp']:.2f} | lp_rebate "
                    f"{s_ts['lp_rebate']['mean_bp']:.2f} | ts oracle {refs['ts_oracle_vip9']['mean_bp']:.1f}")
        log(fh, f"  fold {k} test: mu_rule {s_mu['mean_bp']:.2f} bp [{s_mu['ci_lo']:.2f},{s_mu['ci_hi']:.2f}] "
                f"acc/win {s_mu['accepted_per_window']:.1f} | p_rule {s_p['mean_bp']:.2f} | accept_all "
                f"{refs['accept_all']['mean_bp']:.1f} | oracle {refs['oracle']['mean_bp']:.1f} ({time.time() - t0:.0f}s)")
        meta = {"fold": k, "test_days": sorted(df["day"].iloc[te].unique().tolist()), "n_test": int(len(te)),
                "n_train": int(len(tr_in)), "n_val": int(len(va)), "margin": margin, "p_thr": p_thr,
                "val_margin_table": mtable, "ts_margin": ts_margin, "ts_val_table": ts_table,
                "test": {"mu_rule": s_mu, "p_rule": s_p, **{f"ts_{f}": v for f, v in s_ts.items()}}, "refs": refs,
                "history": hist, "seconds": time.time() - t0}
        fold_meta.append(meta)
        extra = {"mu_h": pt["mu_h"]} if "mu_h" in pt else {}
        if "ts_vip9" in ev:
            extra.update(size_ts=ev["ts_vip9"]["size"], hold_ts=ev["ts_vip9"]["hold"])
        np.savez_compressed(fpred, te=te, mu=pt["mu"], sigma=pt["sigma"], p=pt["p"], size_mu=ev["mu_rule"]["size"],
                            size_p=ev["p_rule"]["size"], **extra)
        fjson.write_text(json.dumps({"meta": meta, "tables": ftables}, default=float))
        ck = out / f"fold{k}.ckpt"
        if ck.exists():
            ck.unlink()
    summary = {}
    for rule, ts in tables.items():
        if ts:
            T = pd.concat(ts, ignore_index=True)
            T.to_csv(out / f"perwindow_{rule}.csv", index=False)
            summary[rule] = TS.summarize(T, rule[3:]) if rule.startswith("ts_") else P.summarize(T)
    summary["refs"] = P.references(df)
    if "ts_vip9" in summary:
        summary["refs"]["ts_oracle_vip9"] = TS.oracle(df, "vip9")
    sweep = {}
    for m in MARGIN_GRID[::2]:
        s = P.size_threshold(np.nan_to_num(oof["mu"], nan=-99), float(m))
        t = policy_pnl(df, s, fee="vip9")
        sweep[float(m)] = {"mean_bp": float(t["pnl_vip9"].mean()), "acc": float(t["accepted"].mean())}
    np.savez_compressed(out / "oof.npz", fold=oof_fold, **oof)
    res = {"name": name, "args": vars(args), "n_events": int(n), "folds": fold_meta, "summary": summary,
           "oof_margin_sweep": sweep, "features": list(FEATURES), "device": str(DEVICE)}
    (out / "result.json").write_text(json.dumps(res, indent=1, default=float))
    log(fh, f"== OOF summary: {json.dumps({k: v for k, v in summary.items() if k != 'refs'}, default=float)}")
    log(fh, f"== refs: {json.dumps(summary['refs'], default=float)}")
    job_end(out, info)
    fh.close()
    return res


def run_final(args):
    if args.data_dir:
        MD.DEV = Path(args.data_dir)
    periods = args.periods.split(",")
    name = f"{args.name}_{args.base}_s{args.seed}"
    out = Path(args.out_dir) / "artifacts" / name
    out.mkdir(parents=True, exist_ok=True)
    fh = open(out / "log.txt", "a")
    info = job_start(out)
    log(fh, f"== final {name} device={DEVICE} {vars(args)}")
    df = D.load([args.base], periods)
    arr = D.arrays(df)
    n_bars = int(round(args.ctx_s * 10)) if args.model in ("tcn", "gru", "tfm") else 0
    store = D.BarStore().load(np.unique(arr["window"])) if n_bars else None
    finite = np.flatnonzero(np.isfinite(arr["gross"]))
    tr_in, va = D.inner_split(df, finite, 0.2)
    model, scaler, bt, hist = train_torch(args, arr, store, tr_in, va, args.seed, fh, out / "final.ckpt")
    model = model.cpu().eval()
    exp = M.Exported(model, scaler.med, scaler.scale, scaler.clip, D.FEE_RT["vip9"], args.margin, n_bars,
                     size_mode=args.size_mode, size_max=args.size_max, kelly_k=args.kelly_k).eval()
    ex_tab = torch.from_numpy(arr["Xtab"][:4])
    ex_ctx = torch.from_numpy(store.gather(arr["window"][:4], arr["bar_k"][:4], arr["side"][:4], n_bars)) if n_bars \
        else torch.zeros(4, 1, D.N_CTX)
    with torch.no_grad():
        traced = torch.jit.trace(exp, (ex_tab, ex_ctx))
    pt = out / "model.pt"
    traced.save(str(pt))
    torch.save(model.state_dict(), out / "state_dict.pt")
    meta = {"name": name, "base": args.base, "model": args.model, "ctx_bars": n_bars, "ctx_s": args.ctx_s,
            "margin": args.margin, "fee_rt": D.FEE_RT["vip9"], "size_mode": args.size_mode, "size_max": args.size_max,
            "kelly_k": args.kelly_k, "features": list(FEATURES), "ctx_channels": list(D.CTX), "canonical": "v1",
            "n_params": M.n_params(model), "train_events": int(len(tr_in)), "val_events": int(len(va)),
            "periods": periods, "windows": sorted(np.unique(arr["window"]).tolist()), "history": hist,
            "scaler": scaler.state(), "args": vars(args), "model_sha256": sha256(pt), "device": str(DEVICE),
            "policy": "ts" if args.ts_margin is not None else "base", "ts_margin": args.ts_margin,
            "horizons": list(D.H_S), "versions": {"torch": torch.__version__, "numpy": np.__version__,
                                                  "python": platform.python_version()}}
    (out / "meta.json").write_text(json.dumps(meta, indent=1, default=float))
    ck = out / "final.ckpt"
    if ck.exists():
        ck.unlink()
    job_end(out, info)
    fh.close()
    write_sums(out)
    log(None, f"== exported {pt} sha256 {meta['model_sha256']}")
    return meta


def parser():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["cv", "final"])
    ap.add_argument("--base", default="T5")
    ap.add_argument("--model", default="tcn", choices=list(M.MODELS) + ["gbdt", "linear"])
    ap.add_argument("--ctx-s", type=float, default=10.0)
    ap.add_argument("--name", required=True)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--periods", default="calibration")
    ap.add_argument("--folds", type=int, default=5)
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--patience", type=int, default=3)
    ap.add_argument("--bs", type=int, default=512)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--wd", type=float, default=1e-4)
    ap.add_argument("--c", type=int, default=32)
    ap.add_argument("--d", type=int, default=64)
    ap.add_argument("--n-blocks", type=int, default=4)
    ap.add_argument("--dropout", type=float, default=0.1)
    ap.add_argument("--reg", default="t", choices=["t", "huber", "none"])
    ap.add_argument("--w-bce", type=float, default=0.5)
    ap.add_argument("--w-h", type=float, default=1.0)
    ap.add_argument("--pos-weight", type=float, default=None)
    ap.add_argument("--gambler-o", type=float, default=0.0)
    ap.add_argument("--direct-lam", type=float, default=None)
    ap.add_argument("--clip-y", type=float, default=30.0)
    ap.add_argument("--max-train", type=int, default=0)
    ap.add_argument("--gb-iter", type=int, default=300)
    ap.add_argument("--margin", type=float, default=0.0)
    ap.add_argument("--size-mode", default="binary", choices=["binary", "kelly"])
    ap.add_argument("--size-max", type=float, default=1.0)
    ap.add_argument("--kelly-k", type=float, default=0.0)
    ap.add_argument("--ts-margin", type=float, default=None, help="term-structure policy margin (bp); None = base rule")
    ap.add_argument("--out-dir", default=str(ROOT / "runs"))
    ap.add_argument("--data-dir", default=None)
    return ap


if __name__ == "__main__":
    a = parser().parse_args()
    if a.cmd == "cv":
        run_cv(a)
    else:
        run_final(a)
