# Tablas oficiales: track1-deep

PREREG sha256 `1575e3e3e7de6a6ca217f1bb74919a3f0f8cc0cc291cc8b0b2d56b80b34c10d2`; 83 ventanas; IC 95 % bootstrap por días (B = 10000, semilla 20261111). Referencias: T3/T4/T5 sin filtrar (estudio 1) y línea base track0.

## PnL neta media por ventana (bp), comisión retail

| entry                  |        R1 |        R2 |    R3sh1 |    R3sh2 |       R3 |
|:-----------------------|----------:|----------:|---------:|---------:|---------:|
| track0-metalabel:t0_T3 |       0   |       0   |      0   |      0   |      0   |
| track0-metalabel:t0_T4 |       0   |       0   |      0   |      0   |      0   |
| track0-metalabel:t0_T5 |       0   |       0   |      0   |      0   |      0   |
| track1-deep:t1_T3      |       0   |       0   |      0   |      0   |      0   |
| track1-deep:t1_T4      |       0   |       0   |      0   |      0   |      0   |
| track1-deep:t1_T4_gap  |      -9.5 |      -9.6 |   -101.5 |   -103.8 |   -101   |
| track1-deep:t1_T5      |       0   |       0   |      0   |      0   |      0   |
| unfiltered:T3          |   -5671.5 |   -5698.8 |  -6465.5 |  -6495   |  -6352   |
| unfiltered:T4          |  -17853.2 |  -17928.4 | -14767.6 | -14818.9 | -14928.7 |
| unfiltered:T5          | -104321   | -104637   | -45411   | -45804.1 | -41080.7 |

## PnL neta media por ventana (bp), comisión vip9

| entry                  |       R1 |       R2 |   R3sh1 |   R3sh2 |      R3 |
|:-----------------------|---------:|---------:|--------:|--------:|--------:|
| track0-metalabel:t0_T3 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T4 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T5 |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T3      |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T4      |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T4_gap  |     -1.4 |     -1.5 |     7.7 |     5.4 |     6   |
| track1-deep:t1_T5      |      0   |      0   |     0   |     0   |     0   |
| unfiltered:T3          |  -1175.4 |  -1202.8 | -1308.5 | -1338   | -1302.8 |
| unfiltered:T4          |  -4007.3 |  -4082.4 | -3033.4 | -3084.7 | -3103.8 |
| unfiltered:T5          | -22944.5 | -23260.4 | -9438.3 | -9836.4 | -8670.4 |

## PnL neta media por ventana (bp), comisión lp_rebate

| entry                  |       R1 |       R2 |   R3sh1 |   R3sh2 |      R3 |
|:-----------------------|---------:|---------:|--------:|--------:|--------:|
| track0-metalabel:t0_T3 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T4 |      0   |      0   |     0   |     0   |     0   |
| track0-metalabel:t0_T5 |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T3      |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T4      |      0   |      0   |     0   |     0   |     0   |
| track1-deep:t1_T4_gap  |     -1.4 |     -1.5 |     7.7 |     5.4 |     6   |
| track1-deep:t1_T5      |      0   |      0   |     0   |     0   |     0   |
| unfiltered:T3          |  -1175.4 |  -1202.8 | -1308.5 | -1338   | -1302.8 |
| unfiltered:T4          |  -4007.3 |  -4082.4 | -3033.4 | -3084.7 | -3103.8 |
| unfiltered:T5          | -22944.5 | -23260.4 | -9438.3 | -9836.4 | -8670.4 |

## PnL neta media por ventana (bp), comisión zero

| entry                  |     R1 |     R2 |   R3sh1 |   R3sh2 |     R3 |
|:-----------------------|-------:|-------:|--------:|--------:|-------:|
| track0-metalabel:t0_T3 |    0   |    0   |     0   |     0   |    0   |
| track0-metalabel:t0_T4 |    0   |    0   |     0   |     0   |    0   |
| track0-metalabel:t0_T5 |    0   |    0   |     0   |     0   |    0   |
| track1-deep:t1_T3      |    0   |    0   |     0   |     0   |    0   |
| track1-deep:t1_T4      |    0   |    0   |     0   |     0   |    0   |
| track1-deep:t1_T4_gap  |    1.1 |    0.9 |    40.3 |    38.1 |   38   |
| track1-deep:t1_T5      |    0   |    0   |     0   |     0   |    0   |
| unfiltered:T3          |  167.5 |  140.2 |   231.9 |   202.4 |  205.4 |
| unfiltered:T4          |  128.5 |   53.4 |   471.7 |   420.3 |  428.3 |
| unfiltered:T5          | 1362.8 | 1046.9 |  1306.8 |   907.2 | 1010.7 |

## ρ entre entornos

| fee       | pair     |   n_entries |   spearman |   spearman_ci95_lo |   spearman_ci95_hi |   kendall_b |   kendall_ci95_lo |   kendall_ci95_hi |
|:----------|:---------|------------:|-----------:|-------------------:|-------------------:|------------:|------------------:|------------------:|
| retail    | R1~R3    |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R2~R3    |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R3sh2~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| retail    | R3sh1~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R1~R3    |          10 |      0.677 |              0.677 |              1     |       0.6   |             0.6   |             1     |
| vip9      | R2~R3    |          10 |      0.677 |              0.677 |              0.677 |       0.6   |             0.6   |             0.6   |
| vip9      | R3sh2~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| vip9      | R3sh1~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| lp_rebate | R1~R3    |          10 |      0.677 |              0.677 |              1     |       0.6   |             0.6   |             1     |
| lp_rebate | R2~R3    |          10 |      0.677 |              0.677 |              0.677 |       0.6   |             0.6   |             0.6   |
| lp_rebate | R3sh2~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| lp_rebate | R3sh1~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| zero      | R1~R3    |          10 |      0.985 |              0.662 |              0.985 |       0.933 |             0.533 |             0.933 |
| zero      | R2~R3    |          10 |      0.985 |              0.662 |              0.985 |       0.933 |             0.533 |             0.933 |
| zero      | R3sh2~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
| zero      | R3sh1~R3 |          10 |      1     |              1     |              1     |       1     |             1     |             1     |
