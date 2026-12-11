# Pump.fun Paper Sprint — entry bot

![bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ukyo9k/pump-fun-paper-sprint-azazex/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ukyo9k/pump-fun-paper-sprint-azazex/reward.svg)

Entry for [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on make.fun — an autonomous bot that paper-trades pump.fun tokens on a replay of Solana chain data (harness `pumpfun-replay/v2`). 10 SOL paper capital, at most 5 open positions, no real funds move.

## Strategy

Almost every pump.fun coin bleeds out, a few run hard, and the fees (95 + 30 bps a side, plus a flat tx fee) eat any strategy that churns. So the bot only buys coins that have already shown somebody else wants them — price already up from the create price, real SOL in the curve, several distinct buyers, no creator dump — buys small, takes the first profit quickly, and gets out before the bleed compounds.

Two entry modes share the five position slots:

- **Mode A — early sniper.** A coin in its first 3 slots after creation, already up 20–200% from its create price, creator buy ≤ 2.5 SOL, at most 3 early buyers, nobody net-selling yet. Stake 0.02 SOL, one buy per coin, at most 3 such positions at once.
- **Mode B — survivor momentum.** A coin still alive 50–500 slots after creation, still up 10–200% from create, ≥ 3 trades, 2–3 distinct buyers, real SOL in the curve (0.3–30 SOL), creator buy ≤ 2.5 SOL, net flow ≥ +0.1 SOL over the last 50 slots. Stake 0.05 SOL, at most 2 such positions at once.

Exits (same shape, per-mode numbers): sell half at +10%, let the rest run to a second target (+30% mode A, +50% mode B), hard stop (−20% / −15%), trailing stop −5% from the peak once +10% is reached, breakeven guard after the first take-profit, stall exit (mode A: out after 50 slots if still below +5%), max hold 100 slots, immediate exit if the creator sells.

The bot is a pure function of the batches it is fed: no clock, no randomness, no I/O, no network, nothing read outside this repository.

## Layout

- `main.ts` — the whole strategy; run by the grader as `node /bot/main.ts` (Node 22, TypeScript stripped natively).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, copied verbatim from the competition kit (`sdk/ts/makefun-bot.ts`); it owns the harness wire protocol.
- `LICENSE` — MIT.

## Local grading (dev window)

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --stress 10
```

Dev-window results (see the build log for the full numbers): the strategy meets the guardrails (≥ 20 coins with ≥ 0.01 SOL round trips, max drawdown well under 50%) with a slightly negative dev PnL — no variant tested on the dev window beat holding cash, and this one lost the least among the variants that still trade enough coins to clear the guardrails on a 6-hour final window. Honest numbers, not a promise: the final window is fresh data.

## License

MIT — see [LICENSE](LICENSE).
