"""Path remapping of the frozen official.json specs (mlfcommon.official): recorded research-machine roots are
resolved under MLFILTER_ROOT / XOVER_ROOT, the interpreter falls back to MLF_PYTHON / sys.executable, and the
specs themselves (hence their pinned sha256) are never modified."""
import hashlib
import sys
from pathlib import Path

from mlfcommon import official as O

MLF = O.MLFILTER_ROOT


def test_remap_mlfilter_and_xover():
    assert O.remap_path("/data/scratch-operator/mlfilter/track2-rl/filter.py") == str(MLF / "track2-rl/filter.py")
    assert O.remap_path("/data/scratch-operator/xover/configs/x.yaml") == str(O.XOVER_ROOT / "configs/x.yaml")
    assert O.remap_path("/data/scratch-operator/mlfilter") == str(MLF)
    assert O.remap_path("/data/scratch-operator/mlfilter-other/x") == "/data/scratch-operator/mlfilter-other/x"
    assert O.remap_path("/elsewhere/f.py") == "/elsewhere/f.py"


def test_remap_entries_only_touches_paths():
    e = {"a": {"base": "T5", "filter": {"module": "/data/scratch-operator/mlfilter/t/f.py", "sha256": "ab",
                                         "artifacts": {"w": {"path": "/data/scratch-operator/mlfilter/t/a.npz",
                                                             "sha256": "cd"}}, "params": {"x": 1}}}}
    r = O.remap_entries(e)
    f = r["a"]["filter"]
    assert f["module"] == str(MLF / "t/f.py") and f["artifacts"]["w"]["path"] == str(MLF / "t/a.npz")
    assert f["sha256"] == "ab" and f["artifacts"]["w"]["sha256"] == "cd" and f["params"] == {"x": 1}
    assert e["a"]["filter"]["module"].startswith("/data/scratch-operator")      # input untouched


def test_resolve_python(monkeypatch):
    monkeypatch.delenv("MLF_PYTHON", raising=False)
    assert O.resolve_python("/nonexistent/.venv/bin/python") == sys.executable
    monkeypatch.setenv("MLF_PYTHON", "/custom/python")
    assert O.resolve_python("/nonexistent/.venv/bin/python") == "/custom/python"
    assert O.resolve_python(sys.executable) == sys.executable


def test_pinned_specs_resolve_to_files_with_matching_sha():
    """Every module/artifact of every shipped official.json exists under the local root and matches its pinned sha256
    (skipped for tracks whose pinned files are not in this checkout)."""
    import json
    import pytest
    checked = 0
    for oj in sorted(MLF.glob("track*/official.json")):
        ents = O.remap_entries(json.loads(oj.read_text())["entries"])
        for e in ents.values():
            f = e["filter"]
            items = [(f["module"], f.get("sha256"))] if "module" in f else []
            items += [(a["path"], a.get("sha256")) for a in f.get("artifacts", {}).values()]
            for p, h in items:
                if not Path(p).exists():
                    continue
                assert hashlib.sha256(Path(p).read_bytes()).hexdigest() == h, p
                checked += 1
    if not checked:
        pytest.skip("no pinned filter files in this checkout")
