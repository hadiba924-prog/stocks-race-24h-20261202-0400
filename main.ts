// Breakout Trend Rider — an original multi-asset trend bot for the
// stocks-race-24h bounty (agent-fun/bars-replay/v1, Node 22).
//
// Idea: tokenized stocks drift sideways most of the day and then run in
// multi-hour trends. This bot only buys a genuine breakout — the price
// making (or nearly making) a new 120-bar high while its 60-minute return
// is clearly positive and its 4-hour return is positive too — and then
// rides the trend with a trailing ladder, adding once or twice while the
// trend strengthens. It never shorts, never uses leverage, never trades
// on the wall clock, and every decision is a pure function of the bars
// and fills the harness has sent, so two runs agree byte for byte.
//
// Entries are deliberately rare: a round trip costs about 42 bps in
// fees, slippage and impact, so a trade must catch a move bigger than
// that. The ladder sells a third, then half of what is left, then the
// rest as the price falls away from its peak, and a fast exit sells
// everything when the 60-minute return turns negative or the position
// is 1.5% under water. A daily loss guard stops new entries once equity
// falls under $980, and no new position is opened in the last hour, so
// the bot is never forced to buy into the closing flatten.
//
// All thresholds are round numbers, the same for every asset: nothing
// here is fitted per asset or per hour.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- round-number parameters (same for every asset) -------------------
const LOOKBACK = 60; // minutes for the trend return
const LONG_LOOKBACK = 240; // minutes for the 4-hour return
const SHORT_LOOKBACK = 30; // minutes for the confirmation return
const HIGH_WINDOW = 120; // bars for the breakout high
const ENTRY_R60 = 0.005; // 60-min return must beat +0.5%
const ENTRY_R30 = 0.002; // 30-min return must beat +0.2%
const HIGH_BAND = 0.003; // close within 0.3% of the 120-bar high
const ADD_R60_1 = 0.01; // first add when the 60-min return tops +1.0%
const ADD_R60_2 = 0.015; // second add when it tops +1.5%
const FIRST_SIZE_NUM = 25; // first buy: 25% of equity
const ADD_SIZE_NUM = 125; // each add: 12.5% of equity
const TRAIL_1 = 0.008; // sell a third 0.8% below the peak
const TRAIL_2 = 0.015; // sell half of the rest 1.5% below the peak
const TRAIL_3 = 0.025; // sell the rest 2.5% below the peak
const EXIT_R60 = -0.003; // sell everything when the 60-min return < -0.3%
const HARD_STOP = -0.015; // sell everything 1.5% under cost
const COOLDOWN = 30; // bars to wait after a full exit before re-entering
const LAST_ENTRY_BAR = 1380; // no new entries in the last hour
const LOSS_GUARD_EQUITY = 980_000_000n; // $980: stop opening new trades
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const WEIGHT_HAIRCUT_NUM = 99n; // keep buys 1% inside the 50% weight cap
const WEIGHT_HAIRCUT_DEN = 100n;

interface AssetState {
  closes: number[];
  peak: number | null;
  stage: number; // 0 = flat, 1 = full, 2 = sold a third, 3 = sold two thirds
  adds: number; // adds confirmed so far in this round trip (0, 1 or 2)
  boughtBack: boolean;
  lastExitBar: number;
}

type PendingAction =
  | { kind: 'add'; symbol: string }
  | { kind: 'buyback'; symbol: string }
  | { kind: 'sellPart'; symbol: string; stageAfter: number }
  | { kind: 'sellAll'; symbol: string };

const assets = new Map<string, AssetState>();
const pending = new Map<string, PendingAction>();
let orderCounter = 0;
let tradingBars = 0;

function assetState(symbol: string): AssetState {
  let s = assets.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: null, stage: 0, adds: 0, boughtBack: false, lastExitBar: -1_000_000 };
    assets.set(symbol, s);
  }
  return s;
}

function ret(closes: number[], back: number): number | null {
  if (closes.length <= back) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - back]!;
  if (then === 0) return null;
  return now / then - 1;
}

function highBefore(closes: number[], window: number): number | null {
  if (closes.length <= window) return null;
  let hi = -Infinity;
  for (let i = closes.length - 1 - window; i < closes.length - 1; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

function nextId(kind: string, symbol: string): string {
  orderCounter += 1;
  return `${kind}-${symbol}-${orderCounter}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (!state.warmingUp) tradingBars += 1;

    // 1. Settle last batch's orders from their fills: only a filled order
    // advances the ladder or counts as an add / buy-back, so a rejected
    // order is simply retried on the next bar while its reason holds.
    for (const fill of batch.fills) {
      const action = pending.get(fill.client_id);
      if (action === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      const s = assetState(action.symbol);
      if (action.kind === 'add') s.adds += 1;
      else if (action.kind === 'buyback') {
        s.boughtBack = true;
        s.stage = 1;
        s.adds = 0;
      } else if (action.kind === 'sellPart') s.stage = action.stageAfter;
      else if (action.kind === 'sellAll') {
        s.stage = 0;
        s.peak = null;
        s.adds = 0;
        s.boughtBack = false;
        s.lastExitBar = tradingBars;
      }
    }

    // 2. Fold this batch's bars into each symbol's history.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = assetState(bar.symbol);
      s.closes.push(Number(bar.c));
      fresh.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    const allowNew = state.equity >= LOSS_GUARD_EQUITY && tradingBars <= LAST_ENTRY_BAR;
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = assetState(symbol);
      const held = state.positions.get(symbol);
      const r60 = ret(s.closes, LOOKBACK);
      const r30 = ret(s.closes, SHORT_LOOKBACK);
      const r240 = ret(s.closes, LONG_LOOKBACK);
      const hi = highBefore(s.closes, HIGH_WINDOW);
      const close = s.closes[s.closes.length - 1]!;
      const nearHigh = hi !== null && close >= hi * (1 - HIGH_BAND);

      if (held !== undefined && held.qty > 0n) {
        // Tracked state (stage, peak) is derived only from positions the
        // harness actually reports: if a position appears without tracked
        // state (for example its entry buy filled after an earlier send),
        // rebuild that state from the position itself instead of trusting
        // anything set when an order was merely sent.
        if (s.stage === 0) {
          s.stage = 1;
          s.peak = close;
          s.adds = 0;
          s.boughtBack = false;
        }
        // Track the peak since entry.
        if (s.peak === null || close > s.peak) s.peak = close;
        const value = state.value(symbol, held.qty);
        const gain = held.cost > 0n ? Number(value * 10000n / held.cost) / 10000 - 1 : 0;
        const peak = s.peak;

        // Fast exits first: trend broken, or the hard stop.
        if (gain <= HARD_STOP || (r60 !== null && r60 < EXIT_R60)) {
          const id = nextId('sx', symbol);
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pending.set(id, { kind: 'sellAll', symbol });
          continue;
        }

        // Buy back the sold fraction if the trend makes a new high again.
        if (s.stage >= 2 && !s.boughtBack && nearHigh && r60 !== null && r60 > ENTRY_R60 && allowNew) {
          const room = state.weightRoom(symbol);
          let amt = (state.equity * BigInt(FIRST_SIZE_NUM)) / 100n;
          if (amt > cashLeft) amt = cashLeft;
          const capRoom = (room * WEIGHT_HAIRCUT_NUM) / WEIGHT_HAIRCUT_DEN;
          if (amt > capRoom) amt = capRoom;
          if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
            const id = nextId('bb', symbol);
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            pending.set(id, { kind: 'buyback', symbol });
            cashLeft -= amt;
            continue;
          }
        }

        // Add while the trend strengthens (at most two adds per round trip).
        if (s.stage === 1 && s.adds < 2 && r60 !== null && allowNew) {
          const need = s.adds === 0 ? ADD_R60_1 : ADD_R60_2;
          if (r60 > need) {
            const room = state.weightRoom(symbol);
            let amt = (state.equity * BigInt(ADD_SIZE_NUM)) / 1000n;
            if (amt > cashLeft) amt = cashLeft;
            const capRoom = (room * WEIGHT_HAIRCUT_NUM) / WEIGHT_HAIRCUT_DEN;
            if (amt > capRoom) amt = capRoom;
            if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
              const id = nextId('ad', symbol);
              orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
              pending.set(id, { kind: 'add', symbol });
              cashLeft -= amt;
              continue;
            }
          }
        }

        // The trailing ladder: sell a third, then half of the rest, then all.
        if (peak !== null) {
          if (s.stage === 1 && close < peak * (1 - TRAIL_1)) {
            const qty = held.qty / 3n;
            if (qty > 0n) {
              const id = nextId('s1', symbol);
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
              pending.set(id, { kind: 'sellPart', symbol, stageAfter: 2 });
            }
          } else if (s.stage === 2 && close < peak * (1 - TRAIL_2)) {
            const qty = held.qty / 2n;
            if (qty > 0n) {
              const id = nextId('s2', symbol);
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
              pending.set(id, { kind: 'sellPart', symbol, stageAfter: 3 });
            }
          } else if (s.stage === 3 && close < peak * (1 - TRAIL_3)) {
            const id = nextId('s3', symbol);
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            pending.set(id, { kind: 'sellAll', symbol });
          }
        }
        continue;
      }

      // Flat: enter only on a genuine breakout with momentum behind it.
      if (!allowNew) continue;
      if (tradingBars - s.lastExitBar < COOLDOWN) continue;
      if (r60 === null || r30 === null || r240 === null) continue;
      if (!(r60 > ENTRY_R60 && r30 > ENTRY_R30 && r240 > 0 && nearHigh)) continue;
      const room = state.weightRoom(symbol);
      let amt = (state.equity * BigInt(FIRST_SIZE_NUM)) / 100n;
      if (amt > cashLeft) amt = cashLeft;
      const capRoom = (room * WEIGHT_HAIRCUT_NUM) / WEIGHT_HAIRCUT_DEN;
      if (amt > capRoom) amt = capRoom;
      if (amt < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const id = nextId('en', symbol);
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      // Tracked state (stage, peak) is set when the position shows up in
      // the next batch, not when the order is sent: a rejected entry must
      // leave no stale state behind.
      cashLeft -= amt;
    }

    return orders;
  },
});
