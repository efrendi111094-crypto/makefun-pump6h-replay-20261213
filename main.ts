// Washout Dip Rider: a capital-preservation paper bot for the pump.fun 6h replay.
//
// Idea: most fresh pump.fun coins bleed to zero, and chasing a vertical candle means
// buying the top that someone else sells into. So this bot never buys strength at the
// highs. It only buys a coin that (a) is already in a real uptrend over the last
// ~600 slots, (b) has washed out at least 10% below its recent peak, and (c) shows
// buy flow coming back in the last ~100 slots. One small position per coin, at most
// five open, hard stop, take-profit, trailing stop and a time stop on every trade.
// After two losses in a row it pauses and halves size; after a fixed session loss
// budget it stops opening trades entirely. Holding cash beats losing: the only
// forced activity is a late, small-size relaxation so the run still reaches the
// 20-coin round-trip guardrail if the strict signal stayed quiet.
//
// Deterministic: no clock, no environment, no Math.random. All decisions come from
// the hello/batch stream (slot numbers are the only clock).

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing and risk budget -------------------------------------------------
const BASE_STAKE_SOL = 0.12; // small: ~1% of the 10 SOL paper capital per trade
const MIN_STAKE_SOL = 0.035; // below this the 1%-of-reserve cap makes fees dominate
const SESSION_LOSS_BUDGET_SOL = 0.35; // stop opening trades past this realized loss
const MAX_ENTRIES = 40;
const LOSS_STREAK_PAUSE_SLOTS = 1200; // ~8 minutes of slots after 2 straight losses

// ---- entry signal -----------------------------------------------------------
const TREND_LOOKBACK_SLOTS = 600; // ~4 minutes: the regime window
const MIN_TREND_GAIN = 0.30; // price must be up at least 30% over the regime window
const MIN_DIP_FROM_PEAK = 0.12; // and at least 10% below the window peak (washout)
const MAX_DIP_FROM_PEAK = 0.25; // deeper than this is a collapse, not a dip
const FLOW_WINDOW_SLOTS = 100; // buy flow must be back in this window
const MIN_REAL_RESERVE_SOL = 6; // curve must hold real SOL (someone else is in)
const MAX_REAL_RESERVE_SOL = 50; // near graduation the curve is crowded and jumpy
const MIN_TRADES_SEEN = 25;
const MIN_RECENT_BUYERS = 8; // distinct buyers in the flow window: not one wallet
const REENTRY_COOLDOWN_SLOTS = 2400; // never rebuy a coin right after leaving it

// ---- exits ------------------------------------------------------------------
const TAKE_PROFIT = 0.25;
const HARD_STOP = -0.07;
const TRAIL_ARM_GAIN = 0.12; // trailing stop arms once up 15%
const TRAIL_DROP = 0.06; // then sell 8 points below the best gain seen
const SMALL_PROFIT = 0.08; // bank a small gain instead of letting it decay...
const SMALL_PROFIT_AFTER_SLOTS = 900; // ...once the trade is this old
const TIME_STOP_SLOTS = 2400; // ~12 minutes: a dip that has not bounced is dead
const DRAIN_RESERVE_SOL = 1.5; // real reserve drained under this: get out now
const SELL_FEE_HAIRCUT = 0.013; // protocol+creator fee estimate on the way out

interface Tick {
  slot: number;
  price: number; // SOL per token (virtual reserves ratio)
  realSol: number;
}

interface Flow {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  ticks: Tick[];
  flow: Flow[];
  trades: number;
  lastExitSlot: number;
  everBought: boolean;
}

interface OpenTrade {
  entrySlot: number;
  bestGain: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const openTrades = new Map<string, OpenTrade>();
const boughtMints = new Set<string>();
let firstSlot = -1;
let entriesOpened = 0;
let realizedPnlSol = 0;
let lossStreak = 0;
let pauseUntilSlot = -1;
let sizeScale = 1;
const buyCostByMint = new Map<string, number>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { ticks: [], flow: [], trades: 0, lastExitSlot: -1_000_000, everBought: false };
    coins.set(mint, c);
  }
  return c;
}

function priceAtOrBefore(c: Coin, slot: number): number | null {
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    if (c.ticks[i].slot <= slot) return c.ticks[i].price;
  }
  return null;
}

function peakSince(c: Coin, slot: number): number {
  let peak = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    if (c.ticks[i].slot < slot) break;
    if (c.ticks[i].price > peak) peak = c.ticks[i].price;
  }
  return peak;
}

function flowStats(c: Coin, slot: number): { buySol: number; sellSol: number; buyers: number; lastBuys: number } {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot < slot - FLOW_WINDOW_SLOTS) break;
    if (f.isBuy) {
      buySol += f.sol;
      buyers.add(f.user);
    } else {
      sellSol += f.sol;
    }
  }
  let lastBuys = 0;
  for (let i = c.flow.length - 1; i >= 0 && i >= c.flow.length - 3; i--) {
    if (c.flow[i].isBuy) lastBuys++;
  }
  return { buySol, sellSol, buyers: buyers.size, lastBuys };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into the session scoreboard (realized PnL, loss streak).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        buyCostByMint.set(fill.mint, (buyCostByMint.get(fill.mint) ?? 0) + Number(fill.quote_lamports) / SOL);
        boughtMints.add(fill.mint);
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, { entrySlot: slot, bestGain: 0, sellSent: false });
        }
      } else {
        const cost = buyCostByMint.get(fill.mint) ?? 0;
        const proceeds = Number(fill.quote_lamports) / SOL;
        if (cost > 0) {
          const pnl = proceeds - cost;
          realizedPnlSol += pnl;
          if (pnl < 0) {
            lossStreak++;
            if (lossStreak >= 2) {
              pauseUntilSlot = slot + LOSS_STREAK_PAUSE_SLOTS;
              sizeScale = Math.max(0.5, sizeScale * 0.5);
              lossStreak = 0;
            }
          } else {
            lossStreak = 0;
          }
          buyCostByMint.delete(fill.mint);
        }
        openTrades.delete(fill.mint);
        coin(fill.mint).lastExitSlot = slot;
      }
    }

    // Record this batch's trades for signal computation.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const vQuote = Number(e.virtual_quote_reserves);
      const vToken = Number(e.virtual_token_reserves);
      if (vQuote <= 0 || vToken <= 0) continue;
      c.ticks.push({ slot: e.slot, price: vQuote / vToken / SOL, realSol: Number(e.real_quote_reserves) / SOL });
      c.flow.push({ slot: e.slot, sol: Number(e.quote_amount) / SOL, isBuy: e.is_buy, user: e.user });
      c.trades++;
      touched.add(e.mint);
      // Keep memory bounded: the signal only looks back a few thousand slots.
      while (c.ticks.length > 0 && c.ticks[0].slot < slot - 4000) c.ticks.shift();
      while (c.flow.length > 0 && c.flow[0].slot < slot - 1000) c.flow.shift();
    }

    // ---- exits first: protecting capital outranks finding entries ----------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const trade = openTrades.get(mint);
      if (trade === undefined || trade.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const vQuote = Number(curve.virtual_quote_reserves);
      const vToken = Number(curve.virtual_token_reserves);
      if (vQuote <= 0 || vToken <= 0) continue;
      const price = vQuote / vToken / SOL;
      const tokens = Number(holding.token_amount);
      const cost = Number(holding.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const estProceeds = tokens * price * (1 - SELL_FEE_HAIRCUT);
      const gain = estProceeds / cost - 1;
      if (gain > trade.bestGain) trade.bestGain = gain;
      const heldSlots = slot - trade.entrySlot;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const shouldSell =
        gain >= TAKE_PROFIT ||
        gain <= HARD_STOP ||
        (trade.bestGain >= TRAIL_ARM_GAIN && gain <= trade.bestGain - TRAIL_DROP) ||
        (gain >= SMALL_PROFIT && heldSlots >= SMALL_PROFIT_AFTER_SLOTS) ||
        heldSlots >= TIME_STOP_SLOTS ||
        realSol < DRAIN_RESERVE_SOL;
      if (shouldSell) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
        trade.sellSent = true;
      }
    }

    // ---- entries -------------------------------------------------------------
    const elapsed = slot - firstSlot;
    // Late-window relaxation, only to reach the 20-coin guardrail: smaller size,
    // shallower dip, weaker trend. Never relaxes the stop or the loss budget.
    // Pace against the guardrail: the final window is ~54k slots, so a strict
    // signal that has only found a handful of coins by mid-window must loosen
    // early enough to still finish 20 round trips, not in the last minutes.
    const behindPace =
      (elapsed > 24000 && boughtMints.size < 10) ||
      (elapsed > 36000 && boughtMints.size < 16) ||
      (elapsed > 45000 && boughtMints.size < 20);
    const relaxed = behindPace;
    const desperate = boughtMints.size < 20 && elapsed > 48000;
    const minTrend = desperate ? 0 : relaxed ? 0.2 : MIN_TREND_GAIN;
    const minDip = desperate ? 0.03 : relaxed ? 0.1 : MIN_DIP_FROM_PEAK;
    const stakeSol = (desperate ? 0.03 : relaxed ? 0.04 : BASE_STAKE_SOL) * sizeScale;

    const mayOpen =
      entriesOpened < MAX_ENTRIES &&
      realizedPnlSol > -SESSION_LOSS_BUDGET_SOL &&
      slot >= pauseUntilSlot &&
      state.committedPositionCount() < state.hello.caps.max_open_positions;
    if (!mayOpen) return orders;

    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    for (const mint of touched) {
      if (orders.length >= maxOrders || slotsLeft <= 0) break;
      if (state.positions.has(mint) || openTrades.has(mint)) continue;
      const c = coin(mint);
      if (c.everBought && slot - c.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      if (c.trades < (desperate ? 10 : MIN_TRADES_SEEN)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_RESERVE_SOL || realSol > MAX_REAL_RESERVE_SOL) continue;
      const now = c.ticks[c.ticks.length - 1];
      if (now === undefined) continue;
      const pastPrice = priceAtOrBefore(c, slot - TREND_LOOKBACK_SLOTS);
      if (pastPrice === null || pastPrice <= 0) continue;
      const trendGain = now.price / pastPrice - 1;
      if (trendGain < minTrend) continue; // regime gate: no dip-buying a downtrend
      const peak = peakSince(c, slot - TREND_LOOKBACK_SLOTS);
      if (peak <= 0) continue;
      const dip = 1 - now.price / peak;
      if (dip < minDip || dip > MAX_DIP_FROM_PEAK) continue; // washout, not collapse, not the high
      const flow = flowStats(c, slot);
      if (flow.buyers < (relaxed ? 6 : MIN_RECENT_BUYERS)) continue;
      if (flow.buySol <= flow.sellSol * (relaxed ? 1.2 : 1.5)) continue; // flow turning back up
      if (flow.lastBuys < 2) continue;

      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amountSol = Math.min(stakeSol, capSol);
      if (amountSol < Math.min(MIN_STAKE_SOL, stakeSol)) continue;
      if (freeCash < amountSol + txSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amountSol * SOL)),
        max_slippage_bps: 800,
      });
      c.everBought = true;
      entriesOpened++;
      slotsLeft--;
      freeCash -= amountSol + txSol;
    }
    return orders;
  },
});
