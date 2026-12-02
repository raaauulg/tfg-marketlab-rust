"""Grammar tests: canonical form (commutativity), NaN semantics, validity of mutations and crossovers, and
equivalence between vectorized and single-event evaluation. Uses synthetic data only.

    python -m pytest tests/test_rules.py      # or: python tests/test_rules.py
Requires `mlfcommon` (fase2/mlfilter/common) and `xover` on PYTHONPATH.
"""
from __future__ import annotations

import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from t3d.features import ALL  # noqa: E402
from t3d.rules import (MAX_ATOMS, And, Grid, Not, Or, atom, canonical, complexity, depth, evaluate, evaluate_one,  # noqa: E402
                       from_json, n_atoms, to_json)


def main():
    rng = np.random.default_rng(1)
    n, F = 5000, len(ALL)
    X = rng.normal(size=(n, F)).astype(np.float32)
    X[rng.random((n, F)) < 0.05] = np.nan
    a = atom(3, ">", 0.1)
    b = atom(7, "<", -0.2)
    assert canonical(And(a, b)) == canonical(And(b, a)), "AND is commutative"
    assert canonical(Or(a, b)) == canonical(Or(b, a)), "OR is commutative"
    assert canonical(And(a, b)) != canonical(Or(a, b))
    # NaN -> predicate false; NOT(NaN predicate) -> true
    col = X[:, 3]
    m = evaluate(a, X)
    assert not m[np.isnan(col)].any()
    assert evaluate(Not(a), X)[np.isnan(col)].all()
    # vectorized == per event
    g = Grid(X)
    r = random.Random(3)
    for _ in range(200):
        rule = g.random_rule(r)
        mv = evaluate(rule, X)
        for i in r.sample(range(n), 5):
            assert bool(mv[i]) == evaluate_one(rule, X[i]), (canonical(rule), i)
        assert from_json(to_json(rule)) == rule
        assert n_atoms(rule) <= MAX_ATOMS and complexity(rule) >= 1
    # mutations and crossovers produce valid rules within the limits
    pop = [g.random_rule(r) for _ in range(50)]
    for _ in range(2000):
        p1, p2 = r.choice(pop), r.choice(pop)
        c = g.crossover(p1, p2, r)
        c = g.mutate(c, r)
        assert c is not None and c[0] in ("atom", "and", "or", "not"), c
        assert n_atoms(c) <= MAX_ATOMS, canonical(c)
        evaluate(c, X[:10])
        pop.append(c)
        pop = pop[-100:]
    print(f"OK: {len(ALL)} features, {sum(2 * len(t) for t in g.thr)} atoms in the grid, max observed depth "
          f"{max(depth(p) for p in pop)}")


def test_rules():
    main()


if __name__ == "__main__":
    main()
