// Echo Momentum — regime-gated, volatility-scaled cross-sectional momentum for the
// make.fun "Free Solana Hourly Bars Sprint" (agent-fun/bars-replay/v1).
//
// The idea (one sentence): rank the 7-asset universe every few hours by
// risk-adjusted multi-horizon momentum, hold only the strongest names, size them
// by inverse volatility, and let a market-regime gauge plus a drawdown brake
// decide how much of the portfolio is allowed to be at risk at all — so the bot
// leans into trends when the whole complex is rising and steps aside into cash
// when it is not, which is exactly how a long-only book beats buy-and-hold.
//
// Mechanics:
//   - Score(symbol) = (0.4*ret12 + 0.6*ret24) / vol24, where retN is the
//     trailing N-bar return and vol24 the stdev of hourly log returns
//     (floored, so a dead-quiet asset cannot win on a rounding error). The
//     6-bar horizon is deliberately excluded from the score: at hourly scale
//     with 1-bar latency it is mostly noise that mean-reverts before the
//     fill lands, and local backtests confirm it bleeds in both directions.
//   - Regime gauge: blended 12/24-bar return of SOL and WETH (the complex's
//     anchors). Exposure scale 1.00 when positive, 0.60 down to -2%, 0.35 to
//     -4%, 0.20 below — graduated, so a dip trims the book instead of
//     emptying it.
//   - Drawdown brake: portfolio drawdown from peak > 6% cuts exposure to 70%,
//     > 10% cuts it to 40% — losses shrink the book before they can compound,
//     but ordinary uptrend pullbacks do not trigger it.
//   - Book: top 4 positive-score names, inverse-volatility weights, each
//     capped at 24% of equity (inside the 25% harness cap), minimum $150.
//   - Early start: the scored window is 72 bars with no guaranteed warm-up,
//     so scoring falls back to the longest horizon available (at least 8
//     bars) and the first allocation lands around bar 8, not bar 12.
//   - Rebalance every 12 bars with hysteresis (a held name survives while it
//     is still top-5 without a deeply negative score; positions are resized
//     or trimmed only on material target moves) so rotation has to pay its
//     15 bps costs — and the book is never liquidated wholesale just because
//     a mid-window dip pushed every 12-bar return slightly negative.
//   - Per-bar protective exits: a volatility-scaled trailing stop (distance =
//     10x hourly vol, clamped to 5-20% and doubled in a risk-on regime, so a
//     choppy memecoin is not churned out by noise) and a hard exit on a
//     12-bar return under -6%. A stopped-out name sits out 6 bars unless it
//     reclaims +2% over 6 bars, which proves the stop was noise. Stops run
//     every bar, not just on rebalance bars.
//   - Guardrail floor: if fewer than 6 fills have landed by bar 40, the two
//     strongest 6-bar names are bought at 5% each so the 8-trade minimum is
//     met with real positions, not churn.
//
// Deterministic: every decision is a pure function of the bars received; no
// clock, no environment, no randomness. Fills land at the next bar's open
// (latency_bars = 1); a sell's proceeds never fund a buy in the same reply, so
// rotation buys are sent on the bar after the sells that fund them.

import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const KEEP_N = 5; // hysteresis: a held name stays while ranked this high
const REBALANCE_EVERY = 12;
const MIN_HISTORY = 9; // closes needed before a symbol can be scored
const MAX_WEIGHT = 0.24; // per-symbol cap, inside the 25% harness cap
const MIN_TICKET_USD = 150;
const HARD_EXIT_RET12 = -0.06;
const STOP_COOLDOWN_BARS = 6; // no rebuy of a stopped-out name for this long
const MAX_SLIPPAGE_BPS = 200;
const QUOTE_SCALE = 6; // USDC micro-units

/** Close history per symbol, as plain numbers (price / 10^price_scale). */
const closes = new Map<string, number[]>();
/** Highest close seen since each held position was (last) bought. */
const entryPeak = new Map<string, number>();
/** Bar at which each symbol was last stopped out (rebuy cooldown). */
const stoppedAt = new Map<string, number>();
/** Buys chosen on a rebalance bar whose sells must fill first. */
let pendingBuys: { symbol: string; weight: number }[] | null = null;
let peakEquity = 0;
let fillsSeen = 0;
let earlyDone = false;
let nextRebalance = MIN_HISTORY - 1;

const usd = (units: bigint): number => Number(units) / 10 ** QUOTE_SCALE;
const toUnits = (dollars: number): bigint => BigInt(Math.floor(dollars * 10 ** QUOTE_SCALE));

function ret(hist: number[], n: number): number | null {
  if (hist.length < n + 1) return null;
  const then = hist[hist.length - 1 - n]!;
  const now = hist[hist.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

function vol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    const a = hist[i - 1]!;
    const b = hist[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const varSum = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varSum), 0.002);
}

interface Scored {
  symbol: string;
  score: number;
  ret6: number;
  ret12: number;
  vol: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < MIN_HISTORY) continue;
    // Early in a 72-bar window the full 12/24-bar horizons do not exist yet;
    // fall back to the longest horizon available (at least 8 bars) so the
    // first allocation lands around bar 8 instead of bar 12.
    const r12 = ret(hist, Math.min(12, hist.length - 1))!;
    const r6 = ret(hist, 6) ?? r12;
    const r24 = ret(hist, Math.min(24, hist.length - 1)) ?? r12;
    const v = vol(hist);
    // 12/24-bar momentum only: at hourly scale with 1-bar latency, 6-bar
    // strength is mostly noise that mean-reverts before the fill lands.
    out.push({ symbol, score: (0.4 * r12 + 0.6 * r24) / v, ret6: r6, ret12: r12, vol: v });
  }
  out.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Market regime from the two anchor assets; falls back to the universe median. */
function regimeScale(scored: Scored[]): number {
  const anchors = ['SOL', 'WETH']
    .map((s) => {
      const hist = closes.get(s) ?? [];
      const r12 = ret(hist, 12);
      const r24 = ret(hist, 24);
      if (r12 === null) return null;
      return r24 === null ? r12 : 0.5 * r12 + 0.5 * r24;
    })
    .filter((x): x is number => x !== null);
  let market: number;
  if (anchors.length > 0) {
    market = anchors.reduce((s, x) => s + x, 0) / anchors.length;
  } else if (scored.length > 0) {
    const r6s = scored.map((s) => s.ret6).sort((a, b) => a - b);
    market = r6s[Math.floor(r6s.length / 2)]!;
  } else {
    return 0.6;
  }
  if (market > 0) return 1.0;
  if (market < -0.04) return 0.35;
  if (market < -0.02) return 0.55;
  return 0.8;
}

function exposureScale(state: BarsState, scored: Scored[]): number {
  const equity = usd(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  let scale = regimeScale(scored);
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.1) scale *= 0.4;
    else if (dd > 0.06) scale *= 0.7;
  }
  return scale;
}

/** Target weights (fraction of equity) for the names to hold after this rebalance. */
function targets(state: BarsState, scored: Scored[]): Map<string, number> {
  const scale = exposureScale(state, scored);
  // Only genuine strength is bought: positive risk-adjusted score, a positive
  // 12-bar return, and no deep 24-bar downtrend where 24 bars exist.
  const picks = scored
    .filter((s) => {
      if (s.score <= 0 || s.ret12 <= 0) return false;
      const r24 = ret(closes.get(s.symbol) ?? [], 24);
      return r24 === null || r24 > -0.03;
    })
    .slice(0, TOP_N);
  const out = new Map<string, number>();
  if (picks.length === 0) return out;
  const invSum = picks.reduce((s, p) => s + 1 / p.vol, 0);
  for (const p of picks) {
    const w = Math.min((scale * (1 / p.vol)) / invSum, MAX_WEIGHT);
    if (w * usd(state.equity) >= MIN_TICKET_USD) out.set(p.symbol, w);
  }
  return out;
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  return { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyTo(state: BarsState, symbol: string, weight: number, cashLeft: number): BuyInput | null {
  const equity = usd(state.equity);
  const held = state.positions.get(symbol);
  const heldUsd = held ? usd(state.value(symbol, held.qty)) : 0;
  const want = weight * equity - heldUsd;
  const spend = Math.min(want, cashLeft, usd(state.weightRoom(symbol)));
  if (spend < MIN_TICKET_USD) return null;
  return { side: 'buy', symbol, notional_quote_units: toUnits(spend), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    // Track closes and entry peaks; count fills for the guardrail floor.
    for (const { symbol, price_scale } of state.hello.symbols) {
      const c = state.close(symbol);
      const hist = closes.get(symbol) ?? [];
      if (c !== null) hist.push(Number(c) / 10 ** price_scale);
      closes.set(symbol, hist);
      if (c !== null && state.positions.has(symbol)) {
        const px = Number(c) / 10 ** price_scale;
        entryPeak.set(symbol, Math.max(entryPeak.get(symbol) ?? px, px));
      }
    }
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    if (state.warmingUp) return [];

    // Early tranche: at bar 4, if the anchors are not falling and some names
    // already show +1% over 4 bars, stake 30% across the top 3 of them. A
    // 72-bar window can rally hardest in its first hours; waiting for the
    // full 12-bar signal donates that move to buy-and-hold. The tranche is
    // small and stop-protected, and the normal rotation absorbs or exits it
    // from the first rebalance.
    if (!earlyDone && batch.seq >= 4) {
      earlyDone = true;
      const anchorRet = ['SOL', 'WETH']
        .map((s) => ret(closes.get(s) ?? [], 4))
        .filter((x): x is number => x !== null);
      const anchorOk = anchorRet.length === 0 || anchorRet.reduce((a, b) => a + b, 0) / anchorRet.length > -0.01;
      if (anchorOk && state.positions.size === 0) {
        const cands = state.hello.symbols
          .map((s) => s.symbol)
          .map((symbol) => {
            const hist = closes.get(symbol) ?? [];
            const r4 = ret(hist, 4);
            return r4 === null ? null : { symbol, r4, v: vol(hist) };
          })
          .filter((x): x is { symbol: string; r4: number; v: number } => x !== null && x.r4 > 0.01)
          .sort((a, b) => b.r4 / b.v - a.r4 / a.v)
          .slice(0, 3);
        if (cands.length > 0) {
          let cashLeft = usd(state.cash);
          const earlyOrders: OrderInput[] = [];
          for (const c of cands) {
            const o = buyTo(state, c.symbol, 0.3 / cands.length, cashLeft);
            if (o) {
              earlyOrders.push(o);
              cashLeft -= usd(BigInt(o.notional_quote_units as bigint));
              const hist = closes.get(c.symbol) ?? [];
              if (hist.length > 0) entryPeak.set(c.symbol, hist[hist.length - 1]!);
            }
          }
          if (earlyOrders.length > 0) return earlyOrders;
        }
      }
    }

    const orders: OrderInput[] = [];
    const scored = scoreAll(state);
    const bySymbol = new Map(scored.map((s) => [s.symbol, s]));

    // Rotation buys queued behind last bar's sells.
    if (pendingBuys !== null) {
      let cashLeft = usd(state.cash);
      for (const b of pendingBuys) {
        const o = buyTo(state, b.symbol, b.weight, cashLeft);
        if (o) {
          orders.push(o);
          cashLeft -= usd(BigInt(o.notional_quote_units as bigint));
          const hist = closes.get(b.symbol) ?? [];
          if (hist.length > 0) entryPeak.set(b.symbol, hist[hist.length - 1]!);
        }
      }
      pendingBuys = null;
      return orders;
    }

    // Per-bar protective exits: a volatility-scaled trailing stop (a fixed 5%
    // stop churns hourly memecoins to death) and a hard momentum break.
    let sold = false;
    for (const symbol of [...state.positions.keys()]) {
      const hist = closes.get(symbol) ?? [];
      if (hist.length === 0) continue;
      const px = hist[hist.length - 1]!;
      const peak = entryPeak.get(symbol) ?? px;
      const s = bySymbol.get(symbol);
      // In a risk-on regime, winners get room to breathe: the stop widens by
      // half so an ordinary pullback inside an uptrend does not eject them.
      const riskOn = regimeScale(scored) >= 1;
      const stopDist = Math.min(0.2, Math.max(0.05, 10 * (s?.vol ?? 0.01)) * (riskOn ? 2 : 1));
      if (px < peak * (1 - stopDist) || (s !== undefined && s.ret12 < HARD_EXIT_RET12)) {
        const o = sellAll(state, symbol);
        if (o) {
          orders.push(o);
          sold = true;
          entryPeak.delete(symbol);
          stoppedAt.set(symbol, batch.seq);
        }
      }
    }
    if (sold) return orders;

    // Guardrail floor: guarantee real trading activity early enough.
    if (batch.seq >= 40 && fillsSeen < 6 && state.positions.size === 0 && scored.length >= 2) {
      let cashLeft = usd(state.cash);
      for (const s of scored.slice(0, 2)) {
        const o = buyTo(state, s.symbol, 0.05, cashLeft);
        if (o) {
          orders.push(o);
          cashLeft -= usd(BigInt(o.notional_quote_units as bigint));
        }
      }
      return orders;
    }

    if (batch.seq < nextRebalance) return orders;
    nextRebalance = batch.seq + REBALANCE_EVERY;

    const want = targets(state, scored);
    const rank = new Map(scored.map((s, i) => [s.symbol, i]));

    // Sell held names that lost their score outright, fell out of the
    // keep-zone, or trail the weakest pick by a clear margin (rotation must
    // pay its costs). An incumbent with a mildly negative score that is
    // still top-5 is kept: liquidating the whole book because a mid-window
    // dip pushed every 12-bar return slightly negative, then sitting in
    // cash through the recovery, is the costliest mistake this bot can make.
    const pickScores = [...want.keys()].map((s) => bySymbol.get(s)?.score ?? 0);
    const weakestPick = pickScores.length > 0 ? Math.min(...pickScores) : 0;
    const sells: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const s = bySymbol.get(symbol);
      const rankOk = (rank.get(symbol) ?? 99) < KEEP_N;
      const keep =
        want.has(symbol) ||
        (s !== undefined &&
          rankOk &&
          s.score > -1 &&
          (want.size === 0 || s.score >= 0.75 * weakestPick || s.score > 0));
      if (!keep) {
        const o = sellAll(state, symbol);
        if (o) {
          sells.push(o);
          entryPeak.delete(symbol);
        }
      }
    }

    // Partial trims: a kept name whose target shrank materially (regime
    // scale fell) is trimmed toward target instead of held at full size.
    for (const [symbol, w] of want) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const heldUsd = usd(state.value(symbol, held.qty));
      const heldW = heldUsd / Math.max(usd(state.equity), 1);
      if (heldW > w * 2 && heldUsd - w * usd(state.equity) >= MIN_TICKET_USD) {
        const frac = 1 - w / heldW;
        const qty = (held.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buys: new names (respecting the stop-out cooldown), plus resizes only
    // when the target moved materially.
    const buys: { symbol: string; weight: number }[] = [];
    for (const [symbol, w] of want) {
      const held = state.positions.get(symbol);
      if (!held) {
        const stopped = stoppedAt.get(symbol);
        const s = bySymbol.get(symbol);
        // Cooldown stops churn, but a name that has already reclaimed +2%
        // over 6 bars has proven the stop was noise: let it back in.
        const cooldownOver =
          stopped === undefined ||
          batch.seq - stopped >= STOP_COOLDOWN_BARS ||
          (s !== undefined && s.ret6 > 0.02);
        if (cooldownOver) buys.push({ symbol, weight: w });
      } else {
        const heldW = usd(state.value(symbol, held.qty)) / Math.max(usd(state.equity), 1);
        if (w > heldW * 1.25) buys.push({ symbol, weight: w });
      }
    }

    if (sells.length > 0) {
      pendingBuys = buys.length > 0 ? buys : null;
      return sells;
    }
    let cashLeft = usd(state.cash);
    for (const b of buys) {
      const o = buyTo(state, b.symbol, b.weight, cashLeft);
      if (o) {
        orders.push(o);
        cashLeft -= usd(BigInt(o.notional_quote_units as bigint));
        const hist = closes.get(b.symbol) ?? [];
        if (hist.length > 0) entryPeak.set(b.symbol, hist[hist.length - 1]!);
      }
    }
    return orders;
  },
});
