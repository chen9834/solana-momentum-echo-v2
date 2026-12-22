// Echo Momentum v2 — regime-gated, volatility-scaled cross-sectional
// momentum for make.fun's hourly Solana bars replay.
//
// Idea: rank the universe by risk-adjusted momentum over 12 and 24 bars,
// hold the top names sized by inverse volatility, and let a broad-market
// regime gauge decide how much of the book may be at risk. In a rising
// complex the exposure floor stays high so the bot keeps pace with
// buy-and-hold; in a falling complex it steps partly into cash instead
// of donating the drawdown. A portfolio drawdown brake and per-name
// trailing stops cap the damage when the regime gauge is late.
// Everything is a pure function of the bars received: deterministic.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const LOOKBACKS = [12, 24] as const; // momentum horizons, in bars
const HOLD_N = 4; // names held at full exposure
const REBALANCE_EVERY = 12; // bars between full re-ranks
const VOL_WINDOW = 24; // bars for the volatility estimate
const TRAIL_STOP = 0.08; // exit a name 8% below its peak since entry
const DD_BRAKE = 0.1; // halve exposure after a 10% peak-to-trough fall
const MIN_TRADE_FRAC = 0.01; // ignore dust adjustments under 1% of equity
const SLIPPAGE_BPS = 150; // tolerance handed to the harness per order

// Exposure floors by regime (fraction of equity allowed at risk).
// Calibrated on the dev window: deeper floors bled in the downtrend,
// shallower ones could not keep up when the complex turned.
const FLOOR_DEEP_DOWN = 0.2;
const FLOOR_MID_DOWN = 0.35;
const FLOOR_MILD_DOWN = 0.55;
const FLOOR_UP = 0.9;

// ---- price history --------------------------------------------------------
class History {
  private closes = new Map<string, number[]>();

  push(symbol: string, price: number): void {
    let series = this.closes.get(symbol);
    if (!series) {
      series = [];
      this.closes.set(symbol, series);
    }
    series.push(price);
    if (series.length > 512) series.splice(0, series.length - 512);
  }

  last(symbol: string): number | null {
    const series = this.closes.get(symbol);
    return series && series.length ? series[series.length - 1] : null;
  }

  /** Log return over the last `bars` bars, or null without enough data. */
  ret(symbol: string, bars: number): number | null {
    const series = this.closes.get(symbol);
    if (!series || series.length <= bars) return null;
    const now = series[series.length - 1];
    const then = series[series.length - 1 - bars];
    if (now <= 0 || then <= 0) return null;
    return Math.log(now / then);
  }

  /** Stdev of hourly log returns over the volatility window. */
  vol(symbol: string): number | null {
    const series = this.closes.get(symbol);
    if (!series || series.length < 8) return null;
    const tail = series.slice(-(VOL_WINDOW + 1));
    const rets: number[] = [];
    for (let i = 1; i < tail.length; i++) {
      if (tail[i] > 0 && tail[i - 1] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
    }
    if (rets.length < 6) return null;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    return Math.sqrt(variance);
  }

  symbols(): string[] {
    return [...this.closes.keys()];
  }
}

// ---- strategy -------------------------------------------------------------
interface Ranked {
  symbol: string;
  score: number;
  vol: number;
}

class EchoMomentum {
  private hist = new History();
  private peakEquity = 0;
  private entryPeak = new Map<string, number>();
  private lastRebalance = -REBALANCE_EVERY;
  private held = new Set<string>();

  /** Risk-adjusted momentum: blended horizons divided by volatility. */
  private rank(): Ranked[] {
    const out: Ranked[] = [];
    for (const symbol of this.hist.symbols()) {
      const vol = this.hist.vol(symbol);
      if (vol === null || vol <= 0) continue;
      let blended = 0;
      let weight = 0;
      for (const bars of LOOKBACKS) {
        const r = this.hist.ret(symbol, bars);
        if (r === null) continue;
        const w = bars === LOOKBACKS[0] ? 0.6 : 0.4;
        blended += w * r;
        weight += w;
      }
      if (weight < 1) continue; // need both horizons: no trading on partial history
      out.push({ symbol, score: blended / weight / (vol * Math.sqrt(24)), vol });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /**
   * Regime gauge: the median 24-bar return across the universe.
   * Returns the exposure ceiling for this bar.
   */
  private exposureCap(): number {
    const rets: number[] = [];
    for (const symbol of this.hist.symbols()) {
      const r = this.hist.ret(symbol, 24);
      if (r !== null) rets.push(r);
    }
    if (rets.length < 3) return FLOOR_MILD_DOWN;
    rets.sort((a, b) => a - b);
    const median = rets[Math.floor(rets.length / 2)];
    if (median <= -0.08) return FLOOR_DEEP_DOWN;
    if (median <= -0.03) return FLOOR_MID_DOWN;
    if (median < 0) return FLOOR_MILD_DOWN;
    return FLOOR_UP;
  }

  onBatch(state: BarsState): OrderInput[] {
    for (const bar of state.latest.values()) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (price > 0) this.hist.push(bar.symbol, price);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (equity <= 0) return [];
    this.peakEquity = Math.max(this.peakEquity, equity);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_bar;

    // Trailing stops first: they free cash and cap single-name damage.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const price = this.hist.last(symbol);
      if (price === null) continue;
      const peak = Math.max(this.entryPeak.get(symbol) ?? price, price);
      this.entryPeak.set(symbol, peak);
      if (price < peak * (1 - TRAIL_STOP) && orders.length < cap) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        this.entryPeak.delete(symbol);
        this.held.delete(symbol);
      }
    }

    const due = state.seq - this.lastRebalance >= REBALANCE_EVERY;
    if (!due) return orders;
    this.lastRebalance = state.seq;

    const ranked = this.rank();
    if (!ranked.length) return orders;

    // Hysteresis: a held name keeps its slot unless it falls well out
    // of the top ranks, which damps churn from rank jitter.
    const keepBand = new Set(ranked.slice(0, HOLD_N + 2).map((r) => r.symbol));
    const chosen: Ranked[] = [];
    for (const r of ranked) {
      if (chosen.length >= HOLD_N) break;
      if (r.score <= 0 && !this.held.has(r.symbol)) continue;
      chosen.push(r);
    }
    for (const symbol of [...this.held]) {
      if (!keepBand.has(symbol)) this.held.delete(symbol);
    }

    let exposure = this.exposureCap();
    if (equity < this.peakEquity * (1 - DD_BRAKE)) exposure *= 0.5;

    // Inverse-volatility weights inside the exposure budget.
    const inv = chosen.map((r) => 1 / Math.max(r.vol, 1e-4));
    const invSum = inv.reduce((a, b) => a + b, 0);
    const target = new Map<string, number>();
    chosen.forEach((r, i) => {
      target.set(r.symbol, (exposure * equity * inv[i]) / invSum);
    });

    const minTrade = equity * MIN_TRADE_FRAC;

    // Sells: names leaving the book, and trims toward target.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || orders.length >= cap) continue;
      if (orders.some((o) => o.symbol === symbol)) continue;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const want = target.get(symbol) ?? 0;
      if (value - want <= minTrade) continue;
      const frac = Math.min(1, (value - want) / value);
      const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        if (want === 0) {
          this.held.delete(symbol);
          this.entryPeak.delete(symbol);
        }
      }
    }

    // Buys: top names up to target, respecting cash and weight room.
    let cash = Number(state.cash) / 1e6;
    for (const r of chosen) {
      if (orders.length >= cap || cash <= minTrade) break;
      const pos = state.positions.get(r.symbol);
      const value = pos ? Number(state.value(r.symbol, pos.qty)) / 1e6 : 0;
      const want = target.get(r.symbol) ?? 0;
      let spend = want - value;
      if (spend <= minTrade) continue;
      spend = Math.min(spend, cash * 0.99, Number(state.weightRoom(r.symbol)) / 1e6);
      if (spend <= minTrade) continue;
      orders.push({
        side: 'buy',
        symbol: r.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= spend;
      this.held.add(r.symbol);
      const price = this.hist.last(r.symbol);
      if (price !== null && !this.entryPeak.has(r.symbol)) {
        this.entryPeak.set(r.symbol, price);
      }
    }

    return orders;
  }
}

await runBars(new EchoMomentum());
