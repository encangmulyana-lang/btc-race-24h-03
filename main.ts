// Trend Dip Ladder — BTC race 24h bot (btc-race-24h-20261201-1800).
//
// Buys dips in an uptrend, in $100 slices (max 8), and exits each slice
// FIFO: take profit +40 bps, stop -100 bps, time exit after 180 bars, or
// a trend break flattens everything. Long only, $1,000 paper, 1-minute
// cbBTC bars on the Orca Whirlpool, protocol agent-fun/bars-replay/v1.
//
// Self-contained: node:readline only, no dependencies, no network, no
// clock, no randomness — two runs on the same data give the same orders.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: "hello";
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

type Order =
  | {
      side: "buy";
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---------------------------------------------------------------- strategy knobs

const SYMBOL = "CBBTC";
const SLICE_USD = 100n; // one ladder slice, in USDC
const MAX_SLICES = 8; // at most 8 open slices ($800 deployed)
const DIP_BASE_BPS = 15n; // first slice needs a dip this deep vs trailing high
const DIP_STEP_BPS = 8n; // each further open slice needs 8 bps more dip
const TP_BPS = 120n; // take profit per slice
const STOP_BPS = 100n; // stop loss per slice
const HOLD_BARS = 180; // time exit: flatten a slice this old
const TREND_BARS = 240; // uptrend = close above the SMA over this many bars
// (a 60-bar average whipsaws on 1-minute noise and flattens lots early;
// 240 bars tracks the day's trend and only breaks on a real reversal)
const TRAIL_BARS = 120; // trailing high looks back this many closes
const HISTORY_MIN = 60; // bars of history before the first trade
const NO_NEW_AFTER = 1260; // stop opening slices this far into the window
const BREAK_MARGIN_BPS = 25n; // trend breaks only this far below the average
const MAX_ORDERS_PER_REPLY = 4; // stay well under any per-bar order cap
const MAX_SLIPPAGE_BPS = 100; // fills move ~7 bps; 100 never binds

// ---------------------------------------------------------------- bot state

interface Lot {
  key: string;
  qty: bigint;
  entry: bigint; // fill price, raw units at the symbol's price_scale
  entryBar: number; // fill_bar of the buy
  pendingBuy: boolean;
  pendingSell: boolean;
}

interface State {
  hello: Hello;
  warmupBars: number;
  seq: number;
  barNo: number; // bars with a CBBTC bar, in order
  closes: bigint[]; // CBBTC closes, oldest first
  lots: Lot[];
  pendingBuy: Map<string, Lot>;
  pendingSell: Map<string, Lot>;
  cash: bigint;
  equity: bigint;
  nextId: number;
}

function newState(hello: Hello): State {
  return {
    hello,
    warmupBars: hello.warmup_bars ?? 0,
    seq: -1,
    barNo: 0,
    closes: [],
    lots: [],
    pendingBuy: new Map(),
    pendingSell: new Map(),
    cash: BigInt(hello.capital.quote_units),
    equity: BigInt(hello.capital.quote_units),
    nextId: 1,
  };
}

function quoteScale(st: State): bigint {
  return BigInt(st.hello.capital.quote_scale);
}

function symbolMeta(st: State): HelloSymbol {
  const meta = st.hello.symbols.find((s) => s.symbol === SYMBOL);
  if (meta === undefined) throw new Error(`symbol ${SYMBOL} not in hello`);
  return meta;
}

function sliceNotional(st: State): bigint {
  return SLICE_USD * 10n ** quoteScale(st);
}

/** Value of qty at price, in quote units: qty*price*10^quote / 10^(qty+price). */
function valueAt(st: State, qty: bigint, price: bigint): bigint {
  const meta = symbolMeta(st);
  return (qty * price * 10n ** quoteScale(st)) / 10n ** BigInt(meta.qty_scale + meta.price_scale);
}

/** Average entry price (raw units) implied by an aggregate cost and qty. */
function avgEntryFromCost(st: State, cost: bigint, qty: bigint): bigint {
  const meta = symbolMeta(st);
  if (qty === 0n) return 0n;
  return (cost * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (qty * 10n ** quoteScale(st));
}

// ---------------------------------------------------------------- fills + reconciliation

function applyFills(st: State, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === "buy") {
      const lot = st.pendingBuy.get(fill.client_id);
      if (lot === undefined) continue;
      st.pendingBuy.delete(fill.client_id);
      if (fill.status === "filled") {
        lot.qty = BigInt(fill.qty);
        lot.entry = BigInt(fill.price);
        lot.entryBar = fill.fill_bar;
        lot.pendingBuy = false;
      } else {
        st.lots = st.lots.filter((l) => l !== lot);
      }
    } else if (fill.side === "sell") {
      const lot = st.pendingSell.get(fill.client_id);
      if (lot === undefined) continue;
      st.pendingSell.delete(fill.client_id);
      if (fill.status === "filled") {
        st.lots = st.lots.filter((l) => l !== lot);
      } else {
        lot.pendingSell = false;
      }
    }
  }
}

/**
 * Keep the tracked lots honest against the harness account: the account is
 * the truth. A surplus of tracked quantity is trimmed FIFO; a deficit is
 * added as one residual lot at the account's average cost.
 */
function reconcile(st: State, batch: Batch): void {
  const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
  const accountQty = pos === undefined ? 0n : BigInt(pos.qty);
  let tracked = 0n;
  for (const lot of st.lots) if (!lot.pendingBuy) tracked += lot.qty;
  if (tracked > accountQty) {
    let excess = tracked - accountQty;
    for (const lot of [...st.lots]) {
      if (excess === 0n) break;
      if (lot.pendingBuy) continue;
      if (lot.qty <= excess) {
        excess -= lot.qty;
        st.lots = st.lots.filter((l) => l !== lot);
      } else {
        lot.qty -= excess;
        excess = 0n;
      }
    }
  } else if (tracked < accountQty && pos !== undefined) {
    const missing = accountQty - tracked;
    st.lots.push({
      key: `residual-${st.barNo}`,
      qty: missing,
      entry: avgEntryFromCost(st, BigInt(pos.cost_quote_units), accountQty),
      entryBar: st.seq,
      pendingBuy: false,
      pendingSell: false,
    });
  }
}

function openLots(st: State): Lot[] {
  return st.lots.filter((l) => !l.pendingBuy);
}

// ---------------------------------------------------------------- strategy

/** Uptrend: latest close above the simple moving average of the last TREND_BARS closes. */
function smaTrend(st: State): { sum: bigint; n: number } {
  const n = Math.min(TREND_BARS, st.closes.length);
  let sum = 0n;
  for (let i = st.closes.length - n; i < st.closes.length; i++) sum += st.closes[i] as bigint;
  return { sum, n };
}

function inUptrend(st: State): boolean {
  const { sum, n } = smaTrend(st);
  if (n === 0) return false;
  const close = st.closes[st.closes.length - 1] as bigint;
  return close * BigInt(n) > sum;
}

/** A real trend break: the close sits below the trend average by more than
 *  the margin, not just a one-minute wobble across it. */
function trendBroke(st: State): boolean {
  const { sum, n } = smaTrend(st);
  if (n === 0) return false;
  const close = st.closes[st.closes.length - 1] as bigint;
  return close * BigInt(n) * 10000n < sum * (10000n - BREAK_MARGIN_BPS);
}

/** Highest close of the last TRAIL_BARS closes, including the latest. */
function trailingHigh(st: State): bigint {
  const n = Math.min(TRAIL_BARS, st.closes.length);
  let high = 0n;
  for (let i = st.closes.length - n; i < st.closes.length; i++) {
    const c = st.closes[i] as bigint;
    if (c > high) high = c;
  }
  return high;
}

function nextClientId(st: State, prefix: string): string {
  return `${prefix}${st.nextId++}`;
}

/**
 * Decide the orders for one batch. Exits first (oldest lot first, FIFO),
 * then at most one new slice when the dip ladder calls for it.
 */
function decide(st: State): Order[] {
  const orders: Order[] = [];
  if (st.closes.length === 0) return orders;
  const close = st.closes[st.closes.length - 1] as bigint;
  const uptrend = inUptrend(st);
  const warmingUp = st.warmupBars > 0 && st.seq < st.warmupBars;

  // Exits, oldest lot first.
  for (const lot of [...st.lots]) {
    if (orders.length >= MAX_ORDERS_PER_REPLY) break;
    if (lot.pendingBuy || lot.pendingSell || lot.qty === 0n) continue;
    const stopHit = close * 10000n <= lot.entry * (10000n - STOP_BPS);
    const tpHit = close * 10000n >= lot.entry * (10000n + TP_BPS);
    const agedOut = st.seq - lot.entryBar >= HOLD_BARS;
    const broke = trendBroke(st);
    if (stopHit || tpHit || agedOut || broke) {
      const clientId = nextClientId(st, "s");
      lot.pendingSell = true;
      st.pendingSell.set(clientId, lot);
      orders.push({
        side: "sell",
        client_id: clientId,
        symbol: SYMBOL,
        qty: lot.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  // One new slice, when the ladder calls for it.
  if (!warmingUp && orders.length < MAX_ORDERS_PER_REPLY) {
    const open = st.lots.length; // filled + pending slices set the ladder rung
    const historyReady = st.closes.length >= HISTORY_MIN;
    const windowOpen = st.barNo <= NO_NEW_AFTER;
    if (uptrend && historyReady && windowOpen && open < MAX_SLICES) {
      const high = trailingHigh(st);
      const needDip = DIP_BASE_BPS + DIP_STEP_BPS * BigInt(open);
      const dipDeepEnough = (high - close) * 10000n >= high * needDip;
      if (dipDeepEnough) {
        const notional = sliceNotional(st);
        const held = openLots(st).reduce((sum, l) => sum + valueAt(st, l.qty, close), 0n);
        const weightCap = (BigInt(st.hello.caps.max_weight_bps) * st.equity) / 10000n;
        if (st.cash >= notional && held + notional <= weightCap) {
          const clientId = nextClientId(st, "b");
          const lot: Lot = {
            key: clientId,
            qty: 0n,
            entry: 0n,
            entryBar: st.seq,
            pendingBuy: true,
            pendingSell: false,
          };
          st.lots.push(lot);
          st.pendingBuy.set(clientId, lot);
          orders.push({
            side: "buy",
            client_id: clientId,
            symbol: SYMBOL,
            notional_quote_units: notional.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- the line loop

async function writeLine(text: string): Promise<void> {
  if (process.stdout.write(`${text}\n`) === false) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let st: State | null = null;
  for await (const line of rl) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === "hello") {
      st = newState(msg as unknown as Hello);
    } else if (msg.type === "batch") {
      if (st === null) throw new Error("batch before hello");
      const batch = msg as unknown as Batch;
      st.seq = batch.seq;
      st.cash = BigInt(batch.account.cash_quote_units);
      st.equity = BigInt(batch.account.equity_quote_units);
      applyFills(st, batch);
      reconcile(st, batch);
      const bar = batch.bars.find((b) => b.symbol === SYMBOL);
      if (bar !== undefined) {
        st.closes.push(BigInt(bar.c));
        st.barNo++;
      }
      const orders = decide(st);
      await writeLine(JSON.stringify({ type: "reply", seq: batch.seq, orders }));
    } else if (msg.type === "done") {
      break;
    }
  }
  process.stdin.destroy();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
