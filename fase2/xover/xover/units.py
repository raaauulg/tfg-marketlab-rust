"""Units of the lab (BTCUSDT spot, Binance filters as in the simulator): integers everywhere in the engines.

price: ticks of 0.01 USDT; quantity: lots of 1e-5 BTC; time: ns relative to the window start (t = 0)."""
TICK_USDT = 0.01
LOT_BTC = 1e-5
NS = 1_000_000_000
MS = 1_000_000
STEP_NS = 100 * MS          # tape resolution and default decision interval
LOTS_PER_BTC = 100_000


def btc(x: float) -> int:
    """BTC -> lots."""
    return int(round(x * LOTS_PER_BTC))


def notional_usdt(price_ticks: int, lots: int) -> float:
    """Notional in USDT of `lots` at `price_ticks`."""
    return price_ticks * TICK_USDT * lots * LOT_BTC


def bp(x: float, ref: float) -> float:
    """`x` expressed in basis points of the reference `ref`."""
    return 1e4 * x / ref
