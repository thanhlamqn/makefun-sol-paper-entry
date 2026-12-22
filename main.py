"""Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).

Strategy, in one paragraph: every 8 hourly bars, rank the universe by
12-hour return divided by realised volatility, keep only symbols that are
also above their 20-hour EMA, and hold the best three at up to 25% of
equity each. Everything else sits in cash, so a falling market is mostly
watched, not bought. Between rebalances a position is sold if it falls
7% below the highest close seen since it was opened. Orders decided on
one bar fill at the next bar's open; fees and slippage are charged by
the harness, so the bot trades rarely and only on a clear signal.

Paper money only: the bot speaks the replay line protocol on stdin and
stdout (hello, then one batch per bar, one reply of orders per batch)
and touches no network, clock, file, or environment.
"""

import json
import math
import statistics
import sys

LOOKBACK = 12          # hours of return used for ranking
EMA_SPAN = 20          # trend filter span, hours
TOP_K = 3              # most positions held at once
REBALANCE_EVERY = 8    # hours between rebalances
MIN_SCORE = 0.3        # risk-adjusted momentum needed to buy
MAX_WEIGHT = 0.25      # per-symbol cap (matches the harness cap)
STOP_DROP = 0.07       # sell after a 7% fall from the post-entry peak
SLIPPAGE_BPS = 300     # widest fill move accepted from the last close
MIN_NOTIONAL = 1_000_000  # quote units; the harness minimum


class Bot:
    def __init__(self, hello):
        self.symbols = [s["symbol"] for s in hello["symbols"]]
        self.qty_scale = {s["symbol"]: s["qty_scale"] for s in hello["symbols"]}
        self.price_scale = {s["symbol"]: s["price_scale"] for s in hello["symbols"]}
        self.quote_scale = hello["capital"]["quote_scale"]
        self.warmup = hello.get("warmup_bars", 0)
        self.history = {s: [] for s in self.symbols}   # closes, oldest first
        self.ema = {s: None for s in self.symbols}
        self.peak = {}        # symbol -> highest close since entry
        self.fills = 0        # filled orders seen so far
        self.counter = 0

    # -- account helpers -------------------------------------------------
    def position_value(self, symbol, qty):
        """Value of qty at the latest close, in quote units."""
        hist = self.history[symbol]
        if not hist or qty == 0:
            return 0
        return qty * hist[-1] * 10 ** self.quote_scale // 10 ** (
            self.qty_scale[symbol] + self.price_scale[symbol])

    def order_id(self):
        self.counter += 1
        return "o%d" % self.counter

    # -- signal ----------------------------------------------------------
    def score(self, symbol):
        """12h return per unit of volatility, or None without history."""
        hist = self.history[symbol]
        if len(hist) <= LOOKBACK:
            return None
        ret = hist[-1] / hist[-1 - LOOKBACK] - 1.0
        steps = [math.log(hist[i] / hist[i - 1])
                 for i in range(len(hist) - LOOKBACK, len(hist))]
        vol = statistics.pstdev(steps) if len(steps) > 1 else 0.0
        return ret / (vol * math.sqrt(LOOKBACK) + 1e-9), ret

    def targets(self, seq):
        """Desired weight per symbol at a rebalance bar."""
        # Late in the window, relax the entry bar if too few trades have
        # happened: the guardrails ask for at least 8, and a bot that
        # never traded has no result worth ranking.
        floor = MIN_SCORE if (seq < 48 or self.fills >= 8) else 0.0
        ranked = []
        for symbol in self.symbols:
            scored = self.score(symbol)
            if scored is None:
                continue
            value, ret = scored
            trend_ok = self.ema[symbol] is not None and \
                self.history[symbol][-1] > self.ema[symbol]
            if value > floor and ret > 0 and trend_ok:
                ranked.append((value, symbol))
        ranked.sort(reverse=True)
        chosen = [symbol for _, symbol in ranked[:TOP_K]]
        weights = {s: 0.0 for s in self.symbols}
        if chosen:
            weight = min(MAX_WEIGHT, 0.96 / len(chosen))
            for symbol in chosen:
                weights[symbol] = weight
        return weights

    # -- one bar ---------------------------------------------------------
    def on_batch(self, batch):
        seq = batch["seq"]
        for bar in batch["bars"]:
            symbol = bar["symbol"]
            if symbol not in self.history:
                continue
            close = int(bar["c"])
            self.history[symbol].append(close)
            alpha = 2.0 / (EMA_SPAN + 1)
            prev = self.ema[symbol]
            self.ema[symbol] = close if prev is None else \
                alpha * close + (1 - alpha) * prev
            if symbol in self.peak:
                self.peak[symbol] = max(self.peak[symbol], close)
        for fill in batch.get("fills", []):
            if fill.get("status") == "filled":
                self.fills += 1
        if seq < self.warmup:
            return []

        account = batch["account"]
        cash = int(account["cash_quote_units"])
        equity = int(account["equity_quote_units"])
        held = {p["symbol"]: int(p["qty"]) for p in account["positions"]}
        for symbol in held:
            if symbol not in self.peak and self.history[symbol]:
                self.peak[symbol] = self.history[symbol][-1]
        for symbol in list(self.peak):
            if symbol not in held:
                del self.peak[symbol]

        orders = []
        # Stop-loss first: it runs every bar, rebalances only every 8.
        stopped = set()
        for symbol, qty in sorted(held.items()):
            peak = self.peak.get(symbol)
            last = self.history[symbol][-1] if self.history[symbol] else None
            if peak and last and last < peak * (1 - STOP_DROP):
                orders.append({"side": "sell", "client_id": self.order_id(),
                               "symbol": symbol, "qty": str(qty),
                               "max_slippage_bps": SLIPPAGE_BPS})
                stopped.add(symbol)

        tradable = seq - self.warmup
        if tradable < LOOKBACK or (tradable - LOOKBACK) % REBALANCE_EVERY:
            return orders
        weights = self.targets(seq)
        current = {s: (self.position_value(s, held.get(s, 0)) / equity
                       if equity else 0.0) for s in self.symbols}
        drift = sum(abs(weights[s] - current[s]) for s in self.symbols)
        if drift <= 0.03 and not stopped:
            return orders

        # Sells before buys; a sell's proceeds cannot fund this reply's
        # buys, so buys are sized against cash already in hand.
        for symbol in self.symbols:
            if symbol in stopped:
                continue
            value = self.position_value(symbol, held.get(symbol, 0))
            excess = value - weights[symbol] * equity
            if excess > MIN_NOTIONAL and value > 0:
                qty = held[symbol] if weights[symbol] == 0 else \
                    held[symbol] * excess // value
                if qty > 0:
                    orders.append({"side": "sell",
                                   "client_id": self.order_id(),
                                   "symbol": symbol, "qty": str(qty),
                                   "max_slippage_bps": SLIPPAGE_BPS})
        budget = cash
        for symbol in self.symbols:
            if symbol in stopped:
                continue
            value = self.position_value(symbol, held.get(symbol, 0))
            want = int(weights[symbol] * equity) - value
            room = int(MAX_WEIGHT * equity) - value
            spend = min(want, room, budget)
            if spend > MIN_NOTIONAL:
                orders.append({"side": "buy", "client_id": self.order_id(),
                               "symbol": symbol,
                               "notional_quote_units": str(spend),
                               "max_slippage_bps": SLIPPAGE_BPS})
                budget -= spend
        return orders[:16]


def main():
    bot = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        kind = msg.get("type")
        if kind == "hello":
            bot = Bot(msg)
        elif kind == "batch" and bot is not None:
            reply = {"type": "reply", "seq": msg["seq"],
                     "orders": bot.on_batch(msg)}
            sys.stdout.write(json.dumps(reply, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        elif kind == "done":
            return


if __name__ == "__main__":
    main()
