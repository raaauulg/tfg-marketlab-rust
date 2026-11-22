# ADR-0001: Lock-step con un puente bloqueante dentro del kernel

## Contexto

R3 tiene que ser intercambiable con R1 y R2: la misma estrategia, el mismo protocolo y el mismo reloj de decisión.
Además, los crates v1.0 no se pueden modificar.

## Decisión

Un agente nuevo, `XoverBridge`, en el crate propio `xover-bridge`. En cada tick de su temporizador:

1. envía la observación por un socket Unix;
2. espera la respuesta;
3. emite las acciones como acciones normales del agente.

El kernel queda bloqueado durante la espera. No se reimplementa `Kernel::run`.

## Consecuencias

- El determinismo y el log hash se conservan:
  - la regresión v1.0 sale idéntica;
  - una corrida relay con A0 da el mismo log hash que la sombra.
- El coste de la comunicación entre procesos escala con el número de pasos. Para los pasos de 1 ms existe
  `sleep_ns`/`wake`.
