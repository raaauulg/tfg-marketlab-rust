# Análisis adicionales posteriores a los prerregistros

Tres análisis exploratorios hechos el 3 y el 4 de diciembre de 2026, después de cerrar los dos estudios de la
segunda parte. Ninguno cambia un veredicto prerregistrado. Cada uno tiene su protocolo, congelado antes de ejecutar
(`PROTOCOLO.md`, con su huella y su hora en `CONGELADO.txt`), sus programas y sus tablas de resultados.

| Directorio | Qué hace | Apartado de la memoria |
|---|---|---|
| `e1-fiabilidad/` | Fiabilidad por mitades de días, concordancia dentro de cada familia e intervalos por estrategias de los rankings del estudio 1 | 9.7 |
| `impacto/` | Respuesta del modelo de referencia 1.0 al tamaño de una orden propia: 2 016 simulaciones emparejadas con su gemela sin orden, y coste de las mismas órdenes en R1 y R2 | 9.9 |
| `ml-bases/` | Líneas base triviales (filtro aleatorio, umbral sobre un rasgo, regresión logística, oráculo) frente a los modelos del estudio 2 | 10.6.2 |

## Qué puede reproducirse

- `e1-fiabilidad`: todo, a partir de `datos/por_ventana.csv`, con los programas `a1` a `a4`. Los programas
  `extraer.py` y `a0_control.py` necesitan las salidas por ventana de la campaña del estudio 1, que no se
  distribuyen.
- `impacto` y `ml-bases`: se publican las tablas agregadas, de las que salen las cifras y las figuras de la memoria.
  Repetir las simulaciones o la evaluación requiere los datos capturados (cintas reales, configuración de cada
  ventana, conjunto de eventos de desarrollo), que no se redistribuyen, y las salidas en bruto, que no se
  conservan aquí por su tamaño.

Los programas se publican tal como se ejecutaron: contienen rutas absolutas de la máquina de trabajo y dependen del
código de [`fase2/xover`](../../../fase2/xover/README.md) y [`fase2/mlfilter`](../../../fase2/mlfilter/README.md).
Los protocolos no se han modificado tras congelarse, salvo las secciones de desviaciones, como indica cada
`CONGELADO.txt`.
