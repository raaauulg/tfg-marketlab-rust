# ml-bases: líneas base triviales y diagnósticos de discriminación del estudio 2

Análisis exploratorio posterior a los prerregistros (ver `PROTOCOLO.md`, congelado en `CONGELADO.txt`; desviaciones
en su §12). Los resultados se describen en el apartado 10.6.2 de la memoria; el informe interno que cita el
protocolo no se publica.

Lee solo el conjunto de desarrollo del estudio 2 (`mlfilter/common/data/dev`, 21 sep–15 oct 2026), artefactos y
registros de las pistas; no lee nada sellado ni ejecuta el mercado. No modifica nada fuera de este directorio.

## Comando exacto

Desde este directorio (cada paso pesado por `cpu.sh`, una ranura; s4 usa una por señal):

```bash
export PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONPATH=$PWD
C=/data/scratch-operator/rustport/marketlab/rust/tools/cpu.sh
T0=/data/scratch-operator/mlfilter/track0-metalabel/.venv/bin/python   # LightGBM 4.7.0, scikit-learn, mlfcommon
T1=/data/scratch-operator/mlfilter/track1-deep/.venv/bin/python        # torch (solo inferencia)
$C $T0 s1_gbm_controles.py   > _raw/s1.log   # controles C1–C3 + regeneración determinista de track0  (~25 min)
$C $T1 s2_tcn.py             > _raw/s2.log   # inferencia de las redes tcn10_cal_* + control C4          (~10 min)
$C $T0 s3_bases.py           > _raw/s3.log   # umbral univariante y logística, ajustados solo en D
for b in T3 T4 T5; do $C $T0 s4_evaluar.py $b > _raw/s4_$b.log & done; wait   # evaluación en P (T5 ~18 min)
$T0 s4_combinar.py           > _raw/s4c.log  # Holm, CSV
$C $T0 s5_verificar.py       > _raw/s5.log   # segundo camino + revisión manual de eventos
```

`_raw/` guarda predicciones por evento y registros; no se publica por su tamaño.

## Ficheros de resultados (CSV)

Particiones: D = calibración (58 ventanas, 15 días, 21 sep–5 oct), P = piloto (39 ventanas, 10 días, 6–15 oct).
Todas las cifras en pb del nocional del clip; coste de ida y vuelta a mercado 4,6 pb. IC 95 % percentil por
bootstrap de bloques de días (B = 2 000, semilla 20261111). Identificadores: S0 sin filtrar, S1 aleatorio,
S2 umbral univariante, S3 logística, S4 meta-etiquetado (GBM), S5 red convolucional, S6 reglas fijas del estudio
(dentro de muestra en P), S7 oráculo.

| Fichero | Contenido |
|---|---|
| `resumen.csv` | señal × puntuación: decisión con la regla del estudio, extremo al 1 %, AUC y Spearman en P |
| `decision.csv` | nivel de decisión en P (evaluador secuencial): operaciones, tasa de aceptación, bruto/neto por operación, neto por ventana, IC; nula del filtro aleatorio con la misma tasa y acción (filas S6) |
| `extremo.csv` | bruto por operación del q superior (q = 0,1–10 %) de cada puntuación en P, IC, nula aleatoria (2 000 réplicas) y percentil |
| `discriminacion.csv` | Spearman y AUC (bruto > 4,6; bruto > 0) con IC, dentro de muestra, fuera de pliegue (D) y fuera de muestra (P) |
| `contrastes.csv` | 12 diferencias emparejadas al 1 % (aprendido − línea base), p bootstrap y Holm |
| `calibracion.csv` | previsto frente a realizado por deciles, 1 %, 0,1 % y máximo (P) |
| `oraculo.csv` | oráculo en P con y sin flujo secuencial |
| `univariantes_P.csv` | los 12 candidatos univariantes (secundario) |
| `verificacion.csv` | segundo camino independiente (diferencia máxima 0,022 pb sobre −22 196 pb/ventana) |
| `bloques.csv` | número de bloques de días y sus límites |
