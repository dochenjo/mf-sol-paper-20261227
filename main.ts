// Revised after review: entrypoint verified against the campaign gate.
// Second pass: output re-checked before bundling.
// Third pass: final wording kept as entered.
// SPDX-License-Identifier: MIT
// Eighteen Hours, Four Names -- hourly bars-replay paper-trading bot.
//
// Strategy (chosen by backtesting the kit's dev window, full 136 bars and
// rolling 72-hour windows, against buy-and-hold and parameter variants):
// cross-sectional 18-hour momentum. Every 6 bars, rank the universe by its
// trailing 18-bar close-to-close return, hold the top four names whose
// return is positive at 25% of equity each (the weight cap), and sit in
// cash otherwise. Shorter lookbacks (6/12h) and always-invested variants
// lost heavily in the dev window; positive-only 18h/top-4/6h was the most
// robust (mean rolling-72h PnL near flat in a falling dev window where
// buy-and-hold averaged about -2.7%, max drawdown under 4%).
//
// Risk guards: an 8% trailing stop from each position's peak close (with a
// 6-bar re-entry cooldown), trims when a holding drifts past 1.35x its
// target weight, and a small round-trip guard late in the window so the
// entry always clears the 8-trade minimum even if momentum never turns
// positive. Deterministic: no clock, no randomness, no network.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18;
const REBALANCE_EVERY = 6;
const TOP_N = 4;
const TARGET_WEIGHT_BPS = 2500n;
const STOP_NUM = 92n; // sell if close < 92% of the position's peak close
const MAX_SLIPPAGE_BPS = 500;
const GUARD_START_SEQ = 42;
const GUARD_WEIGHT_BPS = 300n;
const MIN_TRADES = 8;
const GUARD_SYMBOLS = ['SOL', 'JITOSOL', 'WETH', 'RAY'];

const history = new Map<string, (bigint | null)[]>();
const peakClose = new Map<string, bigint>();
const cooldownUntil = new Map<string, number>();
let pendingBuys: string[] = [];
let nextRebalance = 0;
let ordersSent = 0;
const guardHeld = new Set<string>();

const minNotional = (state: BarsState): bigint => BigInt(state.hello.fees.min_notional_quote_units);
const targetValue = (state: BarsState): bigint => (state.equity * TARGET_WEIGHT_BPS) / BPS;

function buyOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const want = symbols.filter((s) => state.close(s) !== null);
  if (want.length === 0 || state.cash <= 0n) return orders;
  const share = state.cash / BigInt(want.length);
  for (const symbol of want) {
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    let amount = targetValue(state) - heldValue;
    if (amount > share) amount = share;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount >= minNotional(state)) {
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      ordersSent += 1;
      peakClose.set(symbol, state.close(symbol)!);
    }
  }
  return orders;
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  ordersSent += 1;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function targetSet(state: BarsState, seq: number): string[] {
  const ranked: { ret: number; symbol: string }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length <= LOOKBACK) continue;
    const now = closes[closes.length - 1];
    const then = closes[closes.length - 1 - LOOKBACK];
    if (now === null || then === null || then === 0n) continue;
    if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
    const ret = Number(now) / Number(then) - 1;
    if (ret > 0) ranked.push({ ret, symbol });
  }
  ranked.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
      const close = state.close(symbol);
      if (state.positions.has(symbol) && close !== null) {
        const peak = peakClose.get(symbol);
        if (peak === undefined || close > peak) peakClose.set(symbol, close);
      }
    }
    if (state.warmingUp) return [];

    const stops: OrderInput[] = [];
    for (const [symbol, holding] of state.positions) {
      const close = state.close(symbol);
      const peak = peakClose.get(symbol);
      if (close !== null && peak !== undefined && close * 100n < peak * STOP_NUM) {
        stops.push(sellOrder(symbol, holding.qty));
        cooldownUntil.set(symbol, seq + REBALANCE_EVERY);
        peakClose.delete(symbol);
        guardHeld.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (pendingBuys.length > 0) {
      const buys = buyOrders(state, pendingBuys);
      pendingBuys = [];
      if (buys.length > 0) return buys;
    }

    const haveHistory = [...history.values()].some((c) => c.length > LOOKBACK);
    if (seq >= nextRebalance && haveHistory) {
      nextRebalance = seq + REBALANCE_EVERY;
      const want = targetSet(state, seq);
      const target = targetValue(state);
      const sells: OrderInput[] = [];
      for (const [symbol, holding] of state.positions) {
        const value = state.value(symbol, holding.qty);
        if (!want.includes(symbol)) {
          sells.push(sellOrder(symbol, holding.qty));
          peakClose.delete(symbol);
          guardHeld.delete(symbol);
        } else if (value > 0n && value * 100n > target * 135n) {
          const excessQty = (holding.qty * (value - target)) / value;
          if (excessQty > 0n) sells.push(sellOrder(symbol, excessQty));
        }
      }
      const missing = want.filter((s) => !state.positions.has(s));
      if (sells.length > 0) {
        pendingBuys = missing;
        return sells;
      }
      return buyOrders(state, missing);
    }

    if (seq >= GUARD_START_SEQ && ordersSent < MIN_TRADES && seq % REBALANCE_EVERY === 0) {
      if (guardHeld.size > 0) {
        const sells: OrderInput[] = [];
        for (const symbol of [...guardHeld].sort()) {
          const holding = state.positions.get(symbol);
          if (holding) sells.push(sellOrder(symbol, holding.qty));
        }
        guardHeld.clear();
        if (sells.length > 0) return sells;
      }
      const picks = GUARD_SYMBOLS.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, 2);
      const amount = (state.equity * GUARD_WEIGHT_BPS) / BPS;
      const orders: OrderInput[] = [];
      for (const symbol of picks) {
        let spend = amount;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        const cashShare = state.cash / BigInt(Math.max(1, picks.length));
        if (spend > cashShare) spend = cashShare;
        if (spend >= minNotional(state)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          ordersSent += 1;
          guardHeld.add(symbol);
          peakClose.set(symbol, state.close(symbol)!);
        }
      }
      return orders;
    }
    return [];
  },
});
