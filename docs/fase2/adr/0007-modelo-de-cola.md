# ADR-0007: Convención del modelo de cola de R2

## Decisión

Al entrar, la orden se coloca al final de la cola visible. Los trades del nivel consumen primero lo que tiene
delante. Las bajadas de cantidad que no explican los trades se reparten con f(x) = xⁿ, con n = 2, donde x es la
fracción delante de la orden.

## Motivo

Es la convención de `ProbQueueModel` de hftbacktest.

## Nota

Llamar «conservador» o «moderado» a n = 2 o n = 3 es una interpretación propia; hftbacktest no usa esas etiquetas.
