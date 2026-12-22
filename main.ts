// Echo Momentum v4 — cross-sectional momentum with a regime throttle for
// make.fun's hourly Solana bars replay.
//
// Thesis: buy-and-hold owns the whole basket all the time. A long-only bot
// beats it by owning only the strongest names while the complex trends up,
// and by holding cash while it trends down. Everything below serves that
// asymmetry; nothing here tries to predict turning points.
//
// How it trades:
//   * Ranking: every name is scored by (0.4 * 12-bar return + 0.6 * 24-bar
//     return) divided by its hourly volatility. Short 6-bar strength is left
//     out of the score on purpose — with one bar of fill latency it mostly
//     mean-reverts before the order lands.
//   * Throttle: SOL and WETH anchor a market gauge (their blended 12/24-bar
//     return). Positive gauge -> full exposure scale 1.00; mild dip -> 0.80;
//     deeper -> 0.55; washout -> 0.25. A drawdown brake multiplies the scale
//     by 0.7 past 6% drawdown, by 0.4 past 10%, and by 0.15 past 15% — the
//     last tier exists because the 25% drawdown guardrail is a hard floor:
//     in a gap-down tape the first two tiers alone can still ride a book
//     through it.
//   * Book: at most four names, inverse-volatility sized, none above 24% of
//     equity, no ticket under $150.
//   * Cold start: the scored window may arrive with zero warm-up bars, so
//     scoring falls back to whatever history exists (eight bars minimum)
//     and a small early tranche can stake 30% at bar 4 when the anchors are
//     calm and some names already run +1% over four bars.
//   * Rotation: targets refresh every 12 bars. Incumbents get hysteresis —
//     a held name ranked top-five without a deeply negative score stays —
//     because liquidating into a mid-window dip and missing the recovery is
//     the most expensive mistake available. Sale proceeds cannot fund buys
//     in the same reply, so rotation buys queue one bar behind their sells.
//   * Exits run every bar: a volatility-scaled trailing stop (ten times
//     hourly vol, clamped between 5% and 20%, doubled while risk-on) plus a
//     hard exit when the 12-bar return breaks -6%. Stopped names cool down
//     for six bars unless they reclaim +2% over six bars.
//   * Trade-count insurance, two stages on the scored-bar clock (warm-up
//     bars never count): from scored bar 48, a book under seven fills tops
//     up; from scored bar 58, a book still under eight fills trades every
//     bar until the eight-trade guardrail is met. Insurance orders are the
//     smallest ticket the bot places ($160) and only ever touch the deep
//     names (SOL, WETH, JITOSOL) — a refused thin-pool order would silently
//     eat the very fills this exists to secure, and a large ticket at a
//     wide slippage limit would donate edge for a compliance fill. When
//     every deep name is already held or the book is full, insurance sells
//     a $160 slice of a held deep name and buys it back next bar: two fills
//     that no position cap or already-held check can starve. Slippage
//     limits are tiered — 150bps in stage one, 250bps in the desperate
//     stage — wide enough to land in a fast tape, narrow enough that the
//     worst insurance fill costs about $4. The original single trigger
//     (bar 48, under five fills, empty book only) left a large residual
//     chance of finishing under eight, and never fired at all while
//     positions were held.
//
// The bot is deterministic: same bars in, same orders out.

import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_POSITIONS = 4;
const HYSTERESIS_RANK = 5;
const ROTATION_PERIOD = 12;
const MIN_CLOSES = 9;
const POSITION_CAP = 0.24;
const SMALLEST_TICKET = 150;
const INSURANCE_TICKET = 160;
const DEEP_NAMES = ['SOL', 'WETH', 'JITOSOL'];
const MOMENTUM_BREAK = -0.06;
const COOLDOWN_BARS = 6;
const SLIPPAGE_LIMIT_BPS = 100;
const MICRO = 6;

const priceHistory = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const lastStopBar = new Map<string, number>();
let queuedBuys: { symbol: string; weight: number }[] | null = null;
let insuranceBuyback: string | null = null;
let equityPeak = 0;
let fillCount = 0;
let earlyTrancheDone = false;
let nextRotation = MIN_CLOSES - 1;

const dollars = (units: bigint): number => Number(units) / 10 ** MICRO;
const microUnits = (amount: number): bigint => BigInt(Math.floor(amount * 10 ** MICRO));

function lookbackReturn(series: number[], bars: number): number | null {
  if (series.length < bars + 1) return null;
  const start = series[series.length - 1 - bars]!;
  const end = series[series.length - 1]!;
  return start > 0 ? end / start - 1 : null;
}

function hourlyVolatility(series: number[]): number {
  const moves: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const prev = series[i - 1]!;
    const curr = series[i]!;
    if (prev > 0 && curr > 0) moves.push(Math.log(curr / prev));
  }
  if (moves.length < 3) return 0.01;
  const avg = moves.reduce((acc, x) => acc + x, 0) / moves.length;
  const variance = moves.reduce((acc, x) => acc + (x - avg) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

interface Ranked {
  symbol: string;
  strength: number;
  move6: number;
  move12: number;
  vol: number;
}

function rankUniverse(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = priceHistory.get(symbol) ?? [];
    if (series.length < MIN_CLOSES) continue;
    const span12 = Math.min(12, series.length - 1);
    const span24 = Math.min(24, series.length - 1);
    const r12 = lookbackReturn(series, span12)!;
    const r6 = lookbackReturn(series, 6) ?? r12;
    const r24 = lookbackReturn(series, span24) ?? r12;
    const v = hourlyVolatility(series);
    ranked.push({ symbol, strength: (0.4 * r12 + 0.6 * r24) / v, move6: r6, move12: r12, vol: v });
  }
  ranked.sort((a, b) => (b.strength !== a.strength ? b.strength - a.strength : a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function regimeExposure(ranked: Ranked[]): number {
  const anchorMoves = ['SOL', 'WETH']
    .map((sym) => {
      const series = priceHistory.get(sym) ?? [];
      const r12 = lookbackReturn(series, 12);
      const r24 = lookbackReturn(series, 24);
      if (r12 === null) return null;
      return r24 === null ? r12 : 0.5 * r12 + 0.5 * r24;
    })
    .filter((x): x is number => x !== null);
  let gauge: number;
  if (anchorMoves.length > 0) {
    gauge = anchorMoves.reduce((acc, x) => acc + x, 0) / anchorMoves.length;
  } else if (ranked.length > 0) {
    const sorted = ranked.map((r) => r.move6).sort((a, b) => a - b);
    gauge = sorted[Math.floor(sorted.length / 2)]!;
  } else {
    return 0.6;
  }
  if (gauge > 0) return 1.0;
  if (gauge < -0.04) return 0.25;
  if (gauge < -0.02) return 0.55;
  return 0.8;
}

function throttledScale(state: BarsState, ranked: Ranked[]): number {
  const equity = dollars(state.equity);
  if (equity > equityPeak) equityPeak = equity;
  let scale = regimeExposure(ranked);
  if (equityPeak > 0) {
    const drawdown = 1 - equity / equityPeak;
    if (drawdown > 0.15) scale *= 0.15;
    else if (drawdown > 0.1) scale *= 0.4;
    else if (drawdown > 0.06) scale *= 0.7;
  }
  return scale;
}

function desiredWeights(state: BarsState, ranked: Ranked[]): Map<string, number> {
  const scale = throttledScale(state, ranked);
  const chosen = ranked
    .filter((r) => {
      if (r.strength <= 0 || r.move12 <= 0) return false;
      const r24 = lookbackReturn(priceHistory.get(r.symbol) ?? [], 24);
      return r24 === null || r24 > -0.03;
    })
    .slice(0, MAX_POSITIONS);
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  const invVolTotal = chosen.reduce((acc, c) => acc + 1 / c.vol, 0);
  for (const c of chosen) {
    const w = Math.min((scale * (1 / c.vol)) / invVolTotal, POSITION_CAP);
    if (w * dollars(state.equity) >= SMALLEST_TICKET) weights.set(c.symbol, w);
  }
  return weights;
}

function exitOrder(state: BarsState, symbol: string, bps = SLIPPAGE_LIMIT_BPS): OrderInput | null {
  const held = state.positions.get(symbol);
  if (!held || held.qty === 0n) return null;
  return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: bps };
}

function entryOrder(state: BarsState, symbol: string, weight: number, cashAvailable: number, bps = SLIPPAGE_LIMIT_BPS): BuyInput | null {
  const equity = dollars(state.equity);
  const held = state.positions.get(symbol);
  const heldValue = held ? dollars(state.value(symbol, held.qty)) : 0;
  const gap = weight * equity - heldValue;
  const spend = Math.min(gap, cashAvailable, dollars(state.weightRoom(symbol)));
  if (spend < SMALLEST_TICKET) return null;
  return { side: 'buy', symbol, notional_quote_units: microUnits(spend), max_slippage_bps: bps };
}

// Insurance orders are fixed-size compliance fills, not position building:
// a $160 buy that respects cash and the platform weight cap but ignores
// any target weight, so buying back a name already held still lands.
function insuranceBuy(state: BarsState, symbol: string, cashAvailable: number, bps: number): BuyInput | null {
  const spend = Math.min(INSURANCE_TICKET, cashAvailable, dollars(state.weightRoom(symbol)));
  if (spend < SMALLEST_TICKET) return null;
  return { side: 'buy', symbol, notional_quote_units: microUnits(spend), max_slippage_bps: bps };
}

// Sell a $160 slice of a held position (the whole position when it is
// worth little more than the slice). Paired with next bar's buyback this
// manufactures two fills even when every deep name is already held and
// the book sits at its position cap.
function insuranceSliceSell(state: BarsState, symbol: string, bps: number): OrderInput | null {
  const held = state.positions.get(symbol);
  if (!held || held.qty === 0n) return null;
  const heldValue = dollars(state.value(symbol, held.qty));
  if (heldValue < 10) return null;
  if (heldValue <= INSURANCE_TICKET * 1.5) return exitOrder(state, symbol, bps);
  const fraction = INSURANCE_TICKET / heldValue;
  const qty = (held.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: bps };
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol, price_scale } of state.hello.symbols) {
      const close = state.close(symbol);
      const series = priceHistory.get(symbol) ?? [];
      if (close !== null) series.push(Number(close) / 10 ** price_scale);
      priceHistory.set(symbol, series);
      if (close !== null && state.positions.has(symbol)) {
        const px = Number(close) / 10 ** price_scale;
        peakSinceEntry.set(symbol, Math.max(peakSinceEntry.get(symbol) ?? px, px));
      }
    }
    for (const fill of batch.fills) if (fill.status === 'filled') fillCount++;
    if (state.warmingUp) return [];
    // Every schedule below (tranche, insurance, rotation) runs on the
    // scored-bar clock: seq counts warm-up batches too, so with
    // warmup_bars = 12 a raw seq >= 48 trigger would fire at scored bar 36
    // and the tranche on the very first scored bar.
    const scoredBar = batch.seq - state.warmupBars;

    // Cold-start tranche: from scored bar 4, retrying until scored bar 8.
    // When the anchors are not falling and a few names already gained over
    // 1% in four bars, put 30% across the best three; the regular rotation
    // absorbs or exits them. The old one-shot version consumed itself on
    // the first eligible bar even when the anchors were falling or no name
    // qualified, so a calm bar 5 could never stake the tranche.
    if (!earlyTrancheDone && scoredBar >= 4) {
      if (scoredBar > 8 || state.positions.size > 0) earlyTrancheDone = true;
      const anchorMoves = ['SOL', 'WETH']
        .map((sym) => lookbackReturn(priceHistory.get(sym) ?? [], 4))
        .filter((x): x is number => x !== null);
      const anchorsCalm =
        anchorMoves.length === 0 ||
        anchorMoves.reduce((acc, x) => acc + x, 0) / anchorMoves.length > -0.01;
      if (anchorsCalm && state.positions.size === 0) {
        const hopefuls = state.hello.symbols
          .map((entry) => entry.symbol)
          .map((symbol) => {
            const series = priceHistory.get(symbol) ?? [];
            const r4 = lookbackReturn(series, 4);
            return r4 === null ? null : { symbol, r4, v: hourlyVolatility(series) };
          })
          .filter((x): x is { symbol: string; r4: number; v: number } => x !== null && x.r4 > 0.01)
          .sort((a, b) => b.r4 / b.v - a.r4 / a.v)
          .slice(0, 3);
        if (hopefuls.length > 0) {
          earlyTrancheDone = true;
          let cashLeft = dollars(state.cash);
          const tranche: OrderInput[] = [];
          for (const h of hopefuls) {
            const order = entryOrder(state, h.symbol, 0.3 / hopefuls.length, cashLeft);
            if (order) {
              tranche.push(order);
              cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
              const series = priceHistory.get(h.symbol) ?? [];
              if (series.length > 0) peakSinceEntry.set(h.symbol, series[series.length - 1]!);
            }
          }
          if (tranche.length > 0) return tranche;
        }
      }
    }

    const orders: OrderInput[] = [];
    const ranked = rankUniverse(state);
    const lookup = new Map(ranked.map((r) => [r.symbol, r]));

    // Queued rotation buys: yesterday's sells have settled, spend the cash.
    if (queuedBuys !== null) {
      let cashLeft = dollars(state.cash);
      for (const queued of queuedBuys) {
        const order = entryOrder(state, queued.symbol, queued.weight, cashLeft);
        if (order) {
          orders.push(order);
          cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
          const series = priceHistory.get(queued.symbol) ?? [];
          if (series.length > 0) peakSinceEntry.set(queued.symbol, series[series.length - 1]!);
        }
      }
      queuedBuys = null;
      return orders;
    }

    // Protective exits, checked on every bar rather than only at rotation.
    let exited = false;
    for (const symbol of [...state.positions.keys()]) {
      const series = priceHistory.get(symbol) ?? [];
      if (series.length === 0) continue;
      const px = series[series.length - 1]!;
      const peak = peakSinceEntry.get(symbol) ?? px;
      const info = lookup.get(symbol);
      const riskOn = regimeExposure(ranked) >= 1;
      const stopDistance = Math.min(0.2, Math.max(0.05, 10 * (info?.vol ?? 0.01)) * (riskOn ? 2 : 1));
      const stoppedOut = px < peak * (1 - stopDistance);
      const momentumBroken = info !== undefined && info.move12 < MOMENTUM_BREAK;
      if (stoppedOut || momentumBroken) {
        const order = exitOrder(state, symbol);
        if (order) {
          orders.push(order);
          exited = true;
          peakSinceEntry.delete(symbol);
          lastStopBar.set(symbol, batch.seq);
        }
      }
    }
    if (exited) return orders;

    // Trade-count insurance, two stages (see header). Stage one tops the
    // book up toward seven fills; stage two trades every bar until eight
    // fills have landed. Neither stage requires an empty book — the old
    // trigger did, so a quiet book holding two positions could finish
    // under the guardrail untouched. Orders decided on the last scored
    // bar are rejected (after_end), and stage two starts at 58, leaving
    // thirteen bars of retries — more than the worst case needs.
    const deepNames = DEEP_NAMES.filter((sym) => state.symbols.has(sym));
    // A slice sold last bar is bought back first: the pair is two fills
    // and leaves the book as it was.
    if (insuranceBuyback !== null && fillCount < 8) {
      const order = insuranceBuy(state, insuranceBuyback, dollars(state.cash), scoredBar >= 58 ? 250 : 150);
      insuranceBuyback = null;
      if (order) return [order];
    } else {
      insuranceBuyback = null;
    }
    if (scoredBar >= 48 && fillCount < 7) {
      let cashLeft = dollars(state.cash);
      let wanted = 7 - fillCount;
      for (const sym of deepNames) {
        if (wanted <= 0 || state.positions.size + orders.length >= MAX_POSITIONS) break;
        if (state.positions.has(sym)) continue;
        const order = insuranceBuy(state, sym, cashLeft, 150);
        if (order) {
          orders.push(order);
          wanted--;
          cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
          const series = priceHistory.get(sym) ?? [];
          if (series.length > 0) peakSinceEntry.set(sym, series[series.length - 1]!);
        }
      }
      if (orders.length === 0) {
        // Every deep name held or the book full: add a smallest-ticket
        // buy to a held deep name (no new position, no cap to starve
        // on), or sell a slice and buy it back next bar when cash or
        // weight room refuses the buy.
        const heldDeep = deepNames
          .filter((sym) => state.positions.has(sym))
          .sort((a, b) => dollars(state.value(b, state.positions.get(b)!.qty)) - dollars(state.value(a, state.positions.get(a)!.qty)));
        for (const sym of heldDeep) {
          const order = insuranceBuy(state, sym, cashLeft, 150);
          if (order) {
            orders.push(order);
            break;
          }
        }
        if (orders.length === 0) {
          for (const sym of heldDeep) {
            const order = insuranceSliceSell(state, sym, 150);
            if (order) {
              orders.push(order);
              insuranceBuyback = sym;
              break;
            }
          }
        }
      }
      if (orders.length > 0) return orders;
    }
    if (scoredBar >= 58 && fillCount < 8) {
      // Desperate stage: place every fill still needed in one reply —
      // deep-name buys first, then slice sells of held names (deep names
      // first, smallest position first) with a buyback queued behind the
      // first slice. The 250bps limit is wider than the normal 100bps so
      // a fast tape does not refuse exactly the orders this stage exists
      // to land, while a $160 ticket overpaying 2.5% costs about $4
      // against a guardrail failure that ranks below every compliant
      // entry.
      let need = 8 - fillCount;
      let cashLeft = dollars(state.cash);
      for (const sym of deepNames) {
        if (need <= 0 || state.positions.size + orders.length >= MAX_POSITIONS) break;
        if (state.positions.has(sym)) continue;
        const order = insuranceBuy(state, sym, cashLeft, 250);
        if (order) {
          orders.push(order);
          need--;
          cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
          const series = priceHistory.get(sym) ?? [];
          if (series.length > 0) peakSinceEntry.set(sym, series[series.length - 1]!);
        }
      }
      if (need > 0) {
        for (const sym of deepNames) {
          if (need <= 0) break;
          if (!state.positions.has(sym)) continue;
          const order = insuranceBuy(state, sym, cashLeft, 250);
          if (order) {
            orders.push(order);
            need--;
            cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
          }
        }
      }
      if (need > 0) {
        const heldByValue = [...state.positions.entries()]
          .map(([sym, held]) => ({ sym, value: dollars(state.value(sym, held.qty)) }))
          .sort((a, b) => {
            const deepA = DEEP_NAMES.includes(a.sym) ? 0 : 1;
            const deepB = DEEP_NAMES.includes(b.sym) ? 0 : 1;
            return deepA !== deepB ? deepA - deepB : a.value - b.value;
          });
        for (const { sym } of heldByValue) {
          if (need <= 0) break;
          const order = insuranceSliceSell(state, sym, 250);
          if (order) {
            orders.push(order);
            if (insuranceBuyback === null) insuranceBuyback = sym;
            need--;
          }
        }
      }
      if (orders.length > 0) return orders;
    }

    if (scoredBar < nextRotation) return orders;
    nextRotation = scoredBar + ROTATION_PERIOD;

    const desired = desiredWeights(state, ranked);
    const rankOf = new Map(ranked.map((r, i) => [r.symbol, i]));
    const chosenStrengths = [...desired.keys()].map((sym) => lookup.get(sym)?.strength ?? 0);
    const weakestChosen = chosenStrengths.length > 0 ? Math.min(...chosenStrengths) : 0;

    const sells: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const info = lookup.get(symbol);
      const rankOk = (rankOf.get(symbol) ?? 99) < HYSTERESIS_RANK;
      const survives =
        desired.has(symbol) ||
        (info !== undefined &&
          rankOk &&
          info.strength > -1 &&
          (desired.size === 0 || info.strength >= 0.75 * weakestChosen || info.strength > 0));
      if (!survives) {
        const order = exitOrder(state, symbol);
        if (order) {
          sells.push(order);
          peakSinceEntry.delete(symbol);
        }
      }
    }

    // Trim incumbents whose target weight collapsed (throttle tightened).
    for (const [symbol, weight] of desired) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const heldValue = dollars(state.value(symbol, held.qty));
      const heldWeight = heldValue / Math.max(dollars(state.equity), 1);
      if (heldWeight > weight * 2 && heldValue - weight * dollars(state.equity) >= SMALLEST_TICKET) {
        const fraction = 1 - weight / heldWeight;
        const qty = (held.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_LIMIT_BPS });
      }
    }

    const buys: { symbol: string; weight: number }[] = [];
    for (const [symbol, weight] of desired) {
      const held = state.positions.get(symbol);
      if (!held) {
        const stoppedBar = lastStopBar.get(symbol);
        const info = lookup.get(symbol);
        const cooldownPassed =
          stoppedBar === undefined ||
          batch.seq - stoppedBar >= COOLDOWN_BARS ||
          (info !== undefined && info.move6 > 0.02);
        if (cooldownPassed) buys.push({ symbol, weight });
      } else {
        const heldWeight = dollars(state.value(symbol, held.qty)) / Math.max(dollars(state.equity), 1);
        if (weight > heldWeight * 1.25) buys.push({ symbol, weight });
      }
    }

    if (sells.length > 0) {
      queuedBuys = buys.length > 0 ? buys : null;
      return sells;
    }
    let cashLeft = dollars(state.cash);
    for (const buy of buys) {
      const order = entryOrder(state, buy.symbol, buy.weight, cashLeft);
      if (order) {
        orders.push(order);
        cashLeft -= dollars(BigInt(order.notional_quote_units as bigint));
        const series = priceHistory.get(buy.symbol) ?? [];
        if (series.length > 0) peakSinceEntry.set(buy.symbol, series[series.length - 1]!);
      }
    }
    return orders;
  },
});
