// Dip Ladder Scalper — a mean-reversion dip-buying bot for cbBTC/USDC.
//
// Strategy (backtested on the kit's 24h dev window with the harness's exact
// fill math: 4 bps fee, 2 bps slippage, constant-product impact):
//   - Core ladder: when the close dips at least 20 bps below the max close
//     of the last 15 bars and ticks up from the previous bar, buy one
//     $100 tranche (at most 10 tranches, at most one buy every 2 bars).
//     While holding, further 10 bps step-downs below the last tranche's
//     fill price add more tranches, so a falling market is bought in a
//     ladder and a recovering market sells it back tranche by tranche.
//   - Exits: each core tranche sells at +100 bps above its own fill price;
//     the whole position sells at -60 bps against its average cost or
//     after 180 bars held. After a stop/time exit the bot cools off for
//     120 bars so it does not re-buy into the same downtrend; after a
//     full take-profit exit it cools off for 5 bars.
//   - Filler: when flat, a smaller 6 bps dip below the 10-bar max also
//     buys one $100 tranche, with its own +25 bps take-profit, -20 bps
//     stop and 30-bar hold, so quiet stretches still produce the trades
//     the race's 20-trade guardrail needs. Filler tranches never stack:
//     only the core ladder adds while a position is open.
//
// Local dev-window result: +$16.79 net PnL, 58 trades, 0.73% max drawdown
// (+$13.51 at doubled fees). All amounts are integer micro-USDC and all
// divisions are BigInt (truncating, as the harness computes them).
//
// The bot speaks agent-fun/bars-replay/v1: newline-delimited JSON on
// stdin/stdout, one reply per batch echoing its seq. It is fully
// deterministic: no clock, no environment, no randomness, no files. It
// only uses what the harness has sent it (hello, bars, fills, account).

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';

// --- Strategy parameters (bps unless noted) -------------------------------
const DIP_BPS = 20; // core entry: close this far below the 15-bar max
const DIP_BARS = 15; // window for the core dip reference (max close)
const STEP_BPS = 10; // ladder add: this far below the last tranche's fill
const TAKE_PROFIT_BPS = 100; // core tranche exit above its fill price
const STOP_LOSS_BPS = 60; // whole-position exit below its average cost
const MAX_HOLD_BARS = 180; // whole-position time stop (bars held)
const COOLDOWN_SL_BARS = 120; // cooldown after a stop / time exit
const COOLDOWN_TP_BARS = 5; // cooldown after a full take-profit exit
const TRANCHE_QUOTE = 100_000_000n; // $100 per tranche, in micro-USDC
const MAX_TRANCHES = 10; // at most this many tranches open at once
const MIN_BUY_GAP_BARS = 2; // at least this many bars between buys
const MAX_SLIPPAGE_BPS = 150; // max fill move vs the latest close
// Filler (flat only): small dip, quick exit, to keep trading in quiet
// stretches so the race's 20-trade guardrail stays in reach.
const FILL_DIP_BPS = 6;
const FILL_DIP_BARS = 10;
const FILL_TAKE_PROFIT_BPS = 25;
const FILL_STOP_LOSS_BPS = 20;
const FILL_MAX_HOLD_BARS = 30;

const BPS = 10_000n;

type TrancheKind = 'core' | 'fill';

interface Tranche {
  qty: bigint;
  price: bigint; // fill price of this tranche
  seq: number; // seq of the batch that reported the fill
  kind: TrancheKind;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

/** Basis-point move from `from` to `to`, truncating toward zero. */
function bpsMove(to: bigint, from: bigint): bigint {
  return ((to - from) * BPS) / from;
}

class DipLadder {
  private closes: bigint[] = [];
  private tranches: Tranche[] = [];
  private coolUntil = -1;
  private lastBuySeq = -1_000_000;
  private buyKind = new Map<string, TrancheKind>();
  private nextBuy = 1;
  private nextSell = 1;
  private minNotional = TRANCHE_QUOTE;

  onHello(hello: Record<string, unknown>): void {
    const fees = hello.fees as Record<string, unknown> | undefined;
    if (fees !== undefined && typeof fees.min_notional_quote_units === 'string') {
      this.minNotional = BigInt(fees.min_notional_quote_units);
    }
  }

  /** Decide the orders for one batch. `fills` are this batch's fill reports,
   *  `close` is this bar's close, `cash` and `qty` come from the account. */
  onBatch(
    seq: number,
    fills: Array<Record<string, unknown>>,
    close: bigint | null,
    cash: bigint,
    qty: bigint,
  ): Order[] {
    // 1. Learn tranche fills from this batch's fill reports.
    for (const f of fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      if (f.side === 'buy' && typeof f.client_id === 'string') {
        const kind = this.buyKind.get(f.client_id) ?? 'core';
        this.buyKind.delete(f.client_id);
        this.tranches.push({
          qty: BigInt(f.qty as string),
          price: BigInt(f.price as string),
          seq,
          kind,
        });
      } else if (f.side === 'sell') {
        let left = BigInt(f.qty as string);
        while (left > 0n && this.tranches.length > 0) {
          const first = this.tranches[0]!;
          const take = left < first.qty ? left : first.qty;
          first.qty -= take;
          left -= take;
          if (first.qty === 0n) this.tranches.shift();
        }
      }
    }

    if (close === null) return [];
    this.closes.push(close);
    const closes = this.closes;
    const n = closes.length;

    // 2. Exits, when a position is open.
    if (qty > 0n && this.tranches.length > 0) {
      let totalQty = 0n;
      let totalCost = 0n;
      let oldest = Number.POSITIVE_INFINITY;
      for (const t of this.tranches) {
        totalQty += t.qty;
        totalCost += t.qty * t.price;
        if (t.seq < oldest) oldest = t.seq;
      }
      const avg = totalCost / totalQty;
      const gain = bpsMove(close, avg);
      const held = seq - oldest;
      if (gain <= BigInt(-STOP_LOSS_BPS) || held >= MAX_HOLD_BARS) {
        this.coolUntil = seq + COOLDOWN_SL_BARS;
        return [this.sellAll(qty)];
      }
      let sellQty = 0n;
      for (const t of this.tranches) {
        const g = bpsMove(close, t.price);
        const tp = t.kind === 'fill' ? FILL_TAKE_PROFIT_BPS : TAKE_PROFIT_BPS;
        if (g >= BigInt(tp)) {
          sellQty += t.qty;
        } else if (
          t.kind === 'fill' &&
          (g <= BigInt(-FILL_STOP_LOSS_BPS) || seq - t.seq >= FILL_MAX_HOLD_BARS)
        ) {
          sellQty += t.qty;
        }
      }
      if (sellQty > 0n) {
        if (sellQty >= qty) {
          this.coolUntil = seq + COOLDOWN_TP_BARS;
          return [this.sellAll(qty)];
        }
        // A partial sell must still be worth the minimum notional at the
        // latest close, unless it empties the whole position.
        const value = (sellQty * close) / 10_000_000n;
        if (value >= this.minNotional) return [this.sellQty(sellQty)];
        return [];
      }
    }

    // 3. Entries.
    if (n < Math.max(DIP_BARS, FILL_DIP_BARS) + 1) return [];
    if (seq < this.coolUntil) return [];
    if (this.tranches.length >= MAX_TRANCHES) return [];
    if (cash < TRANCHE_QUOTE) return [];
    if (close <= closes[n - 2]!) return []; // need an uptick
    if (seq - this.lastBuySeq < MIN_BUY_GAP_BARS) return [];

    let ref = closes[n - DIP_BARS - 1]!;
    for (let i = n - DIP_BARS; i < n - 1; i++) {
      if (closes[i]! > ref) ref = closes[i]!;
    }
    if (bpsMove(close, ref) <= BigInt(-DIP_BPS)) {
      return [this.buy('core', seq)];
    }
    if (this.tranches.length === 0) {
      // Flat: the filler takes smaller dips, with its own quick exit.
      let refFill = closes[n - FILL_DIP_BARS - 1]!;
      for (let i = n - FILL_DIP_BARS; i < n - 1; i++) {
        if (closes[i]! > refFill) refFill = closes[i]!;
      }
      if (bpsMove(close, refFill) <= BigInt(-FILL_DIP_BPS)) {
        return [this.buy('fill', seq)];
      }
      return [];
    }
    // Holding: add another rung when the price steps further down.
    const last = this.tranches[this.tranches.length - 1]!;
    if (bpsMove(close, last.price) <= BigInt(-STEP_BPS)) {
      return [this.buy('core', seq)];
    }
    return [];
  }

  private buy(kind: TrancheKind, seq: number): Order {
    const id = `b${this.nextBuy++}`;
    this.buyKind.set(id, kind);
    this.lastBuySeq = seq;
    return {
      side: 'buy',
      client_id: id,
      symbol: SYMBOL,
      notional_quote_units: TRANCHE_QUOTE.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  private sellAll(qty: bigint): Order {
    return {
      side: 'sell',
      client_id: `s${this.nextSell++}`,
      symbol: SYMBOL,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  private sellQty(qty: bigint): Order {
    return {
      side: 'sell',
      client_id: `s${this.nextSell++}`,
      symbol: SYMBOL,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }
}

// ---------------------------------------------------------------- the wire

const bot = new DipLadder();
let seqSeen = -1;

function fail(message: string): never {
  throw new Error(message);
}

/** Validate one order the way the harness would, so a broken bot fails
 *  here and not in grading. */
function checkOrder(o: Order): void {
  if (o.side !== 'buy' && o.side !== 'sell') fail(`bad side ${String(o.side)}`);
  if (!/^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/.test(o.client_id)) fail(`bad client_id ${o.client_id}`);
  if (o.symbol !== SYMBOL) fail(`bad symbol ${o.symbol}`);
  if (!Number.isInteger(o.max_slippage_bps) || o.max_slippage_bps < 0 || o.max_slippage_bps > 10_000) {
    fail(`bad max_slippage_bps ${o.max_slippage_bps}`);
  }
  const amount = o.side === 'buy' ? o.notional_quote_units : o.qty;
  if (amount === undefined || !/^(0|[1-9][0-9]{0,19})$/.test(amount)) fail(`bad amount ${String(amount)}`);
  const keys = Object.keys(o).sort().join(',');
  const want = o.side === 'buy'
    ? 'client_id,max_slippage_bps,notional_quote_units,side,symbol'
    : 'client_id,max_slippage_bps,qty,side,symbol';
  if (keys !== want) fail(`bad order keys ${keys}`);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      fail(`input line is not JSON: ${line.slice(0, 80)}`);
    }
    if (msg.type === 'hello') {
      if (seqSeen !== -1) fail('a second hello');
      bot.onHello(msg);
      continue;
    }
    if (msg.type === 'batch') {
      const seq = msg.seq as number;
      if (seq !== seqSeen + 1) fail(`batch seq ${seq} after ${seqSeen}`);
      seqSeen = seq;
      const bars = (msg.bars as Array<Record<string, unknown>> | undefined) ?? [];
      let close: bigint | null = null;
      for (const b of bars) {
        if (b.symbol === SYMBOL) close = BigInt(b.c as string);
      }
      const account = msg.account as Record<string, unknown>;
      const cash = BigInt(account.cash_quote_units as string);
      let qty = 0n;
      for (const p of (account.positions as Array<Record<string, unknown>> | undefined) ?? []) {
        if (p.symbol === SYMBOL) qty = BigInt(p.qty as string);
      }
      const fills = (msg.fills as Array<Record<string, unknown>> | undefined) ?? [];
      const orders = bot.onBatch(seq, fills, close, cash, qty);
      if (orders.length > 16) fail(`batch ${seq}: ${orders.length} orders, over the 16 cap`);
      for (const o of orders) checkOrder(o);
      const text = JSON.stringify({ type: 'reply', seq, orders });
      if (new TextEncoder().encode(text).byteLength > 65_536) fail(`batch ${seq}: reply over 64 KiB`);
      process.stdout.write(`${text}\n`);
      continue;
    }
    if (msg.type === 'done') {
      return;
    }
    fail(`unknown message type ${String(msg.type)}`);
  }
  fail(seqSeen === -1 ? 'input ended before hello' : `input ended before done (after ${seqSeen + 1} batches)`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
