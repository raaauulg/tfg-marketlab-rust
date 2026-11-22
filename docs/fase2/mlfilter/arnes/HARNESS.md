# Arnés común de mlfilter

**Versión 2 (15 nov 2026, `common/READY.v2`).** Las novedades respecto a la v1 son tres; la v1 sigue funcionando sin cambios.

- **Interfaz:** el filtro puede decidir también la salida y la ejecución de cada pata (§2 bis).
- **Conjunto de desarrollo:** se añaden columnas de cola y de llenado pasivo (§1).
- **Helpers nuevos:** `forward_path`, `dev_tape` y `mlfcommon.passive`.

La interfaz se amplió porque un filtro que solo decide la entrada como taker está acotado por los 4,6 bp de la ida y vuelta con VIP9 (véase track0/DISENO.md). Con órdenes pasivas el coste baja:

| Tabla | Maker/maker | Maker/taker |
|---|---|---|
| VIP9 | 2,2 bp | 3,4 bp |
| lp_rebate | −1,6 bp | — |

El arnés lo construye track0 y lo comparten todas las pistas. Código en `common/mlfcommon/`; se importa como biblioteca. xover se usa como biblioteca de solo lectura: no se modifica ningún fichero de xover.

**Resumen del flujo:**

1. Se entrena con el conjunto de desarrollo: eventos de T3/T4/T5 del 21 sep al 15 oct, en R2.
2. Se escribe un filtro, que es una clase Python.
3. Se valida con CV purgada por días y con una reproducción rápida en R2.
4. Se congela el PREREG.
5. track0 corre la evaluación oficial (83 ventanas; R1, R2, R3sh y R3; 4 tablas de comisión).

## 0. Entorno

```bash
# venv propio de la pista, que ve xover y mlfcommon (y pandas/pyarrow del venv común):
/data/scratch-operator/mlfilter/common/tools/mkvenv.sh /data/scratch-operator/mlfilter/trackN-xxx
trackN-xxx/.venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu   # si hace falta

# todo cómputo pesado, con un máximo de 2 trabajos simultáneos por pista y hilos fijados a 1:
MLF_GROUP=trackN MLF_SLOTS=2 /data/scratch-operator/mlfilter/common/tools/cpu.sh trackN-xxx/.venv/bin/python mi_script.py
```

`tools/cpu.sh` limita los trabajos simultáneos de cada grupo y además toma una ranura del semáforo global, que ejecuta con nice 19. Fija OMP, BLAS, MKL y torch a 1 hilo mediante variables de entorno. Dentro de PyTorch hay que llamar además a `torch.set_num_threads(1)`.

## 1. Conjunto de desarrollo

**Ficheros:**

- `common/data/dev/events.parquet`: un evento por fila (unos 1,02 M en total).
- `common/data/dev/bars/<ventana>.npz`: barras de contexto de 100 ms.
- `common/data/dev/DATA_CARD.md`: ficha de datos con las columnas, la generación y las advertencias. Hay que leerla antes de usar los datos.

**Volumen por base:**

| Base | Eventos | Por ventana |
|---|---|---|
| T3 | 37 k | 383 |
| T4 | 93 k | 963 |
| T5 | 887 k | 9 149 |

**Ventanas:** las 58 de calibración (21 sep–5 oct) y las 39 del piloto (6–15 oct). Las herramientas de desarrollo rechazan cualquier ventana de evaluación.

**Qué es un evento:** el instante en que la base está plana y fuera de bloqueo, y su señal se activa. Es exactamente la situación en que el filtro decide en línea.

**Etiquetas:**

- Operación virtual con la regla de la base: `exec_gross_bp`, `net_bp_<tabla>`, y la meta-etiqueta `y_vip9` (net_bp_vip9 > 0).
- Rendimientos a horizonte fijo: `fwd_*`.
- Triple barrera: `tb_*`.
- `avail_unfiltered`: si la base sin filtrar estaría libre en ese evento.

**Hecho clave para diseñar:** la ventaja bruta media por operación es de 0,07 a 0,5 bp, y la comisión de ida y vuelta con VIP9 es de 4,6 bp (2 × 2,3). P(net_bp_vip9 > 0) es de 0,1–1,2 %. Un filtro rentable tiene que encontrar la cola extrema o cambiar el tamaño.

**Columnas v2:**

- `tick_bp` y `spread_ticks`. El diferencial de BTCUSDT es de 1 tick en el 99,9 % de los pasos, así que una orden «1 tick dentro» queda en el toque.
- `q_touch_same` y `q_touch_opp`: la cola del toque. En los eventos su mediana es de 5–9 BTC, porque las señales disparan con la cola propia llena, frente a un clip de 0,1 BTC.
- `pe_{R1,R2}_{full,first}_s`: entrada pasiva en el toque.
- `px_{R1,R2}_{full,first}_s`: salida pasiva en el instante de la salida de la base.

Las columnas de llenado dan los segundos hasta el llenado completo o el primero, con las reglas de R1 y R2, y valen NaN si no hay llenado en 5 s. Para un TTL τ ≤ 5 s, «se llena» equivale a `pe_R2_full_s <= τ`.

El simulador está en `mlfcommon/passive.py`. Se contrastó con el ejecutor real de R1/R2 en T3 y T5 y coincide en el 99,8–100 % de los casos, en llenado sí/no y en el instante.

**Orden de magnitud:** una entrada pasiva en el toque se llena en 5 s el 69–75 % de las veces en R1, pero solo el 11–23 % en R2, según la base (tabla en DATA_CARD.md). Los llenados pasivos llegan sobre todo cuando el precio va en contra (selección adversa). Por eso la PnL se evalúa condicionada al llenado, nunca suponiéndolo.

**Etiquetas para salidas alternativas:**

- `forward_path(window, bar_k, seconds, side)`: trayectoria del mid a 100 ms tras el evento, en bp y en la dirección del lado. Es solo etiqueta, nunca rasgo.
- `forward_tensor(df, seconds)`: lo mismo para un DataFrame de eventos.
- `dev_tape(window)` + `passive.sim_passive(TapeIndex(tape), t0_ns, side, price, qty, ttl_s, rule)`: simula una orden pasiva con cualquier instante, precio o TTL dentro de una ventana de desarrollo.

**Uso:**

```python
from mlfcommon.data import load_events, context, ctx_matrix, context_tensor
df = load_events(bases=["T5"], periods=["calibration"])        # pandas
X = df[[c for c in df.columns if c.startswith("f_")]].to_numpy()
seq = context_tensor(df.iloc[:1000], seconds=30)               # (n, 300, 11) float32, normalised
```

**Exportación a otra máquina (GPU):**

- Ya hecha en `common/data/export/`: `events.parquet`, `bars.parquet` (formato largo), `DATA_CARD.md`, `SHA256SUMS` y el código de referencia de `ctx_matrix`.
- Ocupa unos 660 MB y contiene solo datos hasta el 15 de octubre.
- Se regenera con `python -m mlfcommon.dataset export DIR`.
- v2: sha256 de `events.parquet` 9736a06f…. La exportación v1 sigue en `data/export_v1/`, y la v1 del conjunto en `data/dev/events_v1.parquet`; las columnas v1 son idénticas.
- Fuera de VM3 no están las cintas, así que `sim_passive` en instantes arbitrarios solo funciona aquí. Allí se usan las columnas `pe_*` y `px_*` precalculadas y la trayectoria del mid (`bars.parquet`).

## 2. Interfaz de filtro

Un módulo `.py` con una clase que hereda de `mlfcommon.filter.SignalFilter`:

```python
from mlfcommon.filter import SignalFilter

class MiFiltro(SignalFilter):
    def __init__(self, params, artifacts, rng):   # artifacts: nombre -> Path, ya verificado por sha256
        super().__init__(params, artifacts, rng)
        # cargar aquí los artefactos: pickle, joblib, torch.jit.load(..., map_location="cpu"),
        # onnxruntime.InferenceSession(str(path)), npz...
    def reset(self, session):                     # {"seed", "duration_s", "base", "fees", "clip_lots"}
        ...                                       # reiniciar el estado de la sesión (filtros con estado)
    def decide(self, ev) -> float:                # 0 = abstenerse; 1 = tamaño base; hasta size_max
        ...
    def on_outcome(self, out):                    # opcional: resultado realizado de un evento aceptado
        ...
```

**`ev`, de tipo `mlfcommon.events.SignalEvent`, contiene:**

| Campo | Contenido |
|---|---|
| `base` | `"T3"`, `"T4"` o `"T5"` |
| `t_ns` | ns desde el inicio de la ventana. Nunca se da la fecha ni el entorno. |
| `side` | ±1 |
| `x` | vector `FEATURES` (float64): los 16 de xover más 15 extra (`sig`, `vpin`, `aq_rel`, `t_s`…) |
| `sig` | estadístico de la señal |
| `clip_lots` | tamaño base |
| `book` | top 20 niveles del libro |
| `ev.context(seconds)` | barras de 100 ms, idénticas a `mlfcommon.data.context` fuera de línea |
| `ev.feature("vpin")` | acceso a un rasgo por nombre |

**`out`, de tipo `TradeOutcome`, contiene:** `gross_bp` y `net_bp[tabla]` realizados, calculados con los llenados del entorno.

**Reglas del filtro:**

- Ha de ser determinista dada la semilla: solo usa `self.rng`.
- Solo lee lo que recibe; no puede leer ficheros salvo sus artefactos.
- La inferencia corre en CPU dentro del bucle de la estrategia. Presupuesto orientativo: menos de 1 ms por llamada. T5 genera unos 9 000 eventos por ventana.
- `on_position` se llama en cada paso de 100 ms con posición abierta, así que debe ser barato: menos de 0,2 ms.
- Valen modelos destilados.

## 2 bis. Interfaz v2: salida y ejecución (`mlfcommon.actions.Decision`)

`decide(ev)` puede devolver un número, como en la v1, o un `Decision`, o un dict con sus campos:

```python
from mlfcommon.actions import Decision, HOLD_SET      # HOLD_SET = (0.5, 1, 2, 5, 10, 30, 60) s
return Decision(size=1.0,
                hold_s=5.0,                 # barrera vertical; None = H_s de la base
                exit="barrier",             # "base" | "time" | "barrier" | "model"
                tp_bp=2.0, sl_bp=2.0, trail_bp=None,       # sobre el retorno del mid desde el VWAP de entrada
                entry="passive", entry_offset=0, entry_ttl_s=2.0, entry_expiry="cancel",   # o "market"
                exit_exec="passive", exit_offset=0, exit_ttl_s=1.0)  # al vencer, la salida pasiva pasa a mercado
```

**Reglas de salida:**

| Regla | Comportamiento |
|---|---|
| `"base"` | H y condición de salida de la base (T4/T5) |
| `"time"` | solo `hold_s` |
| `"barrier"` | `tp_bp`, `sl_bp` y/o `trail_bp`, con vertical `hold_s` |
| `"model"` | el filtro implementa `on_position(pv) -> bool`, que se llama en cada paso de 100 ms mientras la posición está abierta |

En la regla `"model"`, `pv` es un `PositionView` con `side`, `qty_lots`, `t_ns`, `t_entry_ns`, `entry_px`, `ret_bp`, `peak_bp`, `book` y `features()`. La barrera vertical `hold_s` siempre se aplica, en todas las reglas.

**Ejecución:**

- `"market"`: taker.
- `"passive"`: orden post-only en el toque, o `offset` ticks dentro sin cruzar nunca, con TTL de 0,1 a 10 s.
  - Si la entrada vence, se cancela el resto. Con `entry_expiry="cancel"` la operación se descarta, o se conserva el llenado parcial; con `"market"` el resto pasa a mercado.
  - Una salida pasiva que vence pasa siempre a mercado.

**Llenados:** los pone cada entorno con sus propias reglas (R1 toque, R2 cola, R3 motor de casamiento). El envoltorio solo envía órdenes, de modo que el contraste R1/R2/R3 sigue siendo honesto.

**Compatibilidad:**

- Un número, o un `Decision(size=s)` con todo lo demás por defecto, lo ejecuta la base sin cambios. Con `accept_all` el resultado es idéntico a la base.
- Cualquier otro `Decision` lo ejecuta la máquina `ManagedTrade` del envoltorio, mientras la base espera bloqueada. Su estado interno, como las EWMA de T4 o T5, se sigue actualizando.
- Test: un `Decision(hold_s=H_base)` a mercado, que pasa por la máquina gestionada, da llenados idénticos a la base en T3, T4 y T5.

**Resultados:** `TradeOutcome` añade `maker_entry` y `maker_exit`, la fracción llenada como maker. El resumen del filtro (`devreplay` y la evaluación oficial) añade `managed`, `passive_entries`, `passive_entry_fill` y `converted`.

Ejemplo: `common/examples/example_v2_filter.py` con `entries_v2.json`.

**Especificación (JSON) y sha256 fijados:**

```json
{"module": "/abs/trackN/filter.py", "sha256": "<sha256 del .py>", "class": "MiFiltro",
 "params": {"p_min": 0.6},
 "artifacts": {"model": {"path": "/abs/trackN/artifacts/model.onnx", "sha256": "<sha256>"}}}
```

- Filtros predefinidos: `{"builtin": "accept_all"}`, `{"builtin": "reject_all"}` y `{"builtin": "threshold", "params": {"feature": "sig", "thr": 6}}`.
- Para calcular un sha256: `sha256sum fichero`.

Ejemplo completo: `common/examples/example_filter.py` con `example_weights.npz` y `entries_example.json`.

## 3. La estrategia envoltorio `MLF`

`mlfcommon.wrapper.FilteredTaker` está registrada en xover como `"MLF"`. Envuelve T3, T4 o T5 con los parámetros congelados del estudio 1 y solo controla la entrada:

- Si el tamaño devuelto por el filtro es ≥ 1 lote, la base entra con ese tamaño. La salida no cambia: H_s o su condición de salida.
- Si el filtro se abstiene, la base aplica su bloqueo de 1 s.
- Con `accept_all` la envoltura es la base misma: los tests lo comprueban con llenados idénticos en R2 y `log_hash` idéntico en R3.

Toda la estrategia solo ve `Obs` del SDK, así que corre igual en R1, R2, R3 y R3-sombra (REQ-CORE-01).

Especificación de una entrada (la usan `devreplay` y la evaluación oficial):

```json
{"base": "T5", "filter": { ...especificación del filtro... }, "size_max": 1.0}
```

**Métricas:** `net_bp` está en bp del nocional del clip base (0,1 BTC), igual que en el estudio 1. Si el tamaño es mayor que 1, la PnL escala con él.

## 4. Validación de desarrollo

```python
from mlfcommon.cv import purged_day_folds, policy_pnl, day_bootstrap_ci
for tr, te in purged_day_folds(df, n_folds=5, embargo_days=1): ...
tab = policy_pnl(df_test, size)      # PnL por ventana y base con la regla de disponibilidad en línea
```

`policy_pnl` reproduce el flujo de eventos con la regla real: un evento aceptado ocupa la base hasta su salida virtual más 1 s, y los eventos de ese intervalo no se ofrecen. Es una estimación. La PnL real se mide con:

```bash
MLF_GROUP=trackN MLF_SLOTS=2 common/tools/cpu.sh trackN/.venv/bin/python -m mlfcommon.devreplay entries.json \
    --windows pilot --envs R1,R2 --out trackN/runs/dev/v1     # o --windows calibration | all | TOKEN,TOKEN; --minutes N
```

- Añade como referencia T3, T4 y T5 sin filtrar.
- Escribe un jsonl por ventana y `summary.csv`: media de net_bp por ventana en cada tabla, con IC 95 % por días.
- Coste: unos 25–40 s por ventana y entorno.

**Protocolo recomendado:**

1. Selección de modelo con CV purgada dentro de la calibración.
2. Un solo vistazo al piloto, como holdout temporal, con `policy_pnl` y `devreplay`.
3. Congelar.

## 5. Coste y CPU

- Una reproducción R2 de 6 h con 3 estrategias tarda unos 25 s.
- Una sesión R3 de 6 h tarda unos 11 min por entrada.
- Una simulación de sombra tarda unos 7 min.
- En desarrollo, como máximo 2 trabajos simultáneos por pista.

## 6. Evaluación oficial (la corre track0)

**Contrato de la pista**, en `trackN-xxx/`:

- `official.json`:

  ```json
  {"python": "/abs/trackN-xxx/.venv/bin/python",
   "entries": {"tN_T3": {...entrada...}, "tN_T4": {...}, "tN_T5": {...}}}
  ```

  `python` es opcional; por defecto se usa `trackN/.venv/bin/python` si existe.
- `PREREG.md` congelado. Debe incluir el sha256 de `official.json`, y `official.json` fija a su vez los sha256 del filtro y de los artefactos.
- `FROZEN`: una línea con el sha256 de `PREREG.md`. Este fichero señala que la pista está lista.

**Qué hace track0:**

```bash
python -m mlfcommon.official plan /data/.../trackN-xxx [más pistas] --batch NOMBRE
python -m mlfcommon.official launch NOMBRE --par 8        # hasta 8 ranuras; reanudable; STOP tras el segundo fallo
python -m mlfcommon.official report /data/.../trackN-xxx
```

**Entornos:**

- R1 y R2 sobre la cinta real.
- R3: puente con latencia constante de 2 ms.
- R3sh1 y R3sh2: reglas de R1 y R2 sobre la cinta de sombra de la misma ventana y semilla. La sombra se vuelve a simular y debe reproducir el `log_hash` del estudio 1.

**Comprobaciones:** cada trabajo verifica `FROZEN`, el sha256 de `official.json` dentro del PREREG, y el módulo y los artefactos del filtro.

**Atajo «nunca opera»** (aprobado por el autor). Una entrada cuyo filtro es literalmente `{"builtin": "reject_all"}` funciona así:

- Corre R1, R2, R3sh1 y R3sh2 en las 83 ventanas.
- Corre R3 solo en 5 ventanas de verificación: una de cada 17 (índices 0, 17, 34, 51 y 68).
- En cada una exige que el `log_hash` sea igual al de la sombra, que la PnL sea exactamente 0 y que no haya llenados. Si todo se cumple, el informe sustituye las demás ventanas R3 por 0 y lo declara en `meta.json`, apartado `never_shortcut`.
- Si alguna verificación falla, el lanzador añade automáticamente las 83 sesiones R3.
- La pista tiene que escribir esta regla en su PREREG. Cualquier filtro que opere, aunque sea raramente, corre completo.

**Salidas**, en `common/runs/official/<pista>/report/`:

| Fichero | Contenido |
|---|---|
| `tab_pnl.csv` | entrada × entorno × comisión: media e IC 95 % por días (B = 10 000, semilla 20261111) |
| `tab_delta.csv` | diferencia emparejada frente a la base sin filtrar y frente a track0, con IC y p |
| `tab_rho.csv` | ρ y τ_b entre entornos sobre el conjunto de entradas, con IC |
| `tab_accept.csv` | tasa de aceptación y tamaño medio |
| `RESULTS_tables.md` | resumen de las tablas anteriores |

Cada pista redacta su `RESULTS.md` a partir de estas tablas.

**Referencias:**

- T3, T4 y T5 sin filtrar: resultados del estudio 1, con el mismo código, binario y semillas.
- Línea base: track0.
