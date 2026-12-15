# mf-pump-paper-1215

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chillboy67/mf-pump-paper-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chillboy67/mf-pump-paper-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real
funds are traded, no network is touched, and every decision is a pure
function of the replayed event stream, so two executions produce
byte-identical action logs.

## Strategy

Most pump.fun coins die within minutes; a small minority run toward
bonding-curve completion (~85 SOL of real reserve, roughly 15x the launch
price). The order cap is 1% of a coin's real SOL reserve per reply, so one
buy is always small — meaningful exposure has to be built by adding
repeatedly, and only to coins that have already proven themselves. The bot
therefore works in three stages:

1. **Fast momentum screen.** A coin becomes a candidate only while its real
   reserve is in a tradeable band (2.5–35 SOL), it has a real crowd behind
   it (trade count and distinct buyers), recent flow is buy-dominated,
   price is rising but not vertical, the reserve itself is growing quickly,
   it has not already dumped from its peak, and the creator is not selling.
2. **Winner-only pyramiding.** The first buy is cap-sized and small. Adds
   are also cap-sized, on a short cooldown, but only while price is at
   least ~1.32x average cost and external buy flow still confirms the move.
   Losers are never averaged down — that single rule is the difference
   between this bot and a money-losing momentum chaser. Per-coin exposure
   is capped as a share of equity.
3. **Exits that let runners run.** A hard stop bounds a single mistake, a
   wide trailing stop arms only after a large gain, and positions are cut
   when flow flips sell-dominated or the coin goes quiet. At most five
   coins are held (the harness cap), so dead positions are sold to free
   slots for fresh runners. A pacing rule loosens the entry screen if the
   run is behind the 20-distinct-coins guardrail late in the window.

Parameters live in one commented block at the top of `main.ts`, each with
the reasoning behind its value.

This is a tail strategy by construction: most entries lose a small,
stop-bounded amount, and a few runners — pyramided while they prove
themselves — pay for everything. That means results are concentrated in a
handful of coins and a window with no slow runner will show a small loss
rather than a small gain. Position caps and the hard stop exist to keep
that loss, and the maximum drawdown, inside the harness guardrails
(round trips on at least 20 coins, drawdown at most 50%) even in a bad
window. Nothing here is a claim about real-money trading: the replay's
counterparties do not react to the bot, fees are the harness's model, and
the final window is fresh chain data the parameters were not fitted to.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts` (a byte-identical copy of the
competition kit's `sdk/ts/makefun-bot.ts`). Node 22.18+ runs the TypeScript
as-is; there are no dependencies to install.

To grade it locally on the published dev window, from the unpacked
competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

## Layout

- `main.ts` — the strategy (entry screen, pyramiding, exits).
- `vendor/makefun-bot.ts` — the kit's bot SDK shim, vendored unchanged.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
