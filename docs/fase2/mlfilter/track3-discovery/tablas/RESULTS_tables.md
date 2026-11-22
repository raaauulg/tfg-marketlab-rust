# Tablas oficiales: track3-discovery

PREREG sha256 `dd58d081fa4fc1433a7b7d00e499553a5123319065ea3106ee160d96c378969d`; 83 ventanas; IC 95 % bootstrap por días (B = 10000, semilla 20261111). Referencias: T3/T4/T5 sin filtrar (estudio 1) y línea base track0.

## PnL neta media por ventana (bp), comisión retail

| entry                  |        R1 |        R2 |    R3sh1 |    R3sh2 |       R3 |
|:-----------------------|----------:|----------:|---------:|---------:|---------:|
| track0-metalabel:t0_T3 |       0   |       0   |      0   |      0   |      0   |
| track0-metalabel:t0_T4 |       0   |       0   |      0   |      0   |      0   |
| track0-metalabel:t0_T5 |       0   |       0   |      0   |      0   |      0   |
| track3-discovery:t3_T3 |    -104.2 |    -104.9 |   -139.3 |   -140.2 |   -138.1 |
| track3-discovery:t3_T4 |     -60.2 |     -56.9 |    -68.2 |    -46   |    -45.5 |
| track3-discovery:t3_T5 |   -2923.4 |   -2939.3 |  -3906.5 |  -3962.6 |  -3988.1 |
| unfiltered:T3          |   -5671.5 |   -5698.8 |  -6465.5 |  -6495   |  -6352   |
| unfiltered:T4          |  -17853.2 |  -17928.4 | -14767.6 | -14818.9 | -14928.7 |
| unfiltered:T5          | -104321   | -104637   | -45411   | -45804.1 | -41080.7 |

## PnL neta media por ventana (bp), comisión vip9

| entry                  |       R1 |       R2 |   R3sh1 |   R3sh2 |      R3 |
|:-----------------------|---------:|---------:|--------:|--------:|--------:|
| track0-metalabel:t0_T3 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T4 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T5 |      0   |      0   |     0   |     0   |     0   |
| track3-discovery:t3_T3 |    -19.4 |    -20.1 |   -25.8 |   -26.8 |   -24.9 |
| track3-discovery:t3_T4 |    -12.4 |    -14.5 |    -8   |   -12.6 |   -10.6 |
| track3-discovery:t3_T5 |   -554.5 |   -570.4 |  -620.4 |  -677   |  -681.2 |
| unfiltered:T3          |  -1175.4 |  -1202.8 | -1308.5 | -1338   | -1302.8 |
| unfiltered:T4          |  -4007.3 |  -4082.4 | -3033.4 | -3084.7 | -3103.8 |
| unfiltered:T5          | -22944.5 | -23260.4 | -9438.3 | -9836.4 | -8670.4 |

## PnL neta media por ventana (bp), comisión lp_rebate

| entry                  |       R1 |       R2 |   R3sh1 |   R3sh2 |      R3 |
|:-----------------------|---------:|---------:|--------:|--------:|--------:|
| track0-metalabel:t0_T3 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T4 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T5 |      0   |      0   |     0   |     0   |     0   |
| track3-discovery:t3_T3 |    -19.4 |    -20.1 |   -25.8 |   -26.8 |   -24.9 |
| track3-discovery:t3_T4 |     -2.9 |     -6.8 |     4.5 |    -6.8 |    -4.4 |
| track3-discovery:t3_T5 |   -554.5 |   -570.4 |  -620.4 |  -677   |  -681.2 |
| unfiltered:T3          |  -1175.4 |  -1202.8 | -1308.5 | -1338   | -1302.8 |
| unfiltered:T4          |  -4007.3 |  -4082.4 | -3033.4 | -3084.7 | -3103.8 |
| unfiltered:T5          | -22944.5 | -23260.4 | -9438.3 | -9836.4 | -8670.4 |

## PnL neta media por ventana (bp), comisión zero

| entry                  |     R1 |     R2 |   R3sh1 |   R3sh2 |     R3 |
|:-----------------------|-------:|-------:|--------:|--------:|-------:|
| track0-metalabel:t0_T3 |    0   |    0   |     0   |     0   |    0   |
| track0-metalabel:t0_T4 |    0   |    0   |     0   |     0   |    0   |
| track0-metalabel:t0_T5 |    0   |    0   |     0   |     0   |    0   |
| track3-discovery:t3_T3 |    5.9 |    5.2 |     8   |     7.1 |    8.9 |
| track3-discovery:t3_T4 |   -6   |   -8.2 |    -0.2 |    -7.5 |   -5.2 |
| track3-discovery:t3_T5 |  153.1 |  137.2 |   361.2 |   304.5 |  306.5 |
| unfiltered:T3          |  167.5 |  140.2 |   231.9 |   202.4 |  205.4 |
| unfiltered:T4          |  128.5 |   53.4 |   471.7 |   420.3 |  428.3 |
| unfiltered:T5          | 1362.8 | 1046.9 |  1306.8 |   907.2 | 1010.7 |

## ρ entre entornos

| fee       | pair     |   n_entries |   spearman |   spearman_ci95_lo |   spearman_ci95_hi |   kendall_b |   kendall_ci95_lo |   kendall_ci95_hi |
|:----------|:---------|------------:|-----------:|-------------------:|-------------------:|------------:|------------------:|------------------:|
| retail    | R1~R3    |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R2~R3    |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R3sh2~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R3sh1~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R1~R3    |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R2~R3    |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R3sh2~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R3sh1~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| lp_rebate | R1~R3    |           9 |      1     |              0.897 |              1     |       1     |             0.818 |             1     |
| lp_rebate | R2~R3    |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| lp_rebate | R3sh2~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| lp_rebate | R3sh1~R3 |           9 |      0.897 |              0.897 |              0.897 |       0.818 |             0.818 |             0.818 |
| zero      | R1~R3    |           9 |      0.931 |              0.931 |              0.948 |       0.818 |             0.818 |             0.879 |
| zero      | R2~R3    |           9 |      0.931 |              0.931 |              0.948 |       0.818 |             0.818 |             0.879 |
| zero      | R3sh2~R3 |           9 |      1     |              1     |              1     |       1     |             1     |             1     |
| zero      | R3sh1~R3 |           9 |      1     |              0.897 |              1     |       1     |             0.818 |             1     |
