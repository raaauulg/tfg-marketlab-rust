# ADR-0006: R3-sombra en modo observe con cinta completa

## Decisión

Por cada ventana se hace una corrida de sombra:

- mismo puente, en modo `observe`;
- mismos temporizadores y suscripciones;
- sin órdenes;
- se graba la cinta completa.

Sobre esa cinta se reproducen las reglas de R1 y de R2 para cada estrategia.

## Motivo

La sombra da el contrafactual «el mismo mercado simulado sin la estrategia». Su log hash es igual al de una corrida
relay con A0.

## Límite

La identidad R3 − R3sh2 mezcla dos cosas: el impacto endógeno y el cambio de regla de llenado. Para separarlas en
parte se hace una corrida R3-tiny (PREREG §7).
