# ADR-0003: Comisiones en contabilidad y estrategias ciegas a la comisión

## Decisión

Las comisiones son configuración y se aplican solo al calcular métricas. Las tablas, asimétricas maker/taker, son:

| Tabla | Spot (maker/taker) | Perp (maker/taker) |
|---|---|---|
| retail | 10 / 10 | 2 / 5 |
| VIP9 | 1,1 / 2,3 | 0 / 1,7 |
| LP | −0,8 / 2,3 | −0,5 / 1,7 |
| cero | 0 / 0 | 0 / 0 |

Ninguna estrategia del ranking ve la comisión. Una corrida de R3 sirve para todas las tablas.

La variante consciente de la comisión, M2fa, es exploratoria y se corre una vez por tabla (05 §0.2, opción (a) para
el ranking y (b) para M2fa).

## Consecuencia

Las estrategias no son óptimas para cada nivel de comisión, y así se declara.
