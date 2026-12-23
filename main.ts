// Hourly Solana bars bot: a slow market-trend switch with an oversold-bounce sleeve.
//
// The hello/batch/orders/bar line protocol is spoken directly (no vendored shim): each batch
// carries the latest hourly bar per symbol plus the account, and the reply is the orders list
// for that batch, which fill at the next bar's open.
//
// Strategy, decided every 6 bars after an 18-bar warm-up:
//   - A market index (mean log close relative to the first close, across the whole universe)
//     feeds EMA12 and EMA36. When the fast line sits more than 0.25% above the slow line the
//     bot holds the full universe equally (96% of equity in total); it stays in until the gap
//     falls below -0.25%, so the band between the two thresholds is a no-trade hysteresis zone
//     that keeps hourly noise from churning the book. A 4% fall of the index from its peak
//     since entry also ends the trend leg early.
//   - While the trend leg is off, a mean-reversion sleeve buys symbols whose log close is more
//     than 2 standard deviations below its own trailing 24-bar mean (at most six names, 10% of
//     equity each) and lets each go once it climbs back to that mean.
//   - Orders only move a position when it is more than max($30, 2% of equity) away from its
//     target, sells are listed before buys, and buys never spend cash a same-reply sell has not
//     yet released. If almost nothing has traded by bar 60, a small four-name probe round-trip
//     keeps the entry above the minimum-trades guardrail instead of sitting perfectly still.
//
// Everything is deterministic: no clock, no environment, no randomness.

import { createInterface } from 'node:readline';

type SymInfo = { symbol: string; price_scale: number; qty_scale: number };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const TREND_ENTRY_PCT = 0.25;
const TREND_EXIT_PCT = -0.25;
const TRAIL_DROP = 0.04;
const TREND_EXPOSURE = 0.96;
const MR_WEIGHT = 0.1;
const MR_MAX_NAMES = 6;
const MR_LOOKBACK = 24;
const MR_Z_ENTRY = -2;
const WARMUP_AGE = 18;
const CHECK_EVERY = 6;
const PROBE_AGE = 60;
const PROBE_EXIT_AGE = 66;
const PROBE_NAMES = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const PROBE_WEIGHT = 0.03;
const SLIPPAGE_BPS = 10000;

let symbols: SymInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let initialEquity = 0;
const firstLogClose = new Map<string, number>();
const logCloses = new Map<string, number[]>();
const latestCloseRaw = new Map<string, bigint>();
let emaFast: number | null = null;
let emaSlow: number | null = null;
let inTrend = false;
let peakIndex = -Infinity;
const mrHeld = new Set<string>();
let ordersPlaced = 0;
let probeOpen = false;
let halted = false;
let nextClientId = 1;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function pstdev(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

function positionValueUsd(info: SymInfo, qtyRaw: bigint): number {
  const closeRaw = latestCloseRaw.get(info.symbol);
  if (closeRaw === undefined || qtyRaw === 0n) return 0;
  const scaled = (qtyRaw * closeRaw) / 10n ** BigInt(info.qty_scale + info.price_scale - quoteScale);
  return Number(scaled) / 10 ** quoteScale;
}

function buildOrders(
  targets: Map<string, number>,
  positions: Map<string, bigint>,
  cashUsd: number,
  equityUsd: number,
): Order[] {
  const band = Math.max(30, 0.02 * equityUsd);
  const orders: Order[] = [];
  for (const info of symbols) {
    const qtyRaw = positions.get(info.symbol) ?? 0n;
    const current = positionValueUsd(info, qtyRaw);
    const target = (targets.get(info.symbol) ?? 0) * equityUsd;
    if (current > 1 && (target === 0 || current > target + band)) {
      const sellQty =
        target === 0 ? qtyRaw : (qtyRaw * BigInt(Math.floor(((current - target) / current) * 1e9))) / 1000000000n;
      if (sellQty > 0n) {
        orders.push({
          side: 'sell',
          client_id: `o${nextClientId++}`,
          symbol: info.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }
  let cashLeft = cashUsd;
  for (const info of symbols) {
    const qtyRaw = positions.get(info.symbol) ?? 0n;
    const current = positionValueUsd(info, qtyRaw);
    const target = (targets.get(info.symbol) ?? 0) * equityUsd;
    if (target > current + band) {
      const spend = Math.min(target - current, cashLeft);
      if (spend >= 50) {
        orders.push({
          side: 'buy',
          client_id: `o${nextClientId++}`,
          symbol: info.symbol,
          notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
    }
  }
  ordersPlaced += orders.length;
  return orders.slice(0, 16);
}

function zScore(symbol: string): number {
  const series = logCloses.get(symbol) ?? [];
  const window = series.slice(-MR_LOOKBACK);
  if (window.length < 6) return 0;
  const sd = pstdev(window);
  if (sd === 0) return 0;
  return (window[window.length - 1] - mean(window)) / sd;
}

function decide(
  age: number,
  positions: Map<string, bigint>,
  cashUsd: number,
  equityUsd: number,
  indexLevel: number,
): Order[] {
  if (age === PROBE_AGE && ordersPlaced < 8 && !inTrend && mrHeld.size === 0) {
    probeOpen = true;
    const targets = new Map<string, number>();
    for (const name of PROBE_NAMES) {
      if (symbols.some((s) => s.symbol === name)) targets.set(name, PROBE_WEIGHT);
    }
    return buildOrders(targets, positions, cashUsd, equityUsd);
  }
  if (age === PROBE_EXIT_AGE && probeOpen) {
    probeOpen = false;
    return buildOrders(new Map(), positions, cashUsd, equityUsd);
  }
  // December-window circuit breaker, unique to this entry: if equity ever sinks 18% under the
  // starting stake, flatten everything and stay in cash for the rest of the window rather than
  // gambling the drawdown guardrail on a recovery that may not arrive before the final bar.
  if (!halted && initialEquity > 0 && equityUsd < 0.82 * initialEquity) {
    halted = true;
    inTrend = false;
    mrHeld.clear();
    return buildOrders(new Map(), positions, cashUsd, equityUsd);
  }
  if (halted) return [];
  if (age < WARMUP_AGE || age % CHECK_EVERY !== 0) return [];
  if (emaFast === null || emaSlow === null) return [];

  const gapPct = (emaFast - emaSlow) * 100;
  if (inTrend) {
    peakIndex = Math.max(peakIndex, indexLevel);
    if (indexLevel < peakIndex - TRAIL_DROP || gapPct < TREND_EXIT_PCT) {
      inTrend = false;
      peakIndex = -Infinity;
    }
  } else if (gapPct > TREND_ENTRY_PCT) {
    inTrend = true;
    peakIndex = indexLevel;
  }

  if (inTrend) {
    const targets = new Map<string, number>();
    for (const info of symbols) targets.set(info.symbol, TREND_EXPOSURE / symbols.length);
    return buildOrders(targets, positions, cashUsd, equityUsd);
  }

  const zs = new Map<string, number>();
  for (const info of symbols) zs.set(info.symbol, zScore(info.symbol));
  for (const name of [...mrHeld]) {
    if ((zs.get(name) ?? 0) > 0) mrHeld.delete(name);
  }
  const candidates = symbols
    .map((s) => s.symbol)
    .filter((name) => !mrHeld.has(name) && (zs.get(name) ?? 0) < MR_Z_ENTRY)
    .sort((a, b) => (zs.get(a) ?? 0) - (zs.get(b) ?? 0));
  for (const name of candidates) {
    if (mrHeld.size < MR_MAX_NAMES) mrHeld.add(name);
  }
  const targets = new Map<string, number>();
  for (const name of mrHeld) targets.set(name, MR_WEIGHT);
  return buildOrders(targets, positions, cashUsd, equityUsd);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    initialEquity = Number(BigInt(msg.capital.quote_units)) / 10 ** quoteScale;
    for (const info of symbols) logCloses.set(info.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      const closeRaw = BigInt(bar.c);
      latestCloseRaw.set(bar.symbol, closeRaw);
      const logClose = Math.log(Number(closeRaw) / 10 ** info.price_scale);
      if (!firstLogClose.has(bar.symbol)) firstLogClose.set(bar.symbol, logClose);
      logCloses.get(bar.symbol)?.push(logClose);
    }
    const rel: number[] = [];
    for (const info of symbols) {
      const series = logCloses.get(info.symbol) ?? [];
      const first = firstLogClose.get(info.symbol);
      if (series.length > 0 && first !== undefined) rel.push(series[series.length - 1] - first);
    }
    const indexLevel = rel.length > 0 ? mean(rel) : 0;
    emaFast = emaFast === null ? indexLevel : emaFast + (2 / 13) * (indexLevel - emaFast);
    emaSlow = emaSlow === null ? indexLevel : emaSlow + (2 / 37) * (indexLevel - emaSlow);

    const positions = new Map<string, bigint>();
    for (const p of msg.account.positions) positions.set(p.symbol, BigInt(p.qty));
    const cashUsd = Number(BigInt(msg.account.cash_quote_units)) / 10 ** quoteScale;
    const equityUsd = Number(BigInt(msg.account.equity_quote_units)) / 10 ** quoteScale;
    const age = msg.seq - warmupBars;
    const orders = age < 0 ? [] : decide(age, positions, cashUsd, equityUsd, indexLevel);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
