"""Extrae de los resultados por ventana del estudio 1 (solo lectura) una tabla compacta: entorno x entrada x ventana.

Lee xover/runs/eval/{real,shadow}/*.jsonl y xover/runs/eval/r3/<ventana>/<entrada>.json (solo el campo `metrics`),
para las 17 titulares y las 3 anclas, entornos R1, R2, R3sh2, R3. Las 83 ventanas son las de evaluación de
configs/windows.json (16 oct - 7 nov 2026); se comprueba que ninguna es >= 2026-11-08.
Salida: datos/por_ventana.csv
"""
import csv
import json
from pathlib import Path

XV = Path("/data/scratch-operator/xover")
EV = XV / "runs/eval"
AQUI = Path(__file__).resolve().parent
HL = ["M1", "M2", "M3a", "M3b", "M4", "M5", "T1a", "T1b", "T2", "T3", "T4", "T5", "T6", "T7", "P1a", "P1b", "P2"]
ANC = ["A0", "A1", "A2"]
ENTS = set(HL + ANC)
ENVS = {"R1", "R2", "R3sh2", "R3"}
FEES = ["retail", "vip9", "lp_rebate", "zero"]
wins = [w["token"] for w in json.loads((XV / "configs/windows.json").read_text())["evaluation"]]
assert len(wins) == 83 and max(wins) < "20261108", "ventanas fuera del tramo permitido"
W = set(wins)

rows = []


def add(r):
    if r["entry"] in ENTS and r["env"] in ENVS and r["window"] in W:
        m = r["metrics"]
        rows.append([r["env"], r["entry"], r["window"]] + [m[f"net_bp[{f}]"] for f in FEES]
                    + [m["traded_usdt"], m["n_fills"]])


for kind in ("real", "shadow"):
    for w in wins:
        for line in (EV / kind / f"{w}.jsonl").read_text().splitlines():
            add(json.loads(line))
for w in wins:
    for e in HL + ANC:
        add(json.loads((EV / "r3" / w / f"{e}.json").read_text()))

hdr = ["entorno", "entrada", "ventana"] + [f"net_bp_{f}" for f in FEES] + ["traded_usdt", "n_fills"]
(AQUI / "datos").mkdir(exist_ok=True)
with open(AQUI / "datos/por_ventana.csv", "w", newline="") as f:
    wr = csv.writer(f)
    wr.writerow(hdr)
    for r in sorted(rows, key=lambda r: (r[0], r[1], r[2])):
        wr.writerow([repr(x) if isinstance(x, float) else x for x in r])
n = {(e,): sum(1 for r in rows if r[0] == e) for e in ENVS}
print("filas", len(rows), n)
assert len(rows) == 4 * 20 * 83, "faltan filas"
