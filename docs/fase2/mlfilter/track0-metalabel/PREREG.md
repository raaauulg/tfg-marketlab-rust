# track0: prerregistro (meta-etiquetado con GBM, línea base de mlfilter)

Este prerregistro se congela con su sha256 en `FROZEN` antes de la evaluación oficial. Después no se cambia: cualquier desviación se declara en RESULTS.md.

- Fecha: 15 nov 2026.
- `official.json`, sha256 **`cbc601cca4cf04da122391c74090a61dab06ee247e240b971824db6b6053f0e2`**.

## 1. Datos y disciplina

**Desarrollo.** Solo se usó el periodo del 21 sep al 15 oct de 2026: calibración (21 sep–5 oct) y piloto (6–15 oct), en R2. La fuente es el conjunto `common/data/dev/events.parquet` v2, sha256 `9736a06f2e93deac74cce842263545b018141e05089078c08df5eee6a42b5471`.

**Lo que no se ha usado:**

- Ninguna ventana de evaluación (16 oct–7 nov): ni cintas, ni etiquetas, ni resultados por ventana del estudio 1.
- Nada sellado: BTCUSDT ≥ 8 nov y ETHUSDT.

**Declaración.** El periodo de evaluación ya se usó en el estudio 1 con las señales sin filtrar. Eso no afecta a ninguna decisión de este documento.

## 2. Selección del modelo en desarrollo

Detalle en DISENO.md; resultados en `runs/cv/*.json`.

**Familias evaluadas,** con CV purgada por días (5 pliegues, embargo de 1 día) dentro de la calibración y objetivo VIP9:

| Familia | Modelo | Regla de decisión | Rejilla |
|---|---|---|---|
| v1-reg | LightGBM, regresión L2 de la PnL neta VIP9 de la operación de la base | actuar si pred ≥ θ | 8 umbrales θ |
| v1-clf | LightGBM, clasificador sobre y_vip9 o sobre la triple barrera tb_{H}s_1sd = +1 (H = horizonte de la base) | actuar si p ≥ p* | 5 umbrales p* por etiqueta |
| x | interfaz v2 con un menú de 16 acciones: base; mercado con H ∈ {1, 5, 30} s; pasiva en el toque con TTL τ ∈ {1, 5} s y H ∈ {1, 5, 30}, con salida a mercado o pasiva con TTL 1 s; un regresor L2 por acción | argmax, actuar si pred ≥ θ | 8 umbrales θ |

En total son 3 bases × (8 + 10 + 8) = 78 configuraciones.

**Regla de elección.** Se toma la configuración de mayor PnL media por ventana en la CV, siempre que el límite inferior de su IC 95 % bootstrap por días sea > 0. Si ninguna lo cumple, la elección es abstenerse siempre.

La PnL de la CV se calcula con la regla secuencial en línea: una acción ocupa la base su duración más 1 s.

**Desviación declarada antes de congelar.** DISENO.md fijaba inicialmente «la media máxima; si es ≤ 0, abstenerse». Con esa regla se habrían elegido dos políticas que operan una sola vez en las 58 ventanas de CV:

- T4-x con θ = 2: +0,03 bp por ventana, IC [0,00; 0,08].
- T3-v1-clf(y_vip9) con p* = 0,7: +0,15 bp por ventana, IC [0,00; 0,44].

La regla se endureció tras ver la CV para exigir evidencia (límite inferior del IC > 0). Así se evita seleccionar sobre una única operación. Endurecer la regla va en la dirección conservadora.

**Resultado de la selección.** Ninguna configuración cumple la regla en ninguna base, así que la elección es **abstenerse siempre** en T3, T4 y T5 y en las dos variantes.

| Base | Mejor CV (v1-reg) | Mejor CV (x) | Siempre la acción de la base | Mejor acción fija del menú x |
|---|---|---|---|---|
| T3 | 0 (θ = ∞) | 0 (θ = ∞) | −1142 | −44,0 (pp1_H30) |
| T4 | 0 (θ = ∞) | +0,03 [0,00; 0,08] (θ = 2, 1 operación) | −3903 | −254,9 (pp1_H30) |
| T5 | 0 (θ = ∞) | 0 (θ = ∞) | −21750 | −291,8 (pp1_H30) |

Unidades: bp por ventana de 6 h con VIP9.

## 3. Modelo final congelado

Las tres entradas son el filtro predefinido `{"builtin": "reject_all"}`: nunca se envía ninguna orden. No hay artefactos de modelo.

| Entrada | Base | Filtro |
|---|---|---|
| t0_T3 | T3 (D_s 1, H_s 5, z 4) | reject_all |
| t0_T4 | T4 (D_s 0,3, H_s 1, β 0,7156, k 5) | reject_all |
| t0_T5 | T5 (H_s 1, θ 0,8) | reject_all |

El código del modelo (`filter_t0.py`, sha256 `a72181bf…`, y `code/*.py`) queda como registro de la selección. No se usa en la evaluación.

## 4. Hipótesis y criterio de éxito

**Configuración común:**

- Comisión primaria: VIP9. Entorno primario: R3.
- Se informan todos los entornos (R1, R2, R3sh1, R3sh2, R3) y las 4 tablas de comisión.
- Unidad: PnL neta media por ventana (bp del clip base), sobre las 83 ventanas de evaluación.
- IC 95 % por bootstrap de bloques de días: B = 10 000, semilla 20261111 (`mlfcommon.official report`).
- Holm sobre las 3 bases dentro de cada hipótesis, α = 0,05, con p = P_bootstrap(diferencia ≤ 0).

**Hipótesis:**

- **H-a (filtrar mejora a la señal sin filtrar), por base:** media(t0_b − b sin filtrar) > 0 con VIP9 en R3, con el IC 95 % por encima de 0 tras Holm.
  - Predicción: se confirma en las tres bases. La PnL de t0 es 0 y la de la base sin filtrar es negativa con VIP9.
- **H-b (el filtro vuelve la señal rentable), por base:** media(t0_b) > 0 con VIP9 en R3 y el IC por encima de 0.
  - Predicción: no se confirma; la PnL es 0 por construcción.
- **Criterio de éxito de la pregunta del estudio para track0:** H-b confirmada en al menos una base. Predicción: no.

**Comparaciones para las demás pistas:** track0 es su línea base. Comparar con track0 equivale a comparar con 0 en todos los entornos y comisiones.

**ρ entre entornos:** se calcula sobre el conjunto de entradas del informe (track0 más T3/T4/T5 sin filtrar). Las tres entradas de track0 empatan a 0, así que se informa, pero no se interpreta como prueba de concordancia del filtro.

## 5. Protocolo de evaluación (atajo «nunca opera», aprobado por coordinación)

1. **Alcance.** El atajo se aplica solo a entradas cuyo filtro congelado es literalmente `{"builtin": "reject_all"}`. Aquí lo son las tres. Cualquier filtro que opere, aunque sea raramente, se evalúa completo.
2. **R1, R2, R3sh1 y R3sh2:** las 83 ventanas.
3. **R3:** solo 5 ventanas de verificación, elegidas por una regla fija: una de cada 17 ventanas de evaluación en orden temporal (índices 0, 17, 34, 51 y 68). Son 20261016T00Z, 20261021T00Z, 20261025T06Z, 20261031T00Z y 20261104T06Z, de cinco días distintos.
4. **Verificación,** en cada ventana de verificación:
   - el `log_hash` de la sesión R3 es igual al de la sombra de la misma ventana y semilla, que a su vez reproduce el `log_hash` del estudio 1;
   - la PnL es exactamente 0 en las 4 tablas;
   - no hay ningún llenado.
5. **Sustitución.** Si las 5 verificaciones se cumplen, la PnL R3 de las otras 78 ventanas se sustituye por 0 y el informe lo declara en `meta.json`, apartado `never_shortcut`.
6. **Vuelta atrás automática.** Si alguna verificación falla, el lanzador añade la sesión R3 completa de las 83 ventanas de esa entrada (`mlfcommon.official._never_fallback`).

## 6. Riesgos y desviaciones posibles

- Si alguna sesión R3 de verificación no reproduce la sombra, se aplica el paso 6 del protocolo y se declara.
- Cualquier otra desviación se informa en RESULTS.md con su motivo.
