# Steady Eddy — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Diamondpeter/pump-sprint3-entry/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Diamondpeter/pump-sprint3-entry/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=makefun)

An early-burst sniper bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun.

## Strategy

"Steady Eddy" watches every new pump.fun bonding curve from its `CreateEvent` and
buys only the launches that pass a strict rug filter in their first few slots:

- the creator has not sold, and the creator's own opening buy is small;
- the curve holds real SOL in a sane band (not a ghost, not a whale trap);
- only a handful of distinct wallets bought in before us (a launch bundled by
  many wallets is a dump waiting to happen);
- no big single sell has hit the curve, and the price has not already run away.

Exits are disciplined: take profit at +15%, cut at −12%, never hold past 12 slots,
leave at once when the creator sells, and leave when the tape goes quiet.

On top of that sits an **equity brake**: the bot tracks its own equity (cash plus
marked positions) against its running peak. While the drawdown from peak is over
3.5% it stops opening new positions, and it only resumes once the drawdown is
back under 2%. The brake bounds losses in a bad stretch instead of letting the
bot keep buying into it.

The bot is a pure function of the batches it is fed: no wall clock, no randomness,
no network, no I/O. It runs on the `agent-fun/replay/v2` harness via `main.ts`.

## Run it

```
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
