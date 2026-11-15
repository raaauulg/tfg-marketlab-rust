# Protocolo lock-step xover, v1

Lo usan el puente R3 (`rust/xover-bridge`), los entornos de replay (en proceso, como dicts de Python) y cualquier
cliente externo, como un dashboard o un agente. El protocolo es el mismo en todos los entornos. Cambia el transporte:
en R3 es un socket, en replay una llamada de función.

## 1. Transporte (R3)

- Socket Unix (`params.socket`) que abre el lado Python. El binario se conecta como cliente.
- Cada trama lleva 4 bytes de longitud en big-endian seguidos de JSON UTF-8.
- Es estrictamente alternado: el entorno envía una observación y espera la respuesta. Mientras espera, la sim está
  parada dentro del callback de temporizador del agente puente (el bloqueo es el lock-step).

## 2. Sesión

1. El entorno envía `{"type":"hello","protocol":1,"agent_id":…,"symbol":"BTCUSDT","grid_ns":…,"start_ns":…,"depth_levels":…,"t":…}`.
2. Siguen las tramas `obs` hasta el fin de la ventana.
3. Al cerrar el socket termina la sesión, y el binario escribe `xover_bridge.json`.

## 3. Observación (`type = "obs"`)

| Clave | Tipo | Significado |
|---|---|---|
| `step` | int | índice del paso de decisión (t = step · grid) |
| `t` | int ns | tiempo desde el inicio de la ventana |
| `trade` | bool | t ≥ start_ns: se aceptan acciones |
| `valid` | bool | libro utilizable (solo en replay real; en R3 siempre es true) |
| `book` | `{"b":[[p,q]…],"a":[[p,q]…]}` | los 20 primeros niveles por lado **sin órdenes propias**; solo aparece si cambió |
| `tr` | `[[t,p,q,aggr]…]` | trades públicos nuevos visibles (sello + 10 ms ≤ t); sin trades propios |
| `pp` | `[[t,p,aggr]…]` | prints perp nuevos visibles (sello + 100 ms ≤ t) |
| `rep` | `[{"cid","st","t","rem","q","p","mk","why"}…]` | informes de órdenes propias: ACCEPTED, PARTIAL, FILLED, CANCELED, REJECTED |
| `inj` | `[…]` | resultados de inyecciones |
| `pos` | int lotes | posición spot según el entorno (comprobación) |

Unidades:

- **Precio:** ticks de 0,01 USDT.
- **Cantidad:** lotes de 1e-5 BTC.
- **aggr:** +1 compra, −1 venta.

## 4. Acciones (`type = "act"`)

`{"type":"act","a":[…],"sleep_ns":…, "wake":…, "inj":[…]}`. Cada acción de la lista `a` es una de estas:

- `["L", cid, side, price, qty]`: límite post-only.
- `["M", cid, side, qty]`: orden de mercado.
- `["C", cid]`: cancela una orden.
- `["X"]`: cancela todas las límites.

`["PM", cid, side, qty]` es una orden de mercado de la pata perp. **Nunca llega al entorno**: la ejecuta el emulador
común del host (`xover/env/perp.py`), igual en todos los entornos (ADR-0009). Sus fills llegan a la estrategia como
`Obs.perp_fills`.

**Dormir:** con `sleep_ns > 0`, el entorno no envía otra observación hasta t + sleep_ns, salvo que ocurra un evento
de la máscara `wake`:

| Bit | Evento |
|---|---|
| 1 | trades |
| 2 | informes |
| 4 | L1 |
| 8 | libro |
| 16 | perp |

Con esto, una rejilla de 1 ms tiene un coste razonable para estrategias que reaccionan a eventos (anexo §10).

## 5. Inyección de eventos

Cada elemento `inj` es `{"kind": …, …}`, y su resultado llega en la siguiente `obs.inj`.

| kind | Estado | Parámetros |
|---|---|---|
| `large_order` | implementado (R3) | side (+1/−1), qty (lotes): orden de mercado ajena (`injected`), sus fills van a `inj_fills` y no a la posición de la estrategia |
| `latency_spike` | implementado (R3) | extra_ms y duration_ms: retrasa la entrega de acciones del puente |
| `v_jump` | declarado, no implementado | bp |
| `perp_shock` | declarado, no implementado | bp y duration_ns |
| `liquidity_withdrawal` | declarado, no implementado | side, levels y duration_ns |

Lo no implementado responde `{"ok":false,"reason":"declared in protocol v1, not implemented"}`. Un `kind`
desconocido responde `"unknown event kind"`. Los entornos de replay responden `not supported`.

## 6. Registro de sesión

`xover/session/log.py` escribe un JSONL comprimido con gzip:

- `header`: protocolo, SessionInfo, especificación de la estrategia y descriptor del entorno.
- `step`: un registro por paso con acciones o inyecciones.
- `event`: load/unload de estrategia.
- `close`: incluye el sha256 del flujo de acciones.

Como entornos y estrategias son deterministas, `verify()` vuelve a ejecutar el descriptor y compara hashes.
`Playback` reenvía el flujo grabado sin la estrategia (host con `liquidate=False`).

## 7. Compatibilidad

`protocol` = 1. Hay dos reglas:

- Toda clave nueva es opcional, y un cliente debe ignorar las claves que no conoce.
- Un cambio incompatible sube el número de versión.
