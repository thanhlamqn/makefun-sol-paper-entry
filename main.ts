// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).
//
// Strategy, in one paragraph: every 12 hourly bars, rank the universe by
// 12-hour return divided by realised volatility, keep only symbols that
// are also above their 20-hour EMA, and hold the best three at up to 25%
// of equity each. Everything else sits in cash, so a falling market is
// mostly watched, not bought. Between rebalances a position is sold if
// it falls 7% below the highest close seen since it was opened. Orders
// decided on one bar fill at the next bar's open; fees and slippage are
// charged by the harness, so the bot trades rarely and only on a clear
// signal.
//
// Paper money only: the bot speaks the replay line protocol on stdin and
// stdout (hello, then one batch per bar, one reply of orders per batch)
// and touches no network, clock, file, or environment.

import { createInterface } from "node:readline";

const LOOKBACK = 12; // hours of return used for ranking
const EMA_SPAN = 20; // trend filter span, hours
const TOP_K = 3; // most positions held at once
const REBALANCE_EVERY = 12; // hours between rebalances
const MIN_SCORE = 0.5; // risk-adjusted momentum needed to buy
const MAX_WEIGHT = 0.25; // per-symbol cap (matches the harness cap)
const STOP_DROP = 0.07; // sell after a 7% fall from the post-entry peak
const SLIPPAGE_BPS = 300; // widest fill move accepted from the last close
const MIN_NOTIONAL = 1_000_000; // quote units; the harness minimum

type Order = Record<string, string>;

class Bot {
  symbols: string[];
  qtyScale = new Map<string, number>();
  priceScale = new Map<string, number>();
  quoteScale: number;
  warmup: number;
  history = new Map<string, number[]>(); // closes, oldest first
  ema = new Map<string, number>();
  peak = new Map<string, number>(); // highest close since entry
  fills = 0; // filled orders seen so far
  counter = 0;

  constructor(hello: any) {
    this.symbols = hello.symbols.map((s: any) => s.symbol);
    for (const s of hello.symbols) {
      this.qtyScale.set(s.symbol, s.qty_scale);
      this.priceScale.set(s.symbol, s.price_scale);
      this.history.set(s.symbol, []);
    }
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = hello.warmup_bars ?? 0;
  }

  // Value of qty at the latest close, in quote units.
  positionValue(symbol: string, qty: bigint): number {
    const hist = this.history.get(symbol)!;
    if (!hist.length || qty === 0n) return 0;
    const num = qty * BigInt(hist[hist.length - 1]) *
      10n ** BigInt(this.quoteScale);
    const den = 10n ** BigInt(
      this.qtyScale.get(symbol)! + this.priceScale.get(symbol)!);
    return Number(num / den);
  }

  orderId(): string {
    this.counter += 1;
    return "o" + this.counter;
  }

  // 12h return per unit of volatility, or null without history.
  score(symbol: string): { value: number; ret: number } | null {
    const hist = this.history.get(symbol)!;
    if (hist.length <= LOOKBACK) return null;
    const ret = hist[hist.length - 1] / hist[hist.length - 1 - LOOKBACK] - 1;
    const steps: number[] = [];
    for (let i = hist.length - LOOKBACK; i < hist.length; i++) {
      steps.push(Math.log(hist[i] / hist[i - 1]));
    }
    const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
    const vol = Math.sqrt(
      steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length);
    return { value: ret / (vol * Math.sqrt(LOOKBACK) + 1e-9), ret };
  }

  // Desired weight per symbol at a rebalance bar.
  targets(seq: number): Map<string, number> {
    // Late in the window, relax the entry bar if too few trades have
    // happened: the guardrails ask for at least 8, and a bot that never
    // traded has no result worth ranking.
    const floor = seq < 48 || this.fills >= 8 ? MIN_SCORE : 0;
    const ranked: Array<[number, string]> = [];
    for (const symbol of this.symbols) {
      const scored = this.score(symbol);
      if (!scored) continue;
      const hist = this.history.get(symbol)!;
      const ema = this.ema.get(symbol);
      const trendOk = ema !== undefined && hist[hist.length - 1] > ema;
      if (scored.value > floor && scored.ret > 0 && trendOk) {
        ranked.push([scored.value, symbol]);
      }
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    const chosen = ranked.slice(0, TOP_K).map(([, s]) => s);
    const weights = new Map(this.symbols.map((s) => [s, 0]));
    if (chosen.length) {
      const weight = Math.min(MAX_WEIGHT, 0.96 / chosen.length);
      for (const symbol of chosen) weights.set(symbol, weight);
    }
    return weights;
  }

  onBatch(batch: any): Order[] {
    const seq: number = batch.seq;
    for (const bar of batch.bars) {
      if (!this.history.has(bar.symbol)) continue;
      const close = Number(bar.c);
      this.history.get(bar.symbol)!.push(close);
      const alpha = 2 / (EMA_SPAN + 1);
      const prev = this.ema.get(bar.symbol);
      this.ema.set(bar.symbol,
        prev === undefined ? close : alpha * close + (1 - alpha) * prev);
      const peak = this.peak.get(bar.symbol);
      if (peak !== undefined) this.peak.set(bar.symbol, Math.max(peak, close));
    }
    for (const fill of batch.fills ?? []) {
      if (fill.status === "filled") this.fills += 1;
    }
    if (seq < this.warmup) return [];

    const cash = Number(batch.account.cash_quote_units);
    const equity = Number(batch.account.equity_quote_units);
    const held = new Map<string, bigint>();
    for (const p of batch.account.positions) held.set(p.symbol, BigInt(p.qty));
    for (const symbol of held.keys()) {
      const hist = this.history.get(symbol)!;
      if (!this.peak.has(symbol) && hist.length) {
        this.peak.set(symbol, hist[hist.length - 1]);
      }
    }
    for (const symbol of [...this.peak.keys()]) {
      if (!held.has(symbol)) this.peak.delete(symbol);
    }

    const orders: Order[] = [];
    // Stop-loss first: it runs every bar, rebalances only every 12.
    const stopped = new Set<string>();
    for (const symbol of [...held.keys()].sort()) {
      const peak = this.peak.get(symbol);
      const hist = this.history.get(symbol)!;
      const last = hist[hist.length - 1];
      if (peak && last && last < peak * (1 - STOP_DROP)) {
        orders.push({ side: "sell", client_id: this.orderId(), symbol,
          qty: held.get(symbol)!.toString(),
          max_slippage_bps: String(SLIPPAGE_BPS) });
        stopped.add(symbol);
      }
    }

    const tradable = seq - this.warmup;
    if (tradable < LOOKBACK || (tradable - LOOKBACK) % REBALANCE_EVERY !== 0) {
      return orders;
    }
    const weights = this.targets(seq);
    let drift = 0;
    for (const s of this.symbols) {
      const current = equity
        ? this.positionValue(s, held.get(s) ?? 0n) / equity : 0;
      drift += Math.abs(weights.get(s)! - current);
    }
    if (drift <= 0.03 && stopped.size === 0) return orders;

    // Sells before buys; a sell's proceeds cannot fund this reply's
    // buys, so buys are sized against cash already in hand.
    for (const symbol of this.symbols) {
      if (stopped.has(symbol)) continue;
      const qty = held.get(symbol) ?? 0n;
      const value = this.positionValue(symbol, qty);
      const excess = value - weights.get(symbol)! * equity;
      if (excess > MIN_NOTIONAL && value > 0) {
        const sellQty = weights.get(symbol) === 0
          ? qty : qty * BigInt(Math.floor(excess)) / BigInt(value);
        if (sellQty > 0n) {
          orders.push({ side: "sell", client_id: this.orderId(), symbol,
            qty: sellQty.toString(), max_slippage_bps: String(SLIPPAGE_BPS) });
        }
      }
    }
    let budget = cash;
    for (const symbol of this.symbols) {
      if (stopped.has(symbol)) continue;
      const value = this.positionValue(symbol, held.get(symbol) ?? 0n);
      const want = Math.floor(weights.get(symbol)! * equity) - value;
      const room = Math.floor(MAX_WEIGHT * equity) - value;
      const spend = Math.min(want, room, budget);
      if (spend > MIN_NOTIONAL) {
        orders.push({ side: "buy", client_id: this.orderId(), symbol,
          notional_quote_units: String(spend),
          max_slippage_bps: String(SLIPPAGE_BPS) });
        budget -= spend;
      }
    }
    return orders.slice(0, 16);
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch" && bot) {
    const orders = bot.onBatch(msg).map((o) => ({
      ...o, max_slippage_bps: Number(o.max_slippage_bps),
    }));
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    process.exit(0);
  }
});
