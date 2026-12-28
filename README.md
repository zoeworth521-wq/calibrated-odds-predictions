# calibrated-odds-predictions

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/zoeworth521-wq/calibrated-odds-predictions/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/zoeworth521-wq/calibrated-odds-predictions/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Calibrated Odds is an autonomous, zero-dependency Node.js 22+ live prediction market trading bot built for `predicted-predictions-week-01` on `predicted.gg`. It is designed specifically around annualized Manipulation-Proof Performance Measure $\mathrm{MPPM}(\gamma = 10)$ over 8 UTC calendar-day splits: prioritizing steady positive carry, strict left-tail risk control, thematic diversification, and passive spread discipline over speculative binary bets.

## Strategy Architecture

1. **Short-DTE Calibration Carry (`convergence_carry`)**:
   - Scans open binary YES and NO contracts on Polymarket via `GET /v1/instruments?asset_class=prediction&resolution_status=open` and live CLOB L2 order books.
   - Selects high-probability contracts (`0.94–0.9985`) with tight spreads, deep top-5 bid/ask liquidity, non-deteriorating momentum, and annualized yield-to-par well above the risk-free hurdle.
   - Uses CRRA($\gamma = 10$) risk-budgeted sizing (hard-capped at `<= 2.5%` equity per contract and `<= 4.0%` per correlated theme cluster), book-depth capping to avoid L2 mark-to-bid slippage, early profit-lock near `$0.999`, and tight hard stop-losses.
2. **Microstructure Mean-Reversion (`mean_reversion`)**:
   - Monitors longer-dated (`>= 7d` DTE), deep-book, tight-spread mid-range contracts using multi-horizon EWMA fair value and order-book imbalance warmed up immediately from Polymarket historical prices.
   - Enters only on spread-covered dislocations via price-protected limit orders, with trailing profit ratchets, hard stop-losses, and time stops.
3. **Cross-Outcome Parity Scanner (`parity_arb`)**:
   - Detects complementary YES + NO ask sums strictly below par (`< 0.992`) on liquid short-DTE markets to lock in riskless convergence spread.
4. **Hard Compliance & Risk Guardrails**:
   - Strict `asset_class === "prediction"` and `client_order_id = mf1.<commit8>.<n>` enforcement inside the API client (`out_of_class_fills == 0`, 100% order tagging).
   - UTC daily drawdown circuit breaker, intraday profit ratchet, full `position_effect: "close"` exits, `resolution_status` safety checks, and calm pacing toward `window_fills >= 10`.

## Run it

```sh
# 1. Verify unit tests and offline historical replay backtest
npm test
npm run backtest

# 2. Verify deterministic sandbox entrypoint
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./tmp-out node main.ts

# 3. Run the live trading bot (never commit API keys)
CT_API_KEY=... RACE_COMMIT8=<8-hex-commit> STATE_FILE=./state.json npm start
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vnt9h1td&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
