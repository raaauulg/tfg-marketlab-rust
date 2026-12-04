# Curva de impacto del modelo de referencia v1.0 en R3

Análisis exploratorio, posterior a los prerregistros. Diseño congelado en `PROTOCOLO.md` (huella y hora en
`CONGELADO.txt`). Los resultados se describen en el apartado 9.9 de la memoria, cuyas figuras se dibujan con las
tablas de `tablas/`; el informe interno que cita el protocolo no se publica.

## Contenido
| ruta | qué es |
|---|---|
| `PROTOCOLO.md`, `CONGELADO.txt` | protocolo y su congelación |
| `design.json`, `design_r1r2.json` | unidades (ventana, semilla), instantes, tamaños, modos |
| `scripts/r3_driver.py` | una ejecución R3 (binario y configuración del estudio 1, controlador mínimo) |
| `scripts/make_jobs.py`, `scripts/worker.sh` | cola de trabajos; el trabajador corre dentro de `cpu.sh` |
| `scripts/replay_r1r2.py` | coste R1/R2 de las mismas órdenes sobre la cinta real (código del estudio 1, solo lectura) |
| `scripts/analyze.py` | medidas, tablas, ajustes y perfiles |
| `scripts/crosscheck.py` | verificación cruzada por un segundo camino |
| `scripts/make_manifest.py` | `manifest.json` (binario, commits, configuración, huellas de cada ejecución) |
| `tablas/` | resultados agregados (CSV) y `ajuste.json` |
| `_raw/` | brutos (no se publican por su tamaño) |

## Reproducción (comandos exactos, desde este directorio)
```bash
CPU=/data/scratch-operator/rustport/marketlab/rust/tools/cpu.sh
python3 scripts/make_jobs.py design.json                      # _raw/jobs/h0001..h0168.json
echo "$PWD/design_r1r2.json $PWD/_raw/r1r2.jsonl" > _raw/jobs/h0000.rep
touch _raw/GO _raw/END
$CPU scripts/worker.sh >> _raw/worker1.log 2>&1 &              # dos trabajadores como máximo
$CPU scripts/worker.sh >> _raw/worker2.log 2>&1 &
# al terminar:
$CPU uv run -q --with numpy --with pandas --with scipy python -I scripts/analyze.py
$CPU uv run -q --with numpy --with pandas python -I scripts/crosscheck.py
python3 scripts/make_manifest.py
```
Cada ejecución R3 es determinista: `manifest.json` recoge su `log_hash`; repetirla debe dar la misma huella.
El piloto (`_raw/pilot/`, ventana 20261016T00Z, fuera de la muestra) reproduce exactamente la ejecución E5 de 50 BTC
del estudio 1 (`log_hash` 67c46be1…).
