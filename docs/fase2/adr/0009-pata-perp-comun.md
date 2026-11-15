# ADR-0009: Emulador perp común y percepción del perp con latencia fija

## Contexto

Las estrategias de dos patas (P0, P1a, P1b, P2; hft-research/06) operan el perp. En R3, el perp no tiene libro: es
la réplica de los aggTrades reales que alimenta V. El kernel entrega cada print a cada suscriptor con un retraso
aleatorio, que se saca del perfil de latencia de su grupo.

## Decisión

1. **Un único `PerpVenue`, dentro del host y no del entorno.** Las órdenes `PM` nunca llegan al entorno. Reglas:
   - solo órdenes de mercado;
   - 10 ms de latencia de orden;
   - se llenan al precio del primer print agresor del mismo lado con sello ≥ llegada;
   - sin impacto ni cola;
   - comisión perp de la tabla.
2. **La misma cinta y la misma visibilidad en todos los entornos.**
   - Los prints son visibles en sello + 100 ms.
   - En R3, el grupo del puente usa un perfil de latencia **constante** (2 ms), definido en la configuración de la
     ventana y sacado de los flujos RNG propios del grupo. Así ningún otro agente cambia de trayectoria.
   - La entrega llega antes del instante en que el print se hace visible, de modo que la percepción queda
     determinista. El contador `perp_late` del puente lo verifica.
   - La misma decisión hace que la latencia de órdenes en R3 sea igual a la de R2.
3. **Control P0** (solo perp, regla de reloj): su PnL debe salir idéntico bit a bit en R1, R2, R3, R3sh1 y R3sh2. Si
   no, hay una fuga de entorno.

## Consecuencias

- Toda diferencia entre entornos en P1a, P1b y P2 viene de la pata spot y de las órdenes perp que esa pata provoca.
- El funding se ignora: no está en el archivo, y se trata igual en todos los entornos.
