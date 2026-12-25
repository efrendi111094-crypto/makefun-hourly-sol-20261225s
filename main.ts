// Hourly bars bot: regime-gated momentum rotation across the listed symbols.
// Final window is 72 forward hourly bars; guardrails need >= 8 trades and
// drawdown <= 25%, and a paid place needs beating buy-and-hold. In a falling
// market cash beats holding, in a rising one concentrated winners beat an
// equal-weight hold -- so exposure follows the trend, never fights it.
import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, BarsState, OrderInput } from './vendor/makefun-bars.ts';

const MAX_WEIGHT = 0.185; // under the 25% per-symbol cap, room to be wrong
const STOP_LOSS = -0.03;
const TRAIL_GIVEBACK = 0.028;
const ENTRY_EVERY = 6; // bars between entry checks: fees punish churn
const PROBE_FROM_SEQ = 34; // ensure the 8-trade guardrail even in a downtrend
const PROBE_WEIGHT = 0.04;
const MAX_PROBE_ROUNDS = 2; // 2 rounds x 2 symbols x buy+sell = 8 trades

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
}

const series = new Map<string, Series>();
const entryPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
const entrySeq = new Map<string, number>();
const probeSymbols = new Set<string>();
let fillsSeen = 0;
let consecutiveStops = 0;
let pauseUntilSeq = -1;
let probeRounds = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function ingest(state: BarsState, batch: Batch): void {
  fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    let s = series.get(bar.symbol);
    if (!s) {
      s = { closes: [], emaFast: close, emaSlow: close };
      series.set(bar.symbol, s);
    }
    s.closes.push(close);
    if (s.closes.length > 96) s.closes.shift();
    s.emaFast += (close - s.emaFast) * (2 / 7); // ~6h EMA
    s.emaSlow += (close - s.emaSlow) * (2 / 19); // ~18h EMA
  }
}

function ret(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return 0;
  const past = s.closes[n - 1 - bars];
  return past > 0 ? s.closes[n - 1] / past - 1 : 0;
}

function volatility(s: Series): number {
  const n = s.closes.length;
  if (n < 8) return 0.01;
  let sum = 0;
  let count = 0;
  for (let i = Math.max(1, n - 24); i < n; i++) {
    const r = Math.abs(s.closes[i] / s.closes[i - 1] - 1);
    sum += r;
    count += 1;
  }
  return Math.max(0.0015, sum / Math.max(1, count));
}

interface Ranked { symbol: string; score: number; trendUp: boolean }

function ranking(state: BarsState): Ranked[] {
  const out: Ranked[] = [];
  for (const symbol of state.symbols.keys()) {
    const s = series.get(symbol);
    if (!s || s.closes.length < 10) continue;
    const vol = volatility(s);
    // Risk-adjusted momentum: 12h and 24h moves, penalised by chop.
    const score = (ret(s, 12) * 0.65 + ret(s, 24) * 0.35) / (vol * 6);
    // Strict regime: a bounce inside a downtrend is not a trend. Dev-window
    // lesson: loose gates bought every dead-cat bounce and bled fees.
    const last = s.closes[s.closes.length - 1];
    const trendUp =
      s.emaFast > s.emaSlow * 1.004 &&
      ret(s, 6) > 0 &&
      ret(s, 12) > 0.01 &&
      ret(s, 24) > 0.015 &&
      last > s.emaSlow * 1.01;
    out.push({ symbol, score, trendUp });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return;
  orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
  entryPrice.delete(symbol);
  peakPrice.delete(symbol);
  entrySeq.delete(symbol);
  probeSymbols.delete(symbol);
}

function exits(state: BarsState, batch: Batch, ranked: Ranked[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const rankOf = new Map(ranked.map((r, i) => [r.symbol, i]));
  for (const symbol of [...state.positions.keys()]) {
    const price = priceOf(state, symbol);
    const s = series.get(symbol);
    if (price === null || !s) continue;
    if (!entryPrice.has(symbol)) {
      entryPrice.set(symbol, price);
      peakPrice.set(symbol, price);
      entrySeq.set(symbol, batch.seq);
    }
    const entry = entryPrice.get(symbol) as number;
    const peak = Math.max(peakPrice.get(symbol) ?? price, price);
    peakPrice.set(symbol, peak);
    const gain = price / entry - 1;
    const fromPeak = price / peak - 1;
    const held = batch.seq - (entrySeq.get(symbol) ?? batch.seq);
    const isProbe = probeSymbols.has(symbol);
    let reason = '';
    if (gain <= STOP_LOSS) reason = 'stop';
    else if (fromPeak <= -TRAIL_GIVEBACK && peak > entry * 1.02) reason = 'trail';
    else if (!isProbe && s.emaFast < s.emaSlow && held >= 2) reason = 'trend-break';
    else if (!isProbe && (rankOf.get(symbol) ?? 99) >= 5 && held >= 12) reason = 'rotated-out';
    else if (isProbe && held >= 6) reason = 'probe-done';
    if (!reason) continue;
    if (reason === 'stop') {
      consecutiveStops += 1;
      if (consecutiveStops >= 2) {
        pauseUntilSeq = batch.seq + 8;
        consecutiveStops = 0;
      }
    } else if (gain > 0) consecutiveStops = 0;
    sellAll(state, symbol, orders);
  }
  return orders;
}

function entries(state: BarsState, batch: Batch, ranked: Ranked[], orders: OrderInput[]): void {
  if (state.warmingUp) return;
  if (batch.seq < pauseUntilSeq) return;
  const equity = Number(state.equity);
  if (equity <= 0) return;
  const held = new Set(state.positions.keys());
  const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));
  const needProbes =
    batch.seq >= PROBE_FROM_SEQ && fillsSeen + orders.length < 8 && probeRounds < MAX_PROBE_ROUNDS;
  if (batch.seq % ENTRY_EVERY !== 0 && !needProbes) return;

  // Broad regime: several symbols trending AND the market bellwether (SOL,
  // when listed) not in a downtrend. Otherwise cash is the position.
  const upCount = ranked.filter((r) => r.trendUp).length;
  const sol = series.get('SOL');
  const bellwetherOk = sol === undefined || sol.emaFast >= sol.emaSlow * 0.999;
  const riskOn = upCount >= 3 && bellwetherOk;
  const targets = riskOn
    ? ranked.filter((r) => r.trendUp && r.score > 0.35).slice(0, 3)
    : needProbes
      ? ranked.slice(0, 2)
      : [];
  let probePlaced = false;

  for (const t of targets) {
    if (held.has(t.symbol) || selling.has(t.symbol)) continue;
    if (state.positions.size + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
    const weight = riskOn ? MAX_WEIGHT : PROBE_WEIGHT;
    let notional = BigInt(Math.floor(equity * weight));
    const room = state.weightRoom(t.symbol);
    if (notional > room) notional = room;
    if (notional > state.cash) notional = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (notional < minNotional * 2n) continue;
    const impact = state.impactBps(t.symbol, notional);
    if (impact !== null && impact > 60n) continue; // pool too thin for this size
    orders.push({ side: 'buy', symbol: t.symbol, notional_quote_units: notional, max_slippage_bps: 250 });
    const price = priceOf(state, t.symbol);
    if (price !== null) {
      entryPrice.set(t.symbol, price);
      peakPrice.set(t.symbol, price);
      entrySeq.set(t.symbol, batch.seq);
    }
    if (!riskOn) {
      probeSymbols.add(t.symbol);
      probePlaced = true;
    }
  }
  if (probePlaced) probeRounds += 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    ingest(state, batch);
    const ranked = ranking(state);
    const orders = exits(state, batch, ranked);
    entries(state, batch, ranked, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
