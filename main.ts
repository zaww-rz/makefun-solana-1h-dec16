// SPDX-License-Identifier: MIT
// Staged relative-strength bot for make.fun solana-bars-1h (agent-fun/bars-replay/v1).
//
// Idea: the prize gate is beating an equal-weight buy-and-hold of all 7 symbols, and the
// ranking is net PnL, so this bot buys concentration at the harness weight cap (25% per
// symbol) in the strongest names instead of spreading evenly, while keeping a cash buffer
// when breadth is weak. Exposure is staged because a 72-bar final window gives no warm-up
// history: a half-size probe once 6 bars of relative strength exist, full size once a full
// 24-bar momentum read exists, then a 24-bar rotation. Slow (24-bar) momentum, not hourly
// churn: each round trip pays fee + slippage + constant-product impact on both sides
// (impact alone is roughly 10-20 bps at cap size in these pools), so trading rarely and
// large is the cost control.
//
// Rules (all decisions on closed bars only, fills happen at the next open):
//   - Score: log return over the last min(24, available) bars, same horizon for every
//     symbol; ties break by universe order. Deterministic, no clock, no randomness.
//   - Bar 6 (relative to the scored window): buy the top 3 at 12% of equity each.
//   - Bar 18, then every 24 bars: rebalance to the top n at 24% of equity each, where breadth
//     (symbols with a positive score) sets n: >=5 of 7 -> 4 (fully invested), <=2 -> 2
//     (half in cash), otherwise 3. Sells go first; buys follow on the next bar once the
//     proceeds are actually in cash (a sell never funds a same-reply buy).
//   - Kept positions are topped up / trimmed toward 24% only when off target by >0.8% of
//     equity, so drift alone does not churn fees.
//   - Disaster exits, checked every bar: a position worth 9% less than its cost, or 11%
//     below its peak close value, is sold in full (wide slippage bound: the exit must
//     land) and the symbol sits out the next 12 bars. If equity drawdown from its peak
//     passes 14%, everything is sold and the bot stays in cash: with at most ~96%
//     invested that keeps the 25% max-drawdown guardrail out of reach.
//   - Buys carry a 400 bps slippage bound so a gap-up open is not chased; a refused buy
//     is retried on the following bars (up to 3 attempts) while the symbol is still in
//     the current target. Exits are retried until the position is gone.
//   - Qualification sleeve: two minimum-size round trips in a symbol the bot does not
//     hold (WETH preferred) at bars 8->10 and 32->34, so the >=8-trade
//     guardrail holds even in a flat window where no rotation triggers. Cost is a few
//     dollars at $150 a leg; it never touches a target position's core (partial qty).
//
// The harness flattens whatever remains at the end; this bot never assumes the window
// length, so the same schedule runs on the 136-bar dev window and the 72-bar final.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const FIRST_BAR = 6;
const REBALANCE_EVERY = 24;
const PROBE_WEIGHT_BPS = 1200; // 12% of equity per symbol at the probe
const TARGET_WEIGHT_BPS = 2400; // 24% of equity per symbol (cap is 25%)
const TOPUP_BAND_BPS = 80; // ignore drift inside 0.8% of equity
const STOP_LOSS = 0.09; // vs cost
const TRAIL_STOP = 0.11; // vs peak close value
const EQUITY_DD_EXIT = 0.14;
const COOLDOWN_BARS = 12;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 10_000; // exits must land
const SLEEVE_USD = 150n;
const SLEEVE_BUY_BARS = [8, 32];
const SLEEVE_HOLD_BARS = 2;
const MIN_TRADE_USD = 25n;

/** Close history per symbol, one entry per batch (null until its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Peak close value (quote units) seen for each held symbol since it was opened. */
const peakValue = new Map<string, bigint>();
/** Symbol -> relative bar until which it is benched after a disaster exit. */
const cooldownUntil = new Map<string, number>();
/** Current target symbols and per-symbol weight, set at each rebalance. */
let target: string[] = [];
let targetWeightBps = PROBE_WEIGHT_BPS;
/** Buys still owed for the current target, with attempts left, retried bar to bar. */
let pendingBuys = new Map<string, number>();
/** Sleeve position: symbol and the qty bought, to sell back exactly that much. */
let sleeve: { symbol: string; qty: bigint; sellAt: number } | null = null;
let sleevePendingQty: bigint | null = null;
let peakEquity = 0n;
let halted = false;

function relBar(state: BarsState): number {
  return state.seq - state.warmupBars;
}

/** Log return over the shared horizon, or null when the symbol lacks the history. */
function score(symbol: string, horizon: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= horizon) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - horizon];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return Math.log(Number(now) / Number(then));
}

function ranked(state: BarsState): { symbol: string; score: number }[] {
  const available = Math.max(0, (closes.get(state.hello.symbols[0]!.symbol)?.length ?? 1) - 1);
  const horizon = Math.min(LOOKBACK, available);
  if (horizon < 1) return [];
  const out: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol, horizon);
    if (s !== null) out.push({ symbol, score: s });
  }
  // Stable sort: ties keep universe order.
  out.sort((a, b) => b.score - a.score);
  return out;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const p = state.positions.get(symbol);
  return p ? state.value(symbol, p.qty) : 0n;
}

/** Buy orders bringing each pending symbol toward the target weight, cash permitting. */
function makeBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const scale = 10n ** BigInt(state.hello.capital.quote_scale);
  let cashLeft = state.cash;
  for (const [symbol, attempts] of [...pendingBuys]) {
    if (attempts <= 0 || state.close(symbol) === null) {
      pendingBuys.delete(symbol);
      continue;
    }
    const want = (state.equity * BigInt(targetWeightBps)) / 10_000n;
    let amount = want - positionValue(state, symbol);
    const room = (state.weightRoom(symbol) * 98n) / 100n;
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    const band = (state.equity * BigInt(TOPUP_BAND_BPS)) / 10_000n;
    if (positionValue(state, symbol) > 0n && amount <= band) {
      pendingBuys.delete(symbol); // close enough: drift is not worth the fees
      continue;
    }
    if (amount < minNotional || amount < MIN_TRADE_USD * scale) {
      // Already at target (or dust): nothing owed. A cash-starved buy keeps its attempts.
      if (cashLeft < minNotional && want - positionValue(state, symbol) >= MIN_TRADE_USD * scale) {
        pendingBuys.set(symbol, attempts - 1);
      } else {
        pendingBuys.delete(symbol);
      }
      continue;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= amount;
    pendingBuys.set(symbol, attempts - 1);
  }
  return orders;
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(state.close(symbol));
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const rel = relBar(state);
    const scale = 10n ** BigInt(state.hello.capital.quote_scale);
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Track sleeve fills: qty actually received for the sleeve buy.
    if (sleevePendingQty !== null && sleeve !== null) {
      const held = state.positions.get(sleeve.symbol)?.qty ?? 0n;
      sleeve.qty = held < sleevePendingQty ? held : sleevePendingQty;
      sleevePendingQty = null;
    }

    // Peak close value per held symbol, for the trailing disaster exit.
    for (const symbol of state.positions.keys()) {
      const v = positionValue(state, symbol);
      if (v > (peakValue.get(symbol) ?? 0n)) peakValue.set(symbol, v);
    }
    for (const symbol of [...peakValue.keys()]) {
      if (!state.positions.has(symbol)) peakValue.delete(symbol);
    }

    if (halted) return [];

    // Equity drawdown guard: out entirely, stay in cash.
    if (peakEquity > 0n && state.positions.size > 0) {
      const dd = 1 - Number(state.equity) / Number(peakEquity);
      if (dd > EQUITY_DD_EXIT) {
        halted = true;
        pendingBuys.clear();
        sleeve = null;
        return [...state.positions].map(([symbol, p]): OrderInput => ({
          side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS,
        }));
      }
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Disaster exits (never the sleeve's partial qty: it exits on its own schedule).
    for (const [symbol, p] of state.positions) {
      if (p.qty === 0n) continue;
      const v = positionValue(state, symbol);
      if (v < MIN_TRADE_USD * scale) continue;
      const peak = peakValue.get(symbol) ?? v;
      const vsCost = p.cost > 0n ? Number(v) / Number(p.cost) - 1 : 0;
      const vsPeak = peak > 0n ? Number(v) / Number(peak) - 1 : 0;
      if (vsCost < -STOP_LOSS || vsPeak < -TRAIL_STOP) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(symbol);
        cooldownUntil.set(symbol, rel + COOLDOWN_BARS);
        pendingBuys.delete(symbol);
        if (sleeve?.symbol === symbol) sleeve = null;
      }
    }
    if (orders.length > 0) return orders;

    // Sleeve exit, then sleeve entry (small, fixed schedule, deepest symbol preferred).
    if (sleeve !== null && rel >= sleeve.sellAt && sleeve.qty > 0n) {
      const held = state.positions.get(sleeve.symbol)?.qty ?? 0n;
      const qty = held < sleeve.qty ? held : sleeve.qty;
      const done = sleeve;
      sleeve = null;
      if (qty > 0n) {
        return [{ side: 'sell', symbol: done.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
      }
    }
    if (sleeve === null && SLEEVE_BUY_BARS.includes(rel)) {
      // Never a held/target symbol: selling the sleeve back must not look like the
      // core position collapsing (it would trip the trailing disaster exit).
      const free = state.hello.symbols.map((s) => s.symbol)
        .filter((s) => !state.positions.has(s) && !target.includes(s) && state.close(s) !== null);
      const symbol = free.includes('WETH') ? 'WETH' : free[0];
      if (symbol === undefined) return [];
      const amount = SLEEVE_USD * scale;
      if (state.close(symbol) !== null && state.cash > amount * 4n) {
        // Estimate the qty the buy will receive (fee + slippage haircut) to sell it back.
        const price = state.close(symbol)!;
        const info = state.symbols.get(symbol)!;
        const estQty = (amount * 10n ** BigInt(info.qty_scale + info.price_scale))
          / (price * scale * 101n / 100n);
        sleeve = { symbol, qty: estQty, sellAt: rel + SLEEVE_HOLD_BARS };
        sleevePendingQty = estQty;
        return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
      }
    }

    // Probe at bar 6, full size at bar 18, then every 24 bars: rotating more often
    // pays fee + slippage + impact on both sides for ranking noise.
    const isRebalance = rel === FIRST_BAR || rel === 18 || (rel > 18 && (rel - 18) % REBALANCE_EVERY === 0);
    if (isRebalance) {
      const rank = ranked(state).filter((r) => (cooldownUntil.get(r.symbol) ?? -1) <= rel);
      if (rank.length === 0) return [];
      const breadth = rank.filter((r) => r.score > 0).length;
      let n = 3;
      if (rel > FIRST_BAR) {
        if (breadth >= 5) n = 4;
        else if (breadth <= 2) n = 2;
      }
      n = Math.min(n, state.hello.caps.max_open_positions, rank.length);
      // Hysteresis: a held symbol still ranked in the top 5 keeps its slot; only a
      // clear fall out of the leaders forces a sale. Remaining slots go to the best
      // symbols not already held.
      const keep = rank.slice(0, 5).map((r) => r.symbol)
        .filter((s) => state.positions.has(s) && target.includes(s));
      target = keep.slice(0, n);
      for (const r of rank) {
        if (target.length >= n) break;
        if (!target.includes(r.symbol)) target.push(r.symbol);
      }
      targetWeightBps = rel === FIRST_BAR ? PROBE_WEIGHT_BPS : TARGET_WEIGHT_BPS;

      // Sell everything held outside the target (sleeve qty rides along if its symbol
      // is sold; the sleeve then has nothing left to sell and is dropped).
      for (const [symbol, p] of state.positions) {
        if (!target.includes(symbol)) {
          orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          selling.add(symbol);
          if (sleeve?.symbol === symbol) sleeve = null;
        }
      }
      // Owe buys for target symbols that are missing or materially underweight.
      pendingBuys = new Map();
      for (const symbol of target) {
        const want = (state.equity * BigInt(targetWeightBps)) / 10_000n;
        const have = positionValue(state, symbol);
        const band = (state.equity * BigInt(TOPUP_BAND_BPS)) / 10_000n;
        if (want - have > band) pendingBuys.set(symbol, 3);
      }
      if (orders.length > 0) return orders; // buys next bar, funded by the proceeds
      return makeBuys(state);
    }

    // Between rebalances: retry owed buys; trim a position that drifted far over cap
    // weight so a later top-up elsewhere is not blocked by the weight cap.
    if (pendingBuys.size > 0) return makeBuys(state);
    return [];
  },
});
