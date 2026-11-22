# ADR-0005: MarketTape como formato canónico del mercado reproducido

## Decisión

Un único formato npz, `MarketTape`, para tres usos:

- datos reales;
- la cinta de la sombra;
- datos sintéticos.

## Contenido

- **Libro:** diffs de nivel etiquetados por paso de 100 ms. El estado en t_k incluye todo lo etiquetado con ≤ k;
  `side = 0` indica que se limpia el libro.
- **Validez:** un indicador por paso.
- **Trades:** con su sello exacto (ms en real, ns en la sim).
- **Prints perp.**
- **L1 derivado.**

## Consecuencias

- R1 y R2 sobre real, y R3sh1 y R3sh2 sobre la sim, usan exactamente el mismo código de replay.
- La resolución del libro queda limitada a 100 ms, el límite de nuestra captura.
