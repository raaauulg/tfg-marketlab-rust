# Adelanto Bitstamp ↔ Binance (agregado, 28–29 oct 2026)

Medido por el autor sobre el bruto de Bitstamp (no compartido) y trades de Binance spot (pack-ext) y perp
(aggTrades, solo 29 oct). Estimador Hayashi–Yoshida sobre cambios de log-precio de trades, normalizado por varianzas
realizadas a 1 s. Lag positivo = la SEGUNDA serie va delante. Solo se publica la curva agregada (hy_out.json).

| Par | Pico | Lectura |
|---|---|---|
| Bitstamp vs Binance spot (hora de recepción en vm3) | +200 ms (0,73) | Binance spot va ~200 ms por delante |
| Bitstamp vs Binance spot (hora del exchange) | +200 ms (0,77) | igual con relojes de los exchanges |
| Perp vs Bitstamp (exchange) | −300 ms (0,70) | el perp va ~300 ms por delante de Bitstamp |
| Perp vs Binance spot (exchange) | −10 ms (0,18) | el perp va ~10 ms por delante del spot (correlación baja por ruido tick a tick) |

Límites: un solo día; picos anchos (100–300 ms); sin intervalos; relojes de exchanges no sincronizados entre sí;
mediana recepción − exchange en vm3: Bitstamp 79 ms, Binance spot 119 ms. Bitstamp es seguidor, no líder:
no sirve como señal adelantada para operar Binance.
