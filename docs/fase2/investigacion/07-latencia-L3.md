# Latencia mínima y granularidad (L3) para BTC: qué existe y qué conviene capturar

Fecha de la investigación: 2026-11-11. Leyenda: [V] verificado en la fuente enlazada (consulta del 2026-11-11); [I] inferido o de fuente no oficial; [T] confirmado por las pruebas en vivo del proyecto desde Madrid.

## 1. Binance: feeds y velocidad

### Spot, JSON (stream.binance.com:9443) [V]
Fuente: https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams
- `@aggTrade`, `@trade`, `@blockTrade`, `@bookTicker`: tiempo real.
- `@depth@1000ms` o `@depth@100ms` (diff) y `@depth{5,10,20}@{1000ms|100ms}` (parcial). El mínimo es 100 ms; no hay "0 ms" en spot.
- Klines, tickers, `avgPrice`, `referencePrice`: 1000-2000 ms.
- [T] depth@100ms y bookTicker funcionan desde Madrid.

### Spot, SBE (stream-sbe.binance.com) [V]
Fuente: https://developers.binance.com/docs/binance-spot-api-docs/sbe-market-data-streams
- `@trade`: tiempo real. `@bestBidAsk`: tiempo real cuando cambia el libro, con auto-culling (bajo carga puede descartar eventos viejos de un símbolo).
- `@depth` (diff): 20 ms. `@depth20` (snapshot top-20): 50 ms.
- Marcas de tiempo en microsegundos.
- Clave: solo Ed25519, en la cabecera `X-MBX-APIKEY` al abrir la conexión; sin firma ni timestamp. No requiere permisos especiales (vale una clave de solo lectura). Los whitelists de símbolos no afectan; si la clave tiene whitelist de IP, solo funcionan esas IP.
- Límites: conexión válida 24 h (evento `serverShutdown` previo); ping del servidor cada 20 s, hay que responder pong en 1 min; 5 mensajes de control por segundo; 1024 streams por conexión; 300 intentos de conexión por IP cada 5 min.
- [T] sin clave el endpoint responde "No X-MBX-APIKEY header"; desde EE. UU. devuelve 451.

### WebSocket API (ws-api) [I]
Es para peticiones/respuestas (snapshots `depth`, órdenes), no para push de profundidad más rápido que los streams. No encontré en esta ronda una ventaja de velocidad documentada; no es una fuente de datos más fina.

### FIX Market Data (fix-md.binance.com) [V]
Fuente: https://developers.binance.com/docs/binance-spot-api-docs/fix-api
- Puerto 9000 FIX plano, 9001 FIX con respuesta SBE, 9002 SBE/SBE.
- Streams: trade (tiempo real), book ticker (tiempo real, profundidad 1), diff depth 100 ms en FIX plano y 20 ms en SBE; snapshot inicial hasta 5000 niveles por lado.
- Clave Ed25519 con permiso `FIX_API` o `FIX_API_READ_ONLY`; Logon firmado.
- Límites: 2000 mensajes/60 s en sesión de market data; 100 conexiones TCP por cuenta; 1000 streams por conexión; 300 intentos/300 s.
- Conclusión: NO da datos más rápidos ni más granulares que el SBE WebSocket (mismos 20 ms); su ventaja es el snapshot de hasta 5000 niveles y el protocolo FIX. [V para los datos; la conclusión es inferencia mía]

### USDⓈ-M futures (fstream.binance.com) [V parcial]
Fuente: https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Diff-Book-Depth-Streams (resumen de la búsqueda; la página no se pudo leer completa).
- Diff depth: `@depth` (250 ms por defecto), `@depth@500ms`, `@depth@100ms`. No encontré ninguna variante 0 ms en la documentación pública.
- Existe un stream `@rpiDepth@500ms` (órdenes RPI, desde 2025-11) con 500 ms; no aporta velocidad.
- [T] bookTicker en tiempo real y depth@100ms funcionan desde Madrid.
- No he verificado si los futuros tienen un stream binario SBE; no consta en lo leído.

### ¿Hay L3 en Binance? [I, con base en la documentación leída]
No. Ningún stream (JSON, SBE ni FIX) expone IDs de órdenes individuales; todo es nivel de precio agregado (L2/MBP). El feed más fino es el diff depth SBE a 20 ms, que son lotes de cambios por nivel, no eventos por orden.

### Endpoints solo para market makers [V parcial / I]
Fuente: https://www.binance.com/en/support/faq/detail/7df7f3838c3b49e692d175374c3a3283 (FAQ de 2022) 
- Binance Futures ofrece REST/WebSocket de baja latencia solo a usuarios de alta frecuencia inscritos en un programa de liquidez (USDⓈ-M/COIN-M Maker); solicitud por VIP Portal con whitelist de IP. Umbrales históricos del programa: 1000 BTC en spot o 3000 BTC en futuros a 30 días (anuncio antiguo, posiblemente desactualizado).
- No encontré documentación pública vigente de "FAPI-MM" ni de requisitos de colocation. Es un canal institucional; queda fuera del alcance del TFG. Además, Binance Margin anunció "special API keys" de menor latencia (https://www.binance.com/en/support/announcement/971be9ba64c24dd1a56f942eff74845a), no revisado en detalle.

## 2. Aproximar L3 desde L2 + BBO + trades [V/I]
- Con L2 solo se ve el tamaño agregado por precio, no la posición en la cola; el seguimiento exacto exige MBO/L3 (https://databento.com/blog/getting-queue-position-from-l2-and-order-book-data) [V].
- Método habitual: modelo FIFO, y cuando baja la profundidad en un nivel sin trade, se atribuye a cancelaciones y se reparte según un modelo paramétrico (parámetro de sesgo de cancelación entre -1 y 1; las cancelaciones suelen venir del final de la cola) [V, Databento]. Las ejecuciones (trades reales) sí consumen la cabeza de la cola con certeza, lo que ancla la estimación.
- Con diff depth de 20 ms + trades en tiempo real se puede separar, por ventana, "volumen ejecutado" de "cancelado neto". Es el máximo observable: un flujo agregado por nivel, no órdenes.
- Referencias académicas: Moallemi y Yuan, "A Model for Queue Position Valuation in a Limit Order Book" (Columbia, 2016) [V]; modelos probabilísticos de cola del backtester hftbacktest (no verificados en esta ronda) [I].
- Límites [I]: no se distinguen altas de órdenes nuevas frente a cancelaciones en el mismo nivel dentro de un lote; los lotes de 20 ms pierden el orden intra-lote; un ID de orden, el tamaño individual y las modificaciones son irrecuperables; el error crece con la profundidad del nivel y con la actividad de cancelación (muy alta en BTC). Valen como variable de microestructura (desequilibrio, intensidades), no como verdad de colas.

## 3. Venues con L3 público y proveedores históricos

| Venue | Estado y acceso | Fuente |
|---|---|---|
| Coinbase Exchange | Canales `full` y `level3` por WebSocket, exigen autenticación (clave API firmada con passphrase). Un hilo de junio de 2026 sugiere dudas sobre si hace falta cuenta institucional; sin confirmar oficialmente. Los mensajes autenticados no llevan secuencia incrementada (no se detectan pérdidas). Existe además un feed directo `ws-direct` autenticado. [V] | https://docs.cdp.coinbase.com/exchange/websocket-feed/authentication |
| Kraken Spot | Canal `level3` en WS v2, autenticado (token de GetWebSocketsToken); REST `/private/Level3`; FIX en colocation. Requisitos de nivel de cuenta o símbolos: no especificados en la guía. [V] | https://docs.kraken.com/exchange/guides/general/l3-data |
| Bitfinex | Libros crudos `R0` por WebSocket público: cada entrada con ID de orden; precio 0 = borrado; checksum CRC32 opcional. Es L3 real y público. [V] | https://docs.bitfinex.com/reference/ws-public-raw-books |
| Bitstamp | Canal `live_orders` en WS v2 (creada/borrada/cambiada por orden) según clientes de terceros; no pude leer la especificación oficial ni confirmar su estado en 2026. [I] | https://www.bitstamp.net/websocket/v2/ |
| Bullish | WebSocket público solo L1/L2 y trades; no encontré L3. [I] | https://docs.exchange.bullish.com/ |
| Binance | L2 únicamente. | secc. 1 |

Proveedores históricos [V parcial, sin precios fiables]:
- Tardis.dev: L2 incremental de 50+ exchanges; Binance futuros USDⓈ-M con todas las actualizaciones L2, Binance spot agregado a 100 ms; Coinbase es el venue vinculado a L3 (https://docs.tardis.dev/faq/data). Un listado de terceros cita un plan Academic de 49 USD/mes, sin verificar en la web oficial.
- CoinAPI: L3 solo en cuatro exchanges (Bitso, Coinbase, Poloniex Futures, SeedCX según su blog, parte interesada); Binance en L2 (https://www.coinapi.io/blog/bulk-historical-level-3-crypto-data).
- Kaiko: descrito como solo L2/tick-by-tick de libro agregado (según la comparativa de CoinAPI, sesgada); distribuido también vía Deutsche Börse.
- Databento: no obtuve información sobre cobertura cripto.
Conclusión: ningún proveedor ofrece L3 de Binance, porque Binance no lo publica. [I]

## 4. Ubicación de la VM

- Los profesionales sitúan Binance en AWS Tokyo (ap-northeast-1); fuentes informales (blogs) dan RTT de unos 5-12 ms desde la región y mediana de ~4 ms en WS de datos. Hay un blog que defiende us-east-1, sin pruebas; y un reporte en el foro de Binance con una VM de Tokio viendo cadencias >200 ms en depth@100ms (probablemente throttling o cliente). Todo [I]; ninguna fuente oficial de Binance sobre ubicación del motor.
- GCP asia-northeast1 (Tokio) no está en AWS; es el mismo país pero otra red, por lo que debería rendir peor que AWS ap-northeast-1 en RTT hacia Binance [I]. Medirlo con `curl`/ping de handshake WS es barato y concluyente.
- Madrid a Tokio: ~220-250 ms de RTT físico típico [I]; Madrid a Binance (si sirve desde Europa/CDN) tiene un RTT mucho menor, pero no medido aquí.
- Geobloqueo: no encontré la lista oficial de países con 451; solo informes de desarrolladores (EE. UU. confirmado, también por [T]). No pude confirmar que Japón esté permitido para las IP de datacenter. Hay reportes de 451 en IP de nubes/hosting por regiones restringidas [I]. Hay que probarlo con una VM efímera antes de comprometerse.
- Nota de calidad: la marca de tiempo del evento (E/T, microsegundos en SBE) la fija el exchange. La latencia de red afecta solo a la hora de recepción (útil para medir sesgo), a huecos y reconexiones, y al orden entre streams. No degrada la precisión de los eventos. Para un TFG de investigación, ganar 100 ms de RTT importa poco; importa la completitud y poder reconstruir el libro sin pérdidas.

## Recomendación concreta para el TFG

1. Qué capturar (spot BTCUSDT): SBE `@depth` (20 ms) + `@trade` + `@bestBidAsk`, y snapshot REST periódico (o snapshot `@depth20` de 50 ms) para validar/reanclar el libro. Registrar siempre hora de recepción local junto a la marca del exchange. Mantener el JSON `depth@100ms` + `bookTicker` en paralelo como respaldo (es lo que ya funciona sin clave).
2. Perpetuo: JSON `depth@100ms` + `bookTicker` + `aggTrade` de fstream (lo más fino disponible públicamente).
3. Clave: crear una clave Ed25519 en Binance con solo lectura (sin trading ni retiros), sin permisos extra; añadir whitelist de IP de la VM de captura (la IP fija evita usos indebidos si se filtra). Gestionar la rotación de conexión cada 24 h, ping/pong y reconexión con resincronización.
4. Desde dónde: Madrid funciona para JSON; para SBE hay que probar con la clave. Mantener la VM de Madrid como base y hacer una prueba corta en AWS ap-northeast-1 (y quizá GCP Tokio) solo para medir (a) si Binance devuelve 451, (b) diferencia de latencia recepción-evento. Mover la captura solo si la mejora es sustancial y estable.
5. Para L3 real en BTC: no existe en Binance. Si el TFG necesita órdenes individuales, capturar en paralelo Bitfinex `R0` (público, sin clave) y, si se consigue una clave, Coinbase `level3`/Kraken `level3` como venues de contraste. Para Binance, tratar la cola con inferencia L2+trades (sección 2) y declarar sus límites en la memoria.
6. Cosas que NO conviene perseguir: endpoints de market maker/VIP, y L3 histórico de Binance de terceros (no existe).

Pendientes sin verificar: estado oficial de Bitstamp `live_orders`; Japón/451; existencia de SBE para futuros; precios vigentes de Tardis; Databento cripto.
