// Steady Eddy — an early-burst sniper with an equity brake, for agent-fun/replay/v2.
//
// Idea: pump.fun launches either run in their first minute or die there. This bot
// watches every coin from its CreateEvent and buys only the launches that look
// honest in their first few slots: a small creator buy, no creator sell, a sane
// amount of real SOL on the curve, a few real wallets piling in (not a bundle),
// no whale sell, and a price that has not already run away. It takes profit fast,
// cuts losers fast, never holds long, and walks away the moment the creator sells.
//
// The equity brake is the second half of the idea. The bot marks its own equity
// (cash plus positions at curve value) every batch and remembers the peak. While
// equity sits more than 3.5% below its peak it opens nothing new; it only resumes
// once the drawdown is back under 2%. A bad stretch therefore cannot snowball.
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O.
// The only handshake with the harness is the hello message, and every reply is a
// list of orders for the current batch, decided slot by slot.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Curve fee taken on a sell: protocol 95 bps + creator 30 bps. */
const SELL_FEE_BPS = 125n;
/** One SOL in lamports. */
const SOL = 1_000_000_000n;

export interface Params {
  /** Youngest age (slots since create) a coin may be bought at. */
  minAge: number;
  /** Oldest age (slots since create) a first buy may still be decided at. */
  maxAge: number;
  /** Lamports to spend per coin (still capped at 1% of the coin's real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying a tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Trades seen on the coin before entry, at least. */
  minTrades: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). Set high on
   * purpose: memecoin winners are fat-tailed, so the trailing stop, not a fixed
   * take-profit, is what banks them. */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Equity brake: stop opening while drawdown from peak equity exceeds this (bps). */
  brakeOnBps: number;
  /** Equity brake: resume opening once drawdown is back under this (bps). */
  brakeOffBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 5,
  stakeLamports: 50_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_000_000_000,
  minBuyers: 2,
  maxBuyers: 5,
  minTrades: 3,
  maxSellRatioBps: 5_000,
  maxBigSellBps: 500,
  minRunupBps: 9_500,
  maxRunupBps: 14_000,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 10_000,
  slBps: 300,
  trailArmBps: 10_000,
  trailBps: 2_000,
  maxHold: 1000,
  exitOnDevSell: true,
  staleSlots: 400,
  brakeOnBps: 350,
  brakeOffBps: 200,
};

interface CoinNote {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves, for measuring the run-up. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  trades: number;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface OpenNote {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, CoinNote>();
  const open = new Map<Pubkey, OpenNote>();
  const selling = new Set<Pubkey>();
  /** Peak marked equity (lamports); null until the first batch is valued. */
  let peakEquity: bigint | null = null;
  /** True while the equity brake holds new entries. */
  let braked = false;

  function noteFor(mint: Pubkey): CoinNote | undefined {
    return coins.get(mint);
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      // Fold this batch's events into the per-coin notes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n,
            buyers: new Set(),
            trades: 0,
            bought: 0n,
            soldByOthers: 0n,
            bigSellBps: 0n,
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = noteFor(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
            const reserveBefore = BigInt(e.real_quote_reserves) + sol;
            if (reserveBefore > 0n) {
              const bps = (sol * BPS) / reserveBefore;
              if (bps > c.bigSellBps) c.bigSellBps = bps;
            }
          }
        } else {
          const c = noteFor(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Resolve this batch's fills into the open-position notes.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled' && !open.has(f.mint)) {
          open.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
          });
        } else if (f.side === 'buy' && f.status !== 'rejected') {
          const o = open.get(f.mint);
          if (o !== undefined) o.txPaid += BigInt(f.tx_fee_lamports);
        }
      }
      for (const mint of [...selling]) {
        if (!hasPendingSell(state, mint)) selling.delete(mint);
      }
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
          open.delete(mint);
        }
      }

      // Mark equity and work the brake. Equity is cash plus every held position at
      // its curve value, less one tx fee per position for the exit it will need.
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint) ?? (() => {
          const cv = state.curves.get(mint);
          return cv === undefined
            ? undefined
            : { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        })();
        if (mk !== undefined) equity += sellValue(BigInt(pos.token_amount), mk.vq, mk.vt) - tx;
      }
      if (peakEquity === null || equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0n) {
        const ddBps = ((peakEquity - equity) * BPS) / peakEquity;
        if (!braked && ddBps > BigInt(P.brakeOnBps)) braked = true;
        else if (braked && ddBps < BigInt(P.brakeOffBps)) braked = false;
      }

      // Exits first: take profit, stop loss, trailing stop, max hold, dev sell, stale.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = noteFor(mint);
        let o = open.get(mint);
        if (o === undefined) {
          o = { openedSlot: state.slot, txPaid: tx, best: 0n };
          open.set(mint, o);
        }
        const mk = marks.get(mint) ?? (() => {
          const cv = state.curves.get(mint);
          return cv === undefined
            ? undefined
            : { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        })();
        if (mk === undefined) continue;
        const tokens = BigInt(pos.token_amount);
        const value = sellValue(tokens, mk.vq, mk.vt) - tx;
        const basis = BigInt(pos.cost_lamports) + o.txPaid;
        if (value > o.best) o.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (
            o.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= o.best * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
        }
        if (state.slot - o.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries, unless the equity brake is holding them.
      if (!braked) {
        let free = state.freeCashLamports() - tx * BigInt(orders.length);
        let committed = state.committedPositionCount();
        const stake = BigInt(P.stakeLamports);
        const minBuy = BigInt(P.minBuyLamports);
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.complete) continue;
          const age = state.slot - c.createSlot;
          if (age < P.minAge) continue;
          if (age > P.maxAge) {
            c.done = true;
            continue;
          }
          if (committed >= state.hello.caps.max_open_positions) continue;
          if (hasPendingBuy(state, c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          // Rug filter.
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          const rq = curve.real_quote_reserves;
          if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
          if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
          if (c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
          if (c.trades < P.minTrades) continue;
          // Net buying pressure: others must have bought at least twice what they sold.
          if (c.soldByOthers * 2n > c.bought) continue;
          if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
          if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
          const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
          if (runup < BigInt(P.minRunupBps) || runup > BigInt(P.maxRunupBps)) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = stake < maxBuy ? stake : maxBuy;
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          committed += 1;
        }
      }
      return orders;
    },
  };
}
