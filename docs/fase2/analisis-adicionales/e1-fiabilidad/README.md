# e1-fiabilidad: reanálisis posterior del estudio 1 (fiabilidad, familias, intervalos por estrategias)

Análisis exploratorio, posterior al prerregistro, sobre los resultados ya publicados del estudio 1. No ejecuta
ninguna simulación ni cambia ningún veredicto. Protocolo congelado en `PROTOCOLO.md` (sha256 y hora en
`CONGELADO.txt`). Los resultados se describen en el apartado 9.7 de la memoria; el informe interno que cita el
protocolo no se publica.

## Datos de entrada (solo lectura)

- `/data/scratch-operator/xover/runs/eval/{real,shadow}/<ventana>.jsonl` y `.../r3/<ventana>/<entrada>.json`: solo el
  campo `metrics` de las 17 titulares y las 3 anclas, entornos R1, R2, R3sh2, R3, 83 ventanas del 16 oct al 7 nov de
  2026 (se comprueba que ninguna es ≥ 2026-11-08). No se leen datos sellados.
- `/data/scratch-operator/xover/xover/analysis/ranking.py` (código congelado), cargado por ruta para la verificación
  cruzada; `runs/eval/analysis.json` y `extra.json` para comparar con lo publicado.

## Comando exacto (desde este directorio)

```bash
uv run -q --with numpy python -I extraer.py                                   # -> datos/por_ventana.csv (14 s)
R="uv run -q --with numpy --with pandas --with scipy python"
$R a0_control.py      # control: reproduce las cifras publicadas por dos caminos   (10 s)
$R a1_fiabilidad.py   # P1: test-retest por mitades de días (352 716 particiones)   (40 s)
$R a2_familias.py     # P2: concordancia dentro de familia y centrada               (20 s)
$R a3_estrategias.py  # P3: IC por estrategias, doble, jackknife, contrastes de H2  (2 min)
$R a4_magnitud.py     # extra (f): medidas sensibles a la magnitud                  (3 s)
```

Versiones usadas: Python 3.12, numpy, pandas, scipy y matplotlib resueltas por `uv` el 2026-12-03. Todo es
determinista (semillas 20261111, 20261203, 20261204, 20261204+1 en scipy).

## Ficheros

| fichero | contenido |
|---|---|
| `comun.py` | carga, rangos, ρ vectorizado, τ_b propio, bootstrap por días idéntico al publicado |
| `datos/por_ventana.csv` | entorno × entrada × ventana: `net_bp_{retail,vip9,lp_rebate,zero}`, `traded_usdt`, `n_fills` |
| `resultados/a0_control.csv` | cifra publicada, cálculo propio, segundo camino (scipy o `ranking.py`), coincide al 3.er decimal |
| `resultados/a1_resumen.csv` | distribución (media, percentiles 0–100) de cada estadístico de mitades: `r_E` (test–retest a media longitud), `rSB_E` (Spearman–Brown), `c_E~F` (cruzada entre mitades distintas), `s_E~F` (misma mitad), `t_E~F` = √(r_E r_F), `d_E~F` = c − t, `des_E~F` = c/t, `tSB_E~F`; por tabla (vip9, zero), conjunto (17, sin T2) y método (todas, 5 000 al azar) |
| `resultados/a1_particiones_especiales.csv` | par/impar (la publicada) y primeros/últimos 11 días |
| `resultados/a1_mc5000_{vip9,zero}.csv` | valores por partición de las 5 000 particiones al azar |
| `resultados/a2_familias.csv` | por familia y par: ρ, τ_b (propio y scipy), rangos, p exacto de permutación, ρ crítico al 5 %, p mínimo, IC por días, IC de Fisher (n ≥ 5) |
| `resultados/a2_global_centrado.csv` | pares dentro/entre familias (concordantes, discordantes, τ), ρ combinado dentro de familia, ρ global centrado, p de permutación estratificada, IC por días |
| `resultados/a3_ic.csv` | IC de θ0 = ρ(R1,R3), θ1 = ρ(R2,R3), θ2 = θ1 − θ0, θ3 = ρ(R3sh2,R3) por días, estrategias (percentil, BCa propio, BCa scipy, sin duplicados), doble y Fisher |
| `resultados/a3_jackknife.csv` | valor sin cada estrategia o familia, cambio y error típico jackknife |
| `resultados/a3_h2_contrastes.csv` | Williams, Steiger, Zou, permutación exacta R1↔R2 (2^17) y comprobación de las fórmulas por simulación |
| `resultados/a3_h2_extremo.csv` | por qué el extremo superior del IC por días de H2 es la estimación (fracciones >, =, <) |
| `resultados/a3_h2_pares.csv` | los 136 pares: signo en R1, R2, R3 y fracción de réplicas por días en que se invierte |
| `resultados/a4_magnitud.csv`, `a4_estratos.csv` | medidas sensibles a la magnitud y concordancia por estratos de separación en R3 |
