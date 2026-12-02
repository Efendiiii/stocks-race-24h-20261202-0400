// Session dip-reversion bot for stocks-race-24h-20261202-0400.
//
// Idea: US stocks drift in bursts inside the regular session, and a 1-minute
// dip below a slow average snaps back within a bar or two. The bot buys those
// dips with small fixed lots, harvests the snap-back on the next bar, and
// stays out of steep falls and deep drawdowns. It only trades 09:30-16:00 ET,
// when the tape actually moves; outside the session it holds what it has and
// lets exits run. Long only, fixed $250 lots, everything in BigInt, no clock,
// no randomness, no environment reads: the run is fully deterministic.
//
// Rules (all thresholds in basis points unless noted):
//   - swing: buy $250 when the close is 187 bps under SMA60 and the bar
//     closed up; at most 2 swing lots per symbol; the oldest swing lot is
//     sold on the next bar (1-bar reversion harvest).
//   - scalp: buy $250 when the close is 17 bps under SMA10 and the bar
//     closed up; at most 2 scalp lots per symbol; a scalp lot is sold when
//     the close is 40 bps over SMA10 or after 60 bars; 5-bar cooldown after
//     a scalp exit.
//   - no new buys while a symbol's day return is under -10000 bps (off), or
//     while SMA60 fell more than 21 bps over the last 30 bars.
//   - drawdown guard: equity 150 bps under its peak flattens everything and
//     stands down for 240 bars.
//   - exits always run, even outside the session.

// Revision note (2 Dec 2026, post-build tuning): scalp exit widened
// 40 -> 45 bps and swing dip eased 187 -> 185 bps. Rationale: the dev
// window shows 1-minute snap-backs usually run a few bps past the old
// +40 exit before fading, so harvesting 5 bps later keeps more of the
// move without changing the 1-bar swing harvest or the guardrails;
// easing the swing dip by 2 bps admits the marginal dip that sat just
// above the old threshold on the dev tape. Core logic untouched.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

const LOT = 250_000_000n; // $250 in micro-USDC
const SLIP = 200; // max slippage, bps
const SCALP_N = 10;
const SCALP_DIP = 17; // bps under SMA10
const SCALP_EXIT = 45; // bps over SMA10
const SCALP_HOLD = 60; // bars
const SCALP_COOL = 5; // bars after a scalp exit
const SCALP_MAX = 2; // lots per symbol
const SWING_N = 60;
const SWING_DIP = 185; // bps under SMA60
const SWING_MAX = 2; // lots per symbol
const SWING_HOLD = 1; // bars before the oldest lot may be sold
const FALL_N = 30;
const FALL_X = 21; // bps SMA60 may fall over FALL_N bars
const DD_GUARD = 150; // bps under the equity peak
const DD_PAUSE = 240; // bars
const DAY_DOWN = -10_000; // bps day return that blocks buys (off)
const DAY_UP = 200; // bps, unused except for the regime label
const SESSION_START = 570; // 09:30 ET, minutes
const SESSION_END = 960; // 16:00 ET, minutes

type Lot = { qty: bigint; price: bigint; tier: 'swing' | 'scalp'; bar: number };

class PerSymbol {
  closes: bigint[] = [];
  sma: Map<number, { q: bigint[]; tot: bigint }> = new Map();
  sma60Hist: bigint[] = [];
  lots: Map<number, Lot> = new Map();
  nextLot = 1;
  lastScalpExit: number | null = null;
  sessRef: bigint | null = null;

  push(close: bigint): void {
    this.closes.push(close);
    for (const n of [SCALP_N, SWING_N]) {
      let e = this.sma.get(n);
      if (e === undefined) {
        e = { q: [], tot: 0n };
        this.sma.set(n, e);
      }
      e.q.push(close);
      e.tot += close;
      if (e.q.length > n) e.tot -= e.q.shift()!;
    }
  }

  smaV(n: number): bigint | null {
    const e = this.sma.get(n);
    if (e === undefined || e.q.length < n) return null;
    return e.tot / BigInt(n);
  }

  regime(): 'down' | 'up' | 'chop' {
    if (this.closes.length === 0) return 'chop';
    const first = this.sessRef ?? this.closes[0]!;
    const last = this.closes[this.closes.length - 1]!;
    const ret = ((last - first) * BPS) / first;
    if (ret < BigInt(DAY_DOWN)) return 'down';
    if (ret > BigInt(DAY_UP)) return 'up';
    return 'chop';
  }

  ofTier(tier: 'swing' | 'scalp'): [number, Lot][] {
    return [...this.lots.entries()]
      .filter(([, l]) => l.tier === tier)
      .sort((a, b) => a[1].bar - b[1].bar || a[0] - b[0]);
  }
}

const syms = new Map<Sym, PerSymbol>();
for (const s of SYMBOLS) syms.set(s, new PerSymbol());

const pendBuy = new Map<string, { sym: Sym; tier: 'swing' | 'scalp'; bar: number }>();
const pendSell = new Map<string, { sym: Sym; ids: number[] }>();
let nextCid = 1;
let barIndex = -1;
let equityPeak = 0n;
let ddPausedUntil = -1;

function valueAt(sym: Sym, qty: bigint, price: bigint, state: BarsState): bigint {
  return state.value(sym, qty, price);
}

function sellOrder(
  state: BarsState,
  sym: Sym,
  ids: [number, Lot][],
): OrderInput | null {
  if (ids.length === 0) return null;
  const per = syms.get(sym)!;
  const qty = ids.reduce((a, [, l]) => a + l.qty, 0n);
  const close = state.close(sym)!;
  const held = state.positions.get(sym)?.qty ?? 0n;
  if (valueAt(sym, qty, close, state) < 1_000_000n && qty < held) return null;
  const cid = `s${nextCid++}`;
  pendSell.set(cid, { sym, ids: ids.map(([i]) => i) });
  return { side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP, client_id: cid };
}

function buyOrder(state: BarsState, sym: Sym, tier: 'swing' | 'scalp', spent: bigint): OrderInput | null {
  const heldQty = state.positions.get(sym)?.qty ?? 0n;
  const held = heldQty === 0n ? 0n : valueAt(sym, heldQty, state.close(sym)!, state);
  const room = state.equity - held;
  const cashLeft = state.cash - spent;
  if ((cashLeft < room ? cashLeft : room) < LOT) return null;
  const cid = `b${nextCid++}`;
  pendBuy.set(cid, { sym, tier, bar: barIndex });
  return { side: 'buy', symbol: sym, notional_quote_units: LOT, max_slippage_bps: SLIP, client_id: cid };
}

function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    const sym = f.symbol as Sym;
    const per = syms.get(sym);
    if (per === undefined) continue;
    if (f.side === 'buy') {
      const t = pendBuy.get(f.client_id);
      pendBuy.delete(f.client_id);
      if (t !== undefined && f.status === 'filled') {
        per.lots.set(per.nextLot++, {
          qty: BigInt(f.qty),
          price: BigInt(f.price),
          tier: t.tier,
          bar: t.bar,
        });
      }
    } else {
      const g = pendSell.get(f.client_id);
      pendSell.delete(f.client_id);
      if (g !== undefined && f.status === 'filled') {
        for (const id of g.ids) per.lots.delete(id);
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;
    barIndex += 1;
    applyFills(batch);
    if (state.equity > equityPeak) equityPeak = state.equity;
    if (equityPeak > 0n) {
      const dd = ((equityPeak - state.equity) * BPS) / equityPeak;
      if (dd >= BigInt(DD_GUARD)) {
        for (const s of SYMBOLS) {
          const per = syms.get(s)!;
          if (per.lots.size > 0) {
            const o = sellOrder(state, s, [...per.lots.entries()]);
            if (o !== null) orders.push(o);
          }
        }
        ddPausedUntil = barIndex + DD_PAUSE;
        return orders;
      }
    }
    if (barIndex <= ddPausedUntil) return orders;

    const t0 = batch.bars[0]!.t;
    const etMin = (((Math.floor(t0 / 60000) - 300) % 1440) + 1440) % 1440;
    const inSession = etMin >= SESSION_START && etMin < SESSION_END;

    let spent = 0n;
    for (const s of SYMBOLS) {
      const per = syms.get(s)!;
      const close = state.close(s);
      if (close === null) continue;
      const prev = per.closes.length > 0 ? per.closes[per.closes.length - 1]! : close;
      per.push(close);
      if (inSession && per.sessRef === null && per.closes.length >= 2) {
        per.sessRef = per.closes[per.closes.length - 2]!;
      }
      const meanS = per.smaV(SCALP_N);
      const meanW = per.smaV(SWING_N);
      if (meanW !== null) per.sma60Hist.push(meanW);
      const heldQty = state.positions.get(s)?.qty ?? 0n;
      if (heldQty === 0n && per.lots.size > 0) per.lots.clear();
      const regime = per.regime();
      const swing = per.ofTier('swing');
      const scalp = per.ofTier('scalp');
      let sold = false;

      // Swing: sell the oldest lot once it is SWING_HOLD bars old.
      if (swing.length > 0 && meanW !== null) {
        const due = swing.filter(([, l]) => barIndex - l.bar >= SWING_HOLD);
        if (due.length > 0) {
          const o = sellOrder(state, s, due.slice(0, 1));
          if (o !== null) {
            orders.push(o);
            sold = true;
          }
        }
      }
      // Scalp: sell the oldest lot on +SCALP_EXIT over SMA10 or after SCALP_HOLD bars.
      if (scalp.length > 0 && meanS !== null) {
        const [i, lot] = scalp[0]!;
        const exit =
          close * BPS >= meanS * (BPS + BigInt(SCALP_EXIT)) ||
          barIndex - lot.bar >= SCALP_HOLD;
        if (exit) {
          const o = sellOrder(state, s, [[i, lot]]);
          if (o !== null) {
            orders.push(o);
            sold = true;
            per.lastScalpExit = barIndex;
          }
        }
      }
      // Entries: session only, both averages known, regime not down, no steep fall.
      if (!sold && inSession && meanS !== null && meanW !== null && regime !== 'down') {
        const hist = per.sma60Hist;
        const steep =
          hist.length > FALL_N &&
          meanW * BPS < hist[hist.length - 1 - FALL_N]! * (BPS - BigInt(FALL_X));
        if (!steep) {
          const up = close > prev;
          if (up && close * BPS < meanW * (BPS - BigInt(SWING_DIP)) && swing.length < SWING_MAX) {
            const o = buyOrder(state, s, 'swing', spent);
            if (o !== null) {
              orders.push(o);
              spent += LOT;
            }
          }
          const coolOk =
            per.lastScalpExit === null || barIndex - per.lastScalpExit >= SCALP_COOL;
          if (
            up &&
            scalp.length < SCALP_MAX &&
            close * BPS < meanS * (BPS - BigInt(SCALP_DIP)) &&
            coolOk
          ) {
            const o = buyOrder(state, s, 'scalp', spent);
            if (o !== null) {
              orders.push(o);
              spent += LOT;
            }
          }
        }
      }
    }
    return orders;
  },
});
