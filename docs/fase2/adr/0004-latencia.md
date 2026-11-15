# ADR-0004: Latencia de 2 ms fija

## Decisión

Las órdenes y los informes tienen la misma latencia en ambos entornos:

- **R2:** 2 ms fijos por sentido.
- **R3:** el grupo puente usa un perfil **constante** de 2 ms (ver ADR-0009).

## Motivo

- Es la mediana del perfil por defecto de la v1.0.
- Plausible para un participante colocado en la misma región que Binance.

## Anexo inferior a 100 ms

También se declara 1 ms constante.
