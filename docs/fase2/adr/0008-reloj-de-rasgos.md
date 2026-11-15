# ADR-0008: Rasgos sobre un reloj de barras de 100 ms independiente de la rejilla

## Decisión

`FeaturePipeline` actualiza sus estadísticos por barra de 100 ms del tiempo de la ventana, sea cual sea el intervalo
de decisión. Los estadísticos son:

- retornos;
- volatilidad EWMA;
- OFI;
- TI;
- VPIN;
- retornos perp y spot;
- medianas de cola.

## Consecuencia

- Los rasgos son los mismos en todos los entornos y con cualquier rejilla de decisión.
- T6 se entrena con el mismo código con el que opera.
