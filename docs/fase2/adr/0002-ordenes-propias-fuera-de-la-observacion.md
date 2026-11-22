# ADR-0002: Las órdenes propias quedan fuera del libro y de los trades observados

## Decisión

En todos los entornos, la estrategia ve:

- el libro **sin** sus propias órdenes en reposo;
- la cinta pública **sin** sus propios trades.

Lo propio llega solo por los informes de sus órdenes.

## Motivo

Con esta regla, las observaciones son idénticas entre R3 y R3-sombra mientras la sim no diverja. También evita que
la estrategia se lea a sí misma en el libro, algo que en R1/R2 no puede ocurrir porque allí sus órdenes son
virtuales.
