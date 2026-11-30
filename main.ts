// 6-Hour Solana Memecoin Paper-Trading Bot — $2 Sprint (agent-fun/replay/v2).
//
// Strategy in one paragraph: trade only mature bonding curves whose recent tape
// shows genuine, broad-based buy pressure sustained over time (several distinct
// buyers, net SOL flowing in, price up 8–35% over a window spanning at least 60
// slots and sitting near its window high). Buy small (about 0.10 SOL per coin),
// never chase a vertical spike, and let winners run: exits are a stop-loss, a
// trailing stop that arms only after the position doubles, a big-sell warning, or
// a long time limit — the fat right tail of memecoin returns (a curve running to
// completion) is what pays for the many small losers, so winners are not cut at
// +25%. Fees are about 1.25% per side plus a fixed tx fee, so a round trip needs
// roughly a 3% move to clear costs; the entry bar is set well above that.
// Breadth matters as much as direction: the guardrail needs a >= 0.01 SOL round
// trip on at least 20 distinct coins, so the bot keeps turning over small
// positions instead of concentrating in a few names. At most 5 positions are
// open at once.
//
// How this file is laid out (the build steps, each labelled in the code):
//   Step 1 — Fixed strategy constants (all thresholds are hard-coded numbers).
//   Step 2 — Wire types for the replay protocol (hello / batch / done / reply).
//   Step 3 — Per-curve tape: price and flow history, kept from TradeEvents.
//   Step 4 — Position bookkeeping: cost, peak value, hold age, cooldowns, entries.
//   Step 5 — Exit rules: take-profit, stop-loss, trailing stop, big-sell, time limit.
//   Step 6 — Entry rules: maturity, flow, breadth of buyers, price shape, size cap.
//   Step 7 — The stdin/stdout loop: read one JSON line, answer one reply, exit on done.
//
// Determinism: no clock, no environment, no Math.random. Every decision is a pure
// function of the batches received, iterated in insertion order, so two executions
// produce byte-identical action logs. Nothing is written to disk and /output is
// never touched. Only Node's standard library is used (node:readline, node:process).

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Step 1 — Fixed strategy constants (all thresholds hard-coded, no tuning input).
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000n;
// Target size of one position, in lamports (0.10 SOL). Buys are capped below by
// the per-reply size cap (1% of the curve's real SOL reserve) when that is smaller.
const TARGET_BUY_LAMPORTS = 100_000_000n;
// Smallest buy worth paying the ~105,000-lamport tx fee for (0.03 SOL).
const MIN_BUY_LAMPORTS = 30_000_000n;
// Largest number of positions open at once (the harness caps this at 5 anyway).
const MAX_OPEN_POSITIONS = 5;
// Most new entries decided in a single batch, to keep turnover orderly.
const MAX_ENTRIES_PER_BATCH = 2;
// Most orders of any kind in one reply (harness cap is 16; we stay far under it).
const MAX_ORDERS_PER_BATCH = 8;
// Entry: a curve must be at least this many slots old before its first buy.
const MIN_AGE_SLOTS = 30;
// Entry: how many recent trades form the signal window.
const WINDOW_TRADES = 20;
// Entry: minimum distinct buying wallets inside the window.
const MIN_BUYERS = 6;
// Entry: net SOL bought (buys minus sells) over the window, in lamports.
const MIN_NET_FLOW_LAMPORTS = 150_000_000n; // 0.15 SOL
// Entry: price rise over the window, as a fraction (8% .. 35%; above that is chasing).
const MIN_PRICE_UP = 0.08;
const MAX_PRICE_UP = 0.35;
// Entry: the window must span at least this many slots — the rise must be
// sustained over time, not a burst inside a few slots.
const MIN_WINDOW_SPAN_SLOTS = 60;
// Entry: price now must be at least this share of the window high.
const NEAR_HIGH = 0.97;
// Entry: at least this share of window trades must be buys.
const MIN_BUY_SHARE = 0.6;
// Entry: real SOL reserve must sit inside this band at decision time.
const MIN_REAL_SOL_LAMPORTS = 1_000_000_000n; // 1 SOL
const MAX_REAL_SOL_LAMPORTS = 200_000_000_000n; // 200 SOL
// Entry: slippage tolerance on buys, in basis points.
const BUY_SLIPPAGE_BPS = 500;
// Sells always go out at maximum slippage tolerance so exits are not refused.
const SELL_SLIPPAGE_BPS = 10000;
// Exit: sell everything when mark value reaches this multiple of cost. Set high
// on purpose: the right tail (a curve running to completion) pays for the losers,
// so winners are not cut early; the trailing stop below does the profit-taking.
const TAKE_PROFIT = 3.0;
// Exit: sell everything when mark value falls to this multiple of cost.
const STOP_LOSS = 0.85;
// Exit: once value has doubled, a fall to 70% of the peak value sells the whole
// position (trailing stop that lets a runner run, then banks most of the move).
const TRAIL_ARM = 2.0;
const TRAIL_GIVEBACK = 0.7;
// Exit: sell after holding this many slots no matter what (about 40 minutes).
const MAX_HOLD_SLOTS = 6000;
// Exit: a single recorded sell of at least this many lamports is a warning.
const BIG_SELL_LAMPORTS = 500_000_000n; // 0.5 SOL
// After an exit, do not re-enter the same curve for this many slots.
const COOLDOWN_SLOTS = 300;
// A curve may be entered at most this many times over the run.
const MAX_ENTRIES_PER_COIN = 2;
// Breadth fallback: once this many batches have passed, if fewer than this many
// distinct coins have completed a round trip, entry bars loosen a little so the
// 20-coin guardrail is still reachable. Both numbers are fixed constants.
const FALLBACK_AFTER_BATCHES = 1500;
const FALLBACK_MIN_COINS = 10;

// ---------------------------------------------------------------------------
// Step 2 — Wire types for the replay protocol (agent-fun/replay/v2).
// ---------------------------------------------------------------------------

type Pubkey = string;

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface TradeEv {
  event: "TradeEvent";
  mint: Pubkey;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: Pubkey;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  slot: number;
}

interface CreateEv {
  event: "CreateEvent";
  mint: Pubkey;
  slot: number;
}

interface CompleteEv {
  event: "CompleteEvent";
  mint: Pubkey;
  slot: number;
}

type ChainEv = TradeEv | CreateEv | CompleteEv;

interface MarkMsg {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface FillMsg {
  client_id: string;
  mint: Pubkey;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
}

interface PositionMsg {
  mint: Pubkey;
  token_amount: string;
  cost_lamports: string;
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEv[];
  marks: MarkMsg[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}

interface DoneMsg {
  type: "done";
  seq: number;
  reason: string;
  account: { cash_lamports: string; positions: PositionMsg[] };
}

interface OrderOut {
  side: "buy" | "sell";
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Step 3 — Per-curve tape: price and flow history, kept from TradeEvents.
// ---------------------------------------------------------------------------

interface TapeTrade {
  slot: number;
  price: number; // SOL per token, from virtual reserves after the trade.
  isBuy: boolean;
  solLamports: bigint;
  user: Pubkey;
}

interface CurveState {
  mint: Pubkey;
  createdSlot: number | null;
  complete: boolean;
  // Latest known reserves (SOL per token = virtualQuote / virtualToken).
  virtualToken: bigint;
  virtualQuote: bigint;
  realSol: bigint;
  reservesSlot: number;
  tape: TapeTrade[];
  lastBigSellSlot: number;
}

// ---------------------------------------------------------------------------
// Step 4 — Position bookkeeping: cost, peak value, hold age, cooldowns.
// ---------------------------------------------------------------------------

interface HeldPosition {
  mint: Pubkey;
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;
  peakRatio: number; // Best mark value / cost seen so far.
}

interface BotState {
  capitalLamports: bigint;
  maxOpenPositions: number;
  maxOrderBps: number;
  cashLamports: bigint;
  curves: Map<Pubkey, CurveState>;
  positions: Map<Pubkey, HeldPosition>;
  pendingBuyMints: Set<Pubkey>;
  pendingSellMints: Set<Pubkey>;
  cooldownUntil: Map<Pubkey, number>;
  entriesUsed: Map<Pubkey, number>;
  roundTripped: Set<Pubkey>;
  batchesSeen: number;
  orderCounter: number;
}

function newState(hello: HelloMsg): BotState {
  return {
    capitalLamports: BigInt(hello.capital.lamports),
    maxOpenPositions: hello.caps.max_open_positions,
    maxOrderBps: hello.caps.max_order_bps_of_real_reserve,
    cashLamports: BigInt(hello.capital.lamports),
    curves: new Map(),
    positions: new Map(),
    pendingBuyMints: new Set(),
    pendingSellMints: new Set(),
    cooldownUntil: new Map(),
    entriesUsed: new Map(),
    roundTripped: new Set(),
    batchesSeen: 0,
    orderCounter: 0,
  };
}

function priceOf(curve: CurveState): number {
  if (curve.virtualToken === 0n || curve.virtualQuote === 0n) return 0;
  return Number(curve.virtualQuote) / Number(curve.virtualToken);
}

function nextClientId(state: BotState): string {
  state.orderCounter += 1;
  return "o" + String(state.orderCounter);
}

function getCurve(state: BotState, mint: Pubkey, slot: number): CurveState {
  let curve = state.curves.get(mint);
  if (curve === undefined) {
    curve = {
      mint,
      createdSlot: null,
      complete: false,
      virtualToken: 0n,
      virtualQuote: 0n,
      realSol: 0n,
      reservesSlot: slot,
      tape: [],
      lastBigSellSlot: -1,
    };
    state.curves.set(mint, curve);
  }
  return curve;
}

// Fold one batch into the state: fills clear pending orders, the account refreshes
// positions, marks refresh reserves, and events extend tapes / mark completion.
function applyBatch(state: BotState, batch: BatchMsg): void {
  state.batchesSeen += 1;
  for (const fill of batch.fills) {
    if (fill.side === "buy") state.pendingBuyMints.delete(fill.mint);
    else state.pendingSellMints.delete(fill.mint);
    if (fill.side === "sell" && fill.status === "filled") state.roundTripped.add(fill.mint);
  }
  state.cashLamports = BigInt(batch.account.cash_lamports);
  const fresh = new Map<Pubkey, HeldPosition>();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    const old = state.positions.get(p.mint);
    const cost = BigInt(p.cost_lamports);
    fresh.set(p.mint, {
      mint: p.mint,
      tokens,
      costLamports: cost,
      entrySlot: old !== undefined ? old.entrySlot : batch.slot,
      peakRatio: old !== undefined ? old.peakRatio : 1,
    });
  }
  state.positions = fresh;
  for (const mark of batch.marks) {
    const curve = state.curves.get(mark.mint);
    if (curve === undefined || mark.slot < curve.reservesSlot) continue;
    curve.virtualToken = BigInt(mark.virtual_token_reserves);
    curve.virtualQuote = BigInt(mark.virtual_quote_reserves);
    curve.realSol = BigInt(mark.real_quote_reserves);
    curve.reservesSlot = mark.slot;
  }
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      const curve = getCurve(state, ev.mint, ev.slot);
      if (curve.createdSlot === null) curve.createdSlot = ev.slot;
    } else if (ev.event === "TradeEvent") {
      const curve = getCurve(state, ev.mint, ev.slot);
      const vt = BigInt(ev.virtual_token_reserves);
      const vq = BigInt(ev.virtual_sol_reserves);
      curve.virtualToken = vt;
      curve.virtualQuote = vq;
      curve.realSol = BigInt(ev.real_sol_reserves);
      curve.reservesSlot = ev.slot;
      const price = vt === 0n || vq === 0n ? 0 : Number(vq) / Number(vt);
      const sol = BigInt(ev.sol_amount);
      curve.tape.push({ slot: ev.slot, price, isBuy: ev.is_buy, solLamports: sol, user: ev.user });
      if (curve.tape.length > 40) curve.tape.splice(0, curve.tape.length - 40);
      if (!ev.is_buy && sol >= BIG_SELL_LAMPORTS) curve.lastBigSellSlot = ev.slot;
    } else {
      const curve = getCurve(state, ev.mint, ev.slot);
      curve.complete = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Steps 5 and 6 — exit and entry rules (implemented below the loop).
// ---------------------------------------------------------------------------

function decideOrders(state: BotState, batch: BatchMsg): OrderOut[] {
  return decideOrdersImpl(state, batch);
}

// ---------------------------------------------------------------------------
// Step 5 — Exit rules: take-profit, stop-loss, trailing stop, big-sell, time.
// A position is sold whole, never partially: partial sells pay the fixed tx fee
// again for no benefit and complicate the round-trip count.
// ---------------------------------------------------------------------------

function exitOrders(state: BotState, batch: BatchMsg): OrderOut[] {
  const orders: OrderOut[] = [];
  for (const pos of state.positions.values()) {
    if (state.pendingSellMints.has(pos.mint)) continue;
    const curve = state.curves.get(pos.mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve);
    if (price <= 0 || pos.costLamports <= 0n) continue;
    // Mark value = tokens held * current price, in lamports.
    const valueLamports = BigInt(Math.floor(Number(pos.tokens) * price));
    const ratio = Number(valueLamports) / Number(pos.costLamports);
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const heldSlots = batch.slot - pos.entrySlot;
    let reason = "";
    if (ratio >= TAKE_PROFIT) reason = "take-profit";
    else if (ratio <= STOP_LOSS) reason = "stop-loss";
    else if (pos.peakRatio >= TRAIL_ARM && ratio <= pos.peakRatio * TRAIL_GIVEBACK) reason = "trailing-stop";
    else if (heldSlots >= MAX_HOLD_SLOTS) reason = "time-limit";
    else if (curve.lastBigSellSlot >= pos.entrySlot && batch.slot - curve.lastBigSellSlot <= 10) reason = "big-sell";
    if (reason === "") continue;
    orders.push({
      side: "sell",
      client_id: nextClientId(state),
      mint: pos.mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    state.cooldownUntil.set(pos.mint, batch.slot + COOLDOWN_SLOTS);
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Step 6 — Entry rules: maturity, flow, breadth of buyers, price shape, size.
// A curve is bought only when its recent tape shows several distinct buyers
// pushing net SOL in, the price up a healthy but not vertical amount and sitting
// near its window high. One buy per curve per batch, sized at the target unless
// the 1%-of-real-reserve cap binds; below the minimum buy the curve is skipped.
// ---------------------------------------------------------------------------

interface WindowStats {
  firstPrice: number;
  lastPrice: number;
  highPrice: number;
  netFlowLamports: bigint;
  buyCount: number;
  tradeCount: number;
  buyers: Set<Pubkey>;
  spanSlots: number;
}

function windowStats(curve: CurveState): WindowStats | null {
  const tape = curve.tape.slice(-WINDOW_TRADES);
  if (tape.length < 10) return null;
  let highPrice = 0;
  let netFlow = 0n;
  let buyCount = 0;
  const buyers = new Set<Pubkey>();
  for (const t of tape) {
    if (t.price > highPrice) highPrice = t.price;
    if (t.isBuy) {
      netFlow += t.solLamports;
      buyCount += 1;
      buyers.add(t.user);
    } else {
      netFlow -= t.solLamports;
    }
  }
  return {
    firstPrice: tape[0].price,
    lastPrice: tape[tape.length - 1].price,
    highPrice,
    netFlowLamports: netFlow,
    buyCount,
    tradeCount: tape.length,
    buyers,
    spanSlots: tape[tape.length - 1].slot - tape[0].slot,
  };
}

function entryOrders(state: BotState, batch: BatchMsg): OrderOut[] {
  const orders: OrderOut[] = [];
  // The breadth fallback loosens the bars once the run is well under way and the
  // 20-coin guardrail is at risk; it is a fixed function of batches seen and
  // coins round-tripped, never of the clock or of randomness.
  const fallback =
    state.batchesSeen > FALLBACK_AFTER_BATCHES && state.roundTripped.size < FALLBACK_MIN_COINS;
  const minBuyers = fallback ? 3 : MIN_BUYERS;
  const minNetFlow = fallback ? MIN_NET_FLOW_LAMPORTS / 2n : MIN_NET_FLOW_LAMPORTS;
  const minPriceUp = fallback ? 0.015 : MIN_PRICE_UP;
  const openCount = state.positions.size + state.pendingBuyMints.size;
  if (openCount >= Math.min(MAX_OPEN_POSITIONS, state.maxOpenPositions)) return orders;
  if (state.cashLamports < TARGET_BUY_LAMPORTS) return orders;
  // Insertion order is deterministic: curves are visited in first-seen order.
  for (const curve of state.curves.values()) {
    if (orders.length >= MAX_ENTRIES_PER_BATCH) break;
    if (curve.complete) continue;
    if (state.positions.has(curve.mint)) continue;
    if (state.pendingBuyMints.has(curve.mint)) continue;
    if ((state.entriesUsed.get(curve.mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
    const cooldown = state.cooldownUntil.get(curve.mint) ?? -1;
    if (batch.slot < cooldown) continue;
    const age = curve.createdSlot === null ? curve.tape.length : batch.slot - curve.createdSlot;
    if (age < MIN_AGE_SLOTS && curve.tape.length < 12) continue;
    if (curve.realSol < MIN_REAL_SOL_LAMPORTS || curve.realSol > MAX_REAL_SOL_LAMPORTS) continue;
    const stats = windowStats(curve);
    if (stats === null) continue;
    // The rise must be sustained over time, not a burst inside a few slots.
    if (stats.spanSlots < MIN_WINDOW_SPAN_SLOTS) continue;
    if (stats.firstPrice <= 0 || stats.lastPrice <= 0) continue;
    const priceUp = stats.lastPrice / stats.firstPrice - 1;
    if (priceUp < minPriceUp || priceUp > MAX_PRICE_UP) continue;
    if (stats.lastPrice < stats.highPrice * NEAR_HIGH) continue;
    if (stats.buyers.size < minBuyers) continue;
    if (stats.buyCount < stats.tradeCount * MIN_BUY_SHARE) continue;
    if (stats.netFlowLamports < minNetFlow) continue;
    // Size: the target, capped at 1% of the curve's real SOL reserve (the
    // harness rejects anything larger), and never below the minimum buy.
    const capLamports = (curve.realSol * BigInt(state.maxOrderBps)) / 10000n;
    const size = TARGET_BUY_LAMPORTS < capLamports ? TARGET_BUY_LAMPORTS : capLamports;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (size > state.cashLamports) continue;
    orders.push({
      side: "buy",
      client_id: nextClientId(state),
      mint: curve.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    state.entriesUsed.set(curve.mint, (state.entriesUsed.get(curve.mint) ?? 0) + 1);
    state.cashLamports -= size;
    if (state.positions.size + state.pendingBuyMints.size + orders.length >= Math.min(MAX_OPEN_POSITIONS, state.maxOpenPositions)) break;
  }
  return orders;
}

// Exits are decided before entries so a freed slot can be reused in the same batch.
function decideOrdersImpl(state: BotState, batch: BatchMsg): OrderOut[] {
  const exits = exitOrders(state, batch);
  const entries = entryOrders(state, batch);
  return exits.concat(entries);
}

// ---------------------------------------------------------------------------
// Step 7 — The stdin/stdout loop: one JSON line in, one reply out, exit on done.
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: BotState | null = null;
  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stderr.write("ignoring non-JSON input line\n");
      continue;
    }
    const type = (msg as { type?: unknown }).type;
    if (type === "hello") {
      state = newState(msg as HelloMsg);
    } else if (type === "batch") {
      if (state === null) throw new Error("batch before hello");
      const batch = msg as BatchMsg;
      applyBatch(state, batch);
      const orders = decideOrders(state, batch).slice(0, MAX_ORDERS_PER_BATCH);
      for (const order of orders) {
        if (order.side === "buy") state.pendingBuyMints.add(order.mint);
        else state.pendingSellMints.add(order.mint);
      }
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (type === "done") {
      return;
    }
  }
}

main().catch((err: unknown) => {
  process.stderr.write("fatal: " + String(err) + "\n");
  process.exit(1);
});
