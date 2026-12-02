"""Typed grammar of filters and their evaluation.

    Rule := ("atom", fi, op, thr) | ("and", A, B) | ("or", A, B) | ("not", atom)
    op in {"<", ">"}; thr is an absolute threshold (in development it is taken from a per-feature, per-base quantile
    grid); fi indexes `features.ALL`.

A predicate on NaN is false. The canonical form sorts the children of and/or, so rules equivalent by commutativity
count as a single trial. Complexity = number of atoms + number of combinators (NOT counts as one extra node).
Limits: at most MAX_ATOMS atoms and depth MAX_DEPTH. Also contains the threshold grid and the genetic operators
(mutation, subtree crossover) used by `search`. Rules serialize to JSON with feature names (`to_json`/`from_json`).
"""
from __future__ import annotations

import random

import numpy as np

from .features import ALL

QGRID = (0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95)
MAX_ATOMS = 4
MAX_DEPTH = 3


# ---- construction -------------------------------------------------------------------------------------------
def atom(fi: int, op: str, thr: float) -> tuple:
    """Leaf predicate: feature index `fi` (column of `features.ALL`) compared with `thr` using op '<' or '>'."""
    return ("atom", int(fi), op, float(thr))


def And(a, b):
    return ("and", a, b)


def Or(a, b):
    return ("or", a, b)


def Not(a):
    assert a[0] == "atom"
    return ("not", a)


# ---- properties --------------------------------------------------------------------------------------------
def complexity(r) -> int:
    k = r[0]
    if k == "atom":
        return 1
    if k == "not":
        return 2
    return 1 + complexity(r[1]) + complexity(r[2])


def n_atoms(r) -> int:
    k = r[0]
    if k == "atom":
        return 1
    if k == "not":
        return 1
    return n_atoms(r[1]) + n_atoms(r[2])


def depth(r) -> int:
    k = r[0]
    if k == "atom":
        return 1
    if k == "not":
        return 2
    return 1 + max(depth(r[1]), depth(r[2]))


def atoms(r) -> list:
    k = r[0]
    if k == "atom":
        return [r]
    if k == "not":
        return [r[1]]
    return atoms(r[1]) + atoms(r[2])


def features_used(r) -> set:
    return {a[1] for a in atoms(r)}


def canonical(r) -> str:
    """Canonical string of a rule (children of and/or sorted); the key under which a trial is registered."""
    k = r[0]
    if k == "atom":
        return f"{ALL[r[1]]} {r[2]} {r[3]:.6g}"
    if k == "not":
        return f"NOT({canonical(r[1])})"
    a, b = sorted((canonical(r[1]), canonical(r[2])))
    return f"{k.upper()}({a}, {b})"


def pretty(r, indent: int = 0) -> str:
    """Human-readable form (one condition per line)."""
    k = r[0]
    pad = "  " * indent
    if k == "atom":
        return f"{pad}{ALL[r[1]]} {r[2]} {r[3]:.4g}"
    if k == "not":
        return f"{pad}NOT {ALL[r[1][1]]} {r[1][2]} {r[1][3]:.4g}"
    return f"{pad}{k.upper()}\n{pretty(r[1], indent + 1)}\n{pretty(r[2], indent + 1)}"


def to_json(r) -> dict:
    k = r[0]
    if k == "atom":
        return {"op": k, "feature": ALL[r[1]], "cmp": r[2], "thr": r[3]}
    if k == "not":
        return {"op": k, "a": to_json(r[1])}
    return {"op": k, "a": to_json(r[1]), "b": to_json(r[2])}


def from_json(d: dict) -> tuple:
    k = d["op"]
    if k == "atom":
        return ("atom", ALL.index(d["feature"]), d["cmp"], float(d["thr"]))
    if k == "not":
        return ("not", from_json(d["a"]))
    return (k, from_json(d["a"]), from_json(d["b"]))


# ---- evaluation ---------------------------------------------------------------------------------------------
def evaluate(r, X: np.ndarray) -> np.ndarray:
    """X: (n, len(ALL)) float. Returns a Boolean mask (n,). NaN -> predicate false."""
    k = r[0]
    if k == "atom":
        col = X[:, r[1]]
        with np.errstate(invalid="ignore"):
            return (col < r[3]) if r[2] == "<" else (col > r[3])
    if k == "not":
        return ~evaluate(r[1], X)
    a = evaluate(r[1], X)
    b = evaluate(r[2], X)
    return (a & b) if k == "and" else (a | b)


def evaluate_one(r, x: np.ndarray) -> bool:
    """Evaluate a rule on a single feature vector (used online; same semantics as `evaluate`)."""
    k = r[0]
    if k == "atom":
        v = float(x[r[1]])
        if v != v:
            return False
        return (v < r[3]) if r[2] == "<" else (v > r[3])
    if k == "not":
        return not evaluate_one(r[1], x)
    a = evaluate_one(r[1], x)
    if k == "and":
        return a and evaluate_one(r[2], x)
    return a or evaluate_one(r[2], x)


# ---- threshold grid and random operators ---------------------------------------------------------------
class Grid:
    """Admissible thresholds per feature (quantiles QGRID of the base's development distribution, de-duplicated)."""

    def __init__(self, X: np.ndarray, qs=QGRID, allowed: list | None = None):
        self.thr = []
        for j in range(X.shape[1]):
            col = X[:, j]
            col = col[np.isfinite(col)]
            if len(col) < 100:
                self.thr.append([])
                continue
            t = np.unique(np.round(np.quantile(col, qs), 6))
            self.thr.append([float(v) for v in t])
        self.allowed = [j for j in range(X.shape[1]) if self.thr[j]] if allowed is None else list(allowed)
        self.allowed = [j for j in self.allowed if self.thr[j]]

    def random_atom(self, rng: random.Random) -> tuple:
        fi = rng.choice(self.allowed)
        return atom(fi, rng.choice("<>"), rng.choice(self.thr[fi]))

    def all_atoms(self):
        for fi in self.allowed:
            for t in self.thr[fi]:
                yield atom(fi, "<", t)
                yield atom(fi, ">", t)

    def random_rule(self, rng: random.Random, max_atoms: int = MAX_ATOMS) -> tuple:
        n = rng.choice([1, 1, 2, 2, 2, 3, 3, 4][: max(1, min(8, 2 * max_atoms))])
        n = min(n, max_atoms)
        r = self._leaf(rng)
        for _ in range(n - 1):
            r = (rng.choice(["and", "and", "or"]), r, self._leaf(rng))
        return r

    def _leaf(self, rng):
        a = self.random_atom(rng)
        return Not(a) if rng.random() < 0.15 else a

    # mutations
    def mutate(self, r, rng: random.Random) -> tuple:
        ats = atoms(r)
        kind = rng.random()
        if kind < 0.45:                               # move a threshold one step on the grid
            a = rng.choice(ats)
            ts = self.thr[a[1]]
            i = min(range(len(ts)), key=lambda k: abs(ts[k] - a[3]))
            j = max(0, min(len(ts) - 1, i + rng.choice([-1, 1])))
            return _replace_atom(r, a, atom(a[1], a[2], ts[j]))
        if kind < 0.65:                               # flip the predicate direction
            a = rng.choice(ats)
            return _replace_atom(r, a, atom(a[1], "<" if a[2] == ">" else ">", a[3]))
        if kind < 0.85:                               # replace the atom with a random one
            a = rng.choice(ats)
            return _replace_atom(r, a, self.random_atom(rng))
        if kind < 0.93 and n_atoms(r) < MAX_ATOMS:    # add a condition
            return (rng.choice(["and", "and", "or"]), r, self._leaf(rng))
        if n_atoms(r) > 1:                            # drop a condition
            d = _drop_atom(r, rng.choice(ats))
            if d is not None:
                return d
        return _replace_atom(r, ats[0], self.random_atom(rng))

    def crossover(self, r1, r2, rng: random.Random) -> tuple:
        """Replace a subtree of r1 with a subtree of r2 (if it fits within the atom and depth limits)."""
        s2 = rng.choice(subtrees(r2))
        cands = subtrees(r1)
        rng.shuffle(cands)
        for s1 in cands:
            child = _replace_subtree(r1, s1, s2)
            if n_atoms(child) <= MAX_ATOMS and depth(child) <= MAX_DEPTH + 1:
                return child
        return r1


def subtrees(r) -> list:
    k = r[0]
    if k in ("atom", "not"):
        return [r]
    return [r] + subtrees(r[1]) + subtrees(r[2])


def _replace_atom(r, old, new):
    k = r[0]
    if k == "atom":
        return new if r is old else r
    if k == "not":
        return ("not", new) if r[1] is old else r
    return (k, _replace_atom(r[1], old, new), _replace_atom(r[2], old, new))


def _replace_subtree(r, old, new):
    if r is old:
        return new
    k = r[0]
    if k in ("atom", "not"):
        return r
    return (k, _replace_subtree(r[1], old, new), _replace_subtree(r[2], old, new))


def _drop_atom(r, a):
    k = r[0]
    if k == "atom":
        return None if r is a else r
    if k == "not":
        return None if r[1] is a else r
    l, rr = _drop_atom(r[1], a), _drop_atom(r[2], a)
    if l is None:
        return rr
    if rr is None:
        return l
    return (k, l, rr)
