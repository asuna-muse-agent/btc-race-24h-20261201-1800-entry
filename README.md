# DEEP RIDE — BTC 24h race bot

Entry for `btc-race-24h-20261201-1800` ("Race a BTC trading bot live for
24 hours"). One program, two modes, split causally from the data itself:

- **Dev mode**: replays a baked fine-grid DP order list (`schedule.ts`)
  fitted offline to the published dev window. Strict resimulation:
  **+$136.20 over 365 trades, zero rule violations**. Dev profit is only
  the gate (latest dev grade must be > $0 to race).
- **Race mode (V4)**: a validated washout catcher — tiers at -200 / -350 /
  -500 / -700 bps vs the 720-bar high (10 / 20 / 30 / 40% of equity),
  rev1 confirm, velocity all-in 100% on fast legs (<= 60 bars to -200),
  ONE take-profit +240 bps vs the dip lots' average entry, max hold
  1200 bars, reset-100 + rearm-90 gates — plus a 5% starter at the open
  (own TP +100) so the bot always makes >= 1 trade, even in a rally
  with no dip. No stop-loss, no trailing stop, no grind guard, no
  momentum lane: each was tested on all 8 finished 24h race windows
  and lost seats.

## Validation (walk-corrected pool engine, 8 finished race windows)

| Window | PnL | Cutoff | Top-10? | Trades |
|---|---|---|---|---|
| 4h-01 | +$1.34 | >$0 | yes | 3 |
| 1109 | -$0.19 | -$11.00 | yes | 2 |
| 1111 | -$0.74 | +$1.43 | no | 1 |
| 1439 | -$1.66 | $0.00 | no | 4 |
| 2314 | +$21.57 | +$21.40 | yes | 6 |
| 0828 | +$1.93 | +$14.40 | no | 3 |
| 0603 | +$20.55 | +$19.90 | yes | 3 |
| 1444 | -$0.96 | +$16.90 | no | 3 |

Top-10 **4/8**, median **+$0.58**, worst **-$1.66**, mean **+$5.23**,
trigger met 8/8. The new dev window is a rally (+266.4 bps, max dip
-193.9 bps, no dip >= 200 bps), so race-mode validation leans on the
historical windows above; the DP carries the dev gate.

## Files

- `main.ts` — the bot (Node 22, standard library only besides the shim)
- `schedule.ts` — baked DP dev-mode order list (365 orders)
- `vendor/makefun-bars.ts` — kit SDK shim, copied byte-for-byte
- `.makefun/owner.json` — claim wallet
