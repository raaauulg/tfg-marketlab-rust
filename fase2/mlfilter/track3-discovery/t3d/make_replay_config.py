"""Generate the `t3d.replay_actions` configuration used to confirm the candidate programs by replay (R2 and R1, 97
development windows): each final rule with its chosen action and with the base action (A0), plus the unfiltered base.

    python -m t3d.make_replay_config FINAL.json configs/confirm.json
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from .actions_offline import MENU


def main(final: Path, out: Path):
    """Read FINAL.json and write the replay configuration to `out`."""
    cfg = json.loads(final.read_text())
    rules = {}
    actions = {"A0_mkt": None}
    for name, e in cfg["entries"].items():
        rules.setdefault(e["base"], {"ALL": None})[name] = e["rule"]
        act = e.get("action_name")
        if act and act != "A0_mkt":
            actions[act] = MENU[act]
    out.write_text(json.dumps({"rules": rules, "actions": actions}, indent=1))
    n = sum(len(r) for r in rules.values()) * len(actions)
    print(f"{out}: {n} entries ({len(actions)} actions)")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
