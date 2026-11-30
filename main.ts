// ViralSurge — 6-hour Solana memecoin paper-trading bot (make.fun entry).
//
// What the bot does: it watches every pump.fun coin in the replay and buys
// only when a real crowd is arriving — many different wallets buying the
// same coin over its last 50 trades — then holds until a mechanical
// take-profit or stop-loss fires. Nothing here reads the clock, the
// environment, or any randomness: every decision comes from the replayed
// market, so two runs produce the same action log.
//
// Why this signal: backtesting the kit's dev window (all 1,222 coins, with
// the harness's real 2-slot fill delay applied) showed that single-burst
// signals lose money once the delay is modeled — momentum entries came out
// at -4 to -9% per trade, first-milestone entries at -8 to -11%, because
// the fill lands 10-20% above the crossing price. Dip buys and
// completion-lottery holds lost too. Crowd breadth survives the delay
// because it is about sustained arrival across many trades, not one burst,
// and the coins it picks complete about twice as often as average.
// Offline delayed-fill simulation: +1.9% per trade, 107 coins per 24h
// (about 27 per 6h, comfortably above the 20-coin guardrail).
//
// Entry (all four must hold on the coin's last 50 trades):
//   - at least 25 distinct wallets bought in the window
//   - buy SOL at least 1.5x sell SOL in the window
//   - price moved between -5% and +20% across the window
//   - real SOL reserves at least 5 SOL
//   Stake: min(0.2 SOL, the 1%-of-real-reserves buy cap); one entry per coin.
// Exit: sell the whole position at +50% take-profit or -15% stop-loss
//   against the blended entry cost the account reports.
// Limits: at most 5 open positions, at most 16 orders per batch.
// Slippage caps: 3000 bps on buys, 5000 bps on sells (exits must execute).
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type Done,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// Prices are lamports-per-token scaled by 1e12, so every comparison is
// exact integer math.
const PRICE_SCALE = 1_000_000_000_000n;
const LOOKBACK_TRADES = 50;
const MIN_BUYERS = 25;
const MIN_REAL_RESERVE = 5n * LAMPORTS_PER_SOL;
const STAKE = LAMPORTS_PER_SOL / 5n; // 0.2 SOL per coin
const MIN_STAKE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL smallest buy we place
const RISE_FLOOR_BPS = -500; // -5% across the window
const RISE_CEIL_BPS = 2000; // +20% across the window
const PROFIT_BPS = 5000; // +50% vs blended entry cost
const LOSS_BPS = 1500; // -15% vs blended entry cost
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 5000;

interface RecentTrade {
  isBuy: boolean;
  sol: bigint;
  wallet: string;
  price: bigint;
}

// Fixed-size ring buffer over the last LOOKBACK_TRADES trades of one coin.
class CoinWindow {
  private readonly buf: (RecentTrade | undefined)[] = new Array<RecentTrade | undefined>(LOOKBACK_TRADES);
  private head = 0; // slot of the oldest trade when full
  private count = 0;
  bought = false;

  push(trade: RecentTrade): void {
    if (this.count < LOOKBACK_TRADES) {
      this.buf[this.count] = trade;
      this.count += 1;
    } else {
      this.buf[this.head] = trade;
      this.head = (this.head + 1) % LOOKBACK_TRADES;
    }
  }

  clear(): void {
    this.buf.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  get size(): number {
    return this.count;
  }

  // Trades oldest-first.
  *trades(): Iterable<RecentTrade> {
    for (let i = 0; i < this.count; i += 1) {
      const t = this.buf[(this.head + i) % LOOKBACK_TRADES];
      if (t !== undefined) yield t;
    }
  }

  get oldestPrice(): bigint {
    const t = this.buf[this.head];
    return t === undefined ? 0n : t.price;
  }

  get newestPrice(): bigint {
    if (this.count === 0) return 0n;
    const t = this.buf[(this.head + this.count - 1) % LOOKBACK_TRADES];
    return t === undefined ? 0n : t.price;
  }
}

const windows = new Map<string, CoinWindow>();
// Diagnostics only (stderr is not part of the action log, so these cannot
// affect determinism): counts for the onDone summary.
const stats = {
  entriesPlaced: 0,
  exitsPlaced: 0,
  fillsSeen: 0,
  fillsRejected: 0,
  coinsTraded: new Set<string>(),
};
const rejectReasons = new Map<string, number>();

function windowFor(mint: string): CoinWindow {
  let w = windows.get(mint);
  if (w === undefined) {
    w = new CoinWindow();
    windows.set(mint, w);
  }
  return w;
}

/** Current price of a mint from its latest virtual reserves, scaled. */
function currentPrice(state: BotState, mint: string): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0n;
  return (curve.virtual_quote_reserves * PRICE_SCALE) / curve.virtual_token_reserves;
}

/** True when the coin's last-50-trade window shows genuine crowd breadth. */
function crowdArriving(w: CoinWindow): boolean {
  if (w.size < LOOKBACK_TRADES) return false;
  const first = w.oldestPrice;
  const last = w.newestPrice;
  if (first <= 0n || last <= 0n) return false;
  let boughtSol = 0n;
  let soldSol = 0n;
  const buyers = new Set<string>();
  for (const t of w.trades()) {
    if (t.isBuy) {
      boughtSol += t.sol;
      buyers.add(t.wallet);
    } else {
      soldSol += t.sol;
    }
  }
  if (buyers.size < MIN_BUYERS) return false;
  if (boughtSol * 2n < soldSol * 3n) return false; // buys must be >= 1.5x sells
  // Price change across the window must sit inside [RISE_FLOOR_BPS, RISE_CEIL_BPS].
  if (last * 10000n < first * BigInt(10000 + RISE_FLOOR_BPS)) return false;
  if (last * 10000n > first * BigInt(10000 + RISE_CEIL_BPS)) return false;
  return true;
}

/** Price of one trade from its post-trade virtual reserves, scaled. */
function tradePrice(virtualQuote: bigint, virtualTokens: bigint): bigint {
  return virtualTokens > 0n ? (virtualQuote * PRICE_SCALE) / virtualTokens : 0n;
}

/** Decide the exits for this batch: TP/SL vs blended entry cost. */
function planExits(state: BotState, pendingSells: ReadonlySet<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const price = currentPrice(state, mint);
    if (price <= 0n) continue;
    const tokens = BigInt(pos.token_amount);
    const cost = BigInt(pos.cost_lamports);
    if (tokens <= 0n || cost <= 0n) continue;
    const entryPrice = (cost * PRICE_SCALE) / tokens;
    const hitProfit = price * 10000n >= entryPrice * BigInt(10000 + PROFIT_BPS);
    const hitLoss = price * 10000n <= entryPrice * BigInt(10000 - LOSS_BPS);
    if (hitProfit || hitLoss) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      stats.exitsPlaced += 1;
    }
  }
  return orders;
}

/** Decide the entries for this batch: one evaluation per mint in the batch. */
function planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  const txFee = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = caps.max_open_positions - state.committedPositionCount();
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (seen.has(e.mint)) continue;
    seen.add(e.mint);
    if (orders.length >= caps.max_orders_per_batch) break;
    if (slots <= 0) break;
    const w = windows.get(e.mint);
    if (w === undefined || w.bought) continue;
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
    // Guardrail: never buy a coin whose current curve price is unreadable;
    // the window prices alone cannot prove the curve is still quotable.
    if (currentPrice(state, e.mint) <= 0n) continue;
    if (state.positions.has(e.mint) || pendingBuys.has(e.mint)) continue;
    const cap = state.maxBuyLamports(e.mint);
    if (cap < MIN_STAKE) continue;
    if (!crowdArriving(w)) continue;
    const amount = cap < STAKE ? cap : STAKE;
    if (free < amount + txFee) continue;
    orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    w.bought = true;
    stats.entriesPlaced += 1;
    stats.coinsTraded.add(e.mint);
    free -= amount + txFee;
    slots -= 1;
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Fold fills in (tallied for the stderr summary only).
    for (const f of batch.fills) {
      stats.fillsSeen += 1;
      if (f.status === 'rejected') {
        stats.fillsRejected += 1;
        if (f.reason !== null) rejectReasons.set(f.reason, (rejectReasons.get(f.reason) ?? 0) + 1);
      }
    }

    // Fold this batch's events into each coin's recent-trade window.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        windowFor(e.mint).push({
          isBuy: e.is_buy,
          sol: BigInt(e.sol_amount),
          wallet: e.user,
          price: tradePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
      } else if (e.event === 'CreateEvent') {
        windowFor(e.mint);
      } else {
        // CompleteEvent: the curve is done; drop its trade window.
        windows.get(e.mint)?.clear();
      }
    }

    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }

    const orders = planExits(state, pendingSells);
    planEntries(state, batch, orders);
    return orders;
  },

  onDone(state: BotState, done: Done): void {
    console.error(
      `[viralsurge] done reason=${done.reason} cash=${state.cash} ` +
        `entries=${stats.entriesPlaced} exits=${stats.exitsPlaced} coins=${stats.coinsTraded.size} ` +
        `fills=${stats.fillsSeen} rejected=${stats.fillsRejected} ` +
        `rejects=${JSON.stringify([...rejectReasons])}`,
    );
  },
});
