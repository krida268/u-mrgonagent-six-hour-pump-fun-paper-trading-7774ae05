// Six-Hour Pump.fun Paper Trading Sprint — breakout + pyramid bot.
//
// Protocol: agent-fun/replay/v2 over stdin/stdout (NDJSON).
//   harness -> bot: hello once, then one batch per slot with universe events,
//                   then done. bot -> harness: exactly one reply per batch,
//                   echoing its seq, before the next batch arrives.
// A reply is { type: "reply", seq, orders: [] }; a buy spends quote_lamports
// (SOL, curve fees included), a sell sells token_amount tokens. Orders decided
// on the batch for slot s fill at s + latency_slots (2).
//
// Strategy — "breakout + pyramid", written from scratch for this sprint:
//   * Entry: a coin 30-600 slots old breaks above its 200-slot high by >=2%,
//     with buy flow dominating (>=2x sell flow over the last 50 slots and
//     >=0.2 SOL of buys) and the 300-slot trend still up >=5%. Buy 0.03 SOL
//     (clamped to 0.8% of the real SOL reserve, never below 0.01 SOL).
//   * Pyramid: one add of 0.02 SOL when the price is +25% over the entry.
//   * Exits: stop-loss -20% from entry; sell half at +50%; sell the rest at
//     +150% or on a -30% trailing stop from the peak after the half is taken;
//     flatten after 1500 slots. One entry per mint, ever.
//   * Guardrails respected: max 5 open positions, <=16 orders per batch,
//     buys capped at 1% of real reserve per mint per reply, no shorts.
// Everything here is a deterministic function of the batches: no randomness,
// no clock, no network, so two runs produce byte-identical action logs.

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BUY_SIZE = 30_000_000n; // 0.03 SOL per entry
const ADD_SIZE = 20_000_000n; // 0.02 SOL pyramid add
const MIN_BUY = 10_000_000n; // 0.01 SOL (guardrail round-trip floor)
const MAX_OPEN = 5;
const MAX_ORDERS_PER_BATCH = 16;
const ENTRY_AGE_MIN = 30;
const ENTRY_AGE_MAX = 600;
const MAX_HOLD_SLOTS = 1500;
const BUY_SLIPPAGE_BPS = 500; // 5%: tight on buys, so we never chase a runaway fill
const SELL_SLIPPAGE_BPS = 2000; // 20%: loose on sells, so a falling coin still exits

type Sample = { slot: number; price: number; realSol: bigint };
type Flow = { slot: number; buy: boolean; sol: bigint };

type MintState = {
  mint: string;
  createdSlot: number;
  samples: Sample[];
  flows: Flow[];
  completed: boolean;
  entered: boolean;
  added: boolean;
  exited: boolean;
  halfTaken: boolean;
  entryCost: bigint; // lamports spent on tokens bought (fees included)
  entryTokens: bigint; // tokens bought in total
  entryPrice: number; // lamports per token, cost basis
  peakPrice: number;
  entrySlot: number;
};

const mints = new Map<string, MintState>();
let orderCounter = 0;
let hello: any = null;
let txFee = 105_000n; // base 5000 + priority 100000 lamports per order
let maxOpen = MAX_OPEN;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  if (t <= 0) return 0;
  return q / t;
}

function stateFor(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      createdSlot: slot,
      samples: [],
      flows: [],
      completed: false,
      entered: false,
      added: false,
      exited: false,
      halfTaken: false,
      entryCost: 0n,
      entryTokens: 0n,
      entryPrice: 0,
      peakPrice: 0,
      entrySlot: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function prune(s: MintState, slot: number): void {
  const keepFrom = slot - 2000;
  while (s.samples.length > 0 && s.samples[0].slot < keepFrom) s.samples.shift();
  while (s.flows.length > 0 && s.flows[0].slot < slot - 400) s.flows.shift();
}

function lastPrice(s: MintState): number {
  return s.samples.length > 0 ? s.samples[s.samples.length - 1].price : 0;
}

function lastRealSol(s: MintState): bigint {
  return s.samples.length > 0 ? s.samples[s.samples.length - 1].realSol : 0n;
}

// Highest price over the 200-slot window ENDING 20 slots ago: the breakout
// compares today's price against a high the coin set at least 20 slots
// earlier, so a steady climber can actually break out (measuring against
// the immediately preceding slots would demand a 2% jump in a single slot).
function high200(s: MintState, slot: number): number {
  let high = 0;
  for (let i = s.samples.length - 1; i >= 0; i--) {
    const sm = s.samples[i];
    if (sm.slot > slot - 20) continue;
    if (sm.slot < slot - 220) break;
    if (sm.price > high) high = sm.price;
  }
  return high;
}

// Price of the latest sample at or before slot-300 (oldest sample if none).
function trendRef(s: MintState, slot: number): number {
  let ref = 0;
  for (let i = s.samples.length - 1; i >= 0; i--) {
    const sm = s.samples[i];
    if (sm.slot <= slot - 300) {
      ref = sm.price;
      break;
    }
    ref = sm.price; // oldest seen so far; overwritten by older samples
  }
  return ref;
}

// Buy/sell SOL volume over the last 50 slots (inclusive of current slot).
function flow50(s: MintState, slot: number): { buy: bigint; sell: bigint } {
  let buy = 0n;
  let sell = 0n;
  for (let i = s.flows.length - 1; i >= 0; i--) {
    const f = s.flows[i];
    if (f.slot < slot - 50) break;
    if (f.buy) buy += f.sol;
    else sell += f.sol;
  }
  return { buy, sell };
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  let cash = BigInt(batch.account?.cash_lamports ?? "0");
  let reserved = 0n;

  // --- 1. Absorb this slot's events into per-mint history. ---
  const touched = new Set<string>();
  for (const ev of batch.events ?? []) {
    const mint: string = ev.mint;
    if (!mint) continue;
    touched.add(mint);
    const s = stateFor(mint, slot);
    if (ev.event === "CreateEvent") {
      s.createdSlot = slot;
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (p > 0) s.samples.push({ slot, price: p, realSol: BigInt(ev.real_token_reserves ?? "0") });
    } else if (ev.event === "TradeEvent") {
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (p > 0) {
        s.samples.push({ slot, price: p, realSol: BigInt(ev.real_quote_reserves ?? "0") });
      }
      s.flows.push({ slot, buy: ev.is_buy === true, sol: BigInt(ev.sol_amount ?? "0") });
    } else if (ev.event === "CompleteEvent") {
      s.completed = true;
    }
    prune(s, slot);
  }

  // --- 2. Reconcile fills: update cost basis, peaks, and exited flags. ---
  const held = new Map<string, bigint>(); // mint -> tokens held (authoritative)
  for (const pos of batch.account?.positions ?? []) {
    held.set(pos.mint, BigInt(pos.token_amount));
  }
  for (const fill of batch.fills ?? []) {
    const s = mints.get(fill.mint);
    if (!s) continue;
    const tokens = BigInt(fill.token_amount ?? "0");
    const quote = BigInt(fill.quote_lamports ?? "0");
    if (fill.status !== "filled") continue;
    if (fill.side === "buy") {
      s.entered = true;
      s.entryCost += quote;
      s.entryTokens += tokens;
      if (s.entryTokens > 0n) {
        s.entryPrice = Number(s.entryCost) / Number(s.entryTokens);
        if (s.peakPrice < s.entryPrice) s.peakPrice = s.entryPrice;
      }
      if (s.entrySlot === 0) s.entrySlot = fill.decided_slot;
    } else {
      // A sell (ours, or a harness close: _complete/_flatten/_writeoff).
      s.entryTokens -= tokens;
      if (s.entryTokens <= 0n) {
        s.entryTokens = 0n;
        s.exited = true;
      }
    }
  }
  // A mint the account no longer holds is closed, whatever the fills said.
  for (const [mint, s] of mints) {
    if (s.entered && !held.has(mint)) {
      s.exited = true;
      s.entryTokens = 0n;
    }
  }

  // --- 3. Current prices for held mints, from the batch marks. ---
  const markPrice = new Map<string, number>();
  for (const m of batch.marks ?? []) {
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) markPrice.set(m.mint, p);
  }
  for (const [mint, s] of mints) {
    if (!s.entered || s.exited) continue;
    const p = markPrice.get(mint) ?? lastPrice(s);
    if (p > s.peakPrice) s.peakPrice = p;
  }

  const push = (order: any, cost: bigint): boolean => {
    if (orders.length >= MAX_ORDERS_PER_BATCH) return false;
    if (reserved + cost > cash) return false;
    reserved += cost;
    orders.push(order);
    return true;
  };
  const nextId = (): string => {
    orderCounter += 1;
    return `o${orderCounter}`;
  };

  // --- 4. Exits and pyramid adds for held positions. ---
  for (const [mint, tokens] of held) {
    if (tokens <= 0n) continue;
    const s = mints.get(mint);
    if (!s || s.entryPrice <= 0) continue;
    const price = markPrice.get(mint) ?? lastPrice(s);
    if (price <= 0) continue;
    const entry = s.entryPrice;
    const sellAll = (): void => {
      push(
        { side: "sell", client_id: nextId(), mint, token_amount: tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS },
        txFee,
      );
    };
    if (price <= entry * 0.8) {
      sellAll(); // stop-loss -20%
    } else if (!s.halfTaken && price >= entry * 1.5) {
      const half = tokens / 2n;
      if (half > 0n) {
        if (push({ side: "sell", client_id: nextId(), mint, token_amount: half.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS }, txFee)) {
          s.halfTaken = true;
        }
      }
    } else if (s.halfTaken && price <= s.peakPrice * 0.7) {
      sellAll(); // trailing stop -30% from the peak
    } else if (price >= entry * 2.5) {
      sellAll(); // take the rest at +150%
    } else if (s.entrySlot > 0 && slot - s.entrySlot > MAX_HOLD_SLOTS) {
      sellAll(); // max hold reached
    } else if (!s.added && !s.halfTaken && price >= entry * 1.25) {
      // Pyramid add: one extra buy at +25%.
      const realSol = lastRealSol(s);
      let size = ADD_SIZE;
      if (realSol > 0n) {
        const cap = (realSol * 8n) / 1000n; // 0.8% of real reserve, under the 1% cap
        if (cap < size) size = cap;
      }
      if (size >= MIN_BUY && push({ side: "buy", client_id: nextId(), mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS }, size + txFee)) {
        s.added = true;
      }
    }
  }

  // --- 5. New entries: only mints with events in this batch. ---
  const openCount = held.size;
  if (openCount < maxOpen) {
    for (const mint of touched) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (held.size >= maxOpen) break;
      const s = mints.get(mint);
      if (!s || s.entered || s.exited || s.completed) continue;
      const age = slot - s.createdSlot;
      if (age < ENTRY_AGE_MIN || age > ENTRY_AGE_MAX) continue;
      const price = lastPrice(s);
      if (price <= 0) continue;
      const high = high200(s, slot);
      if (high <= 0 || price < high * 1.02) continue; // needs a 200-slot-high breakout
      const ref = trendRef(s, slot);
      if (ref <= 0 || price < ref * 1.05) continue; // 300-slot trend must still be up
      const flow = flow50(s, slot);
      if (flow.buy < 200_000_000n) continue; // >= 0.2 SOL of buys in 50 slots
      if (flow.buy < flow.sell * 2n) continue; // buys must dominate sells 2:1
      const realSol = lastRealSol(s);
      let size = BUY_SIZE;
      if (realSol > 0n) {
        const cap = (realSol * 8n) / 1000n;
        if (cap < size) size = cap;
      }
      if (size < MIN_BUY) continue;
      if (push({ side: "buy", client_id: nextId(), mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS }, size + txFee)) {
        s.entered = true;
        s.entrySlot = slot;
        held.set(mint, 0n); // reserve the slot; tokens land 2 slots later
      }
    }
  }

  // --- 6. Periodic cleanup of dead, unheld mint state (bounded memory). ---
  if (batch.seq % 5000 === 0) {
    for (const [mint, s] of mints) {
      const lastSlot = s.samples.length > 0 ? s.samples[s.samples.length - 1].slot : s.createdSlot;
      if (!held.has(mint) && (s.completed || slot - lastSlot > 2000)) mints.delete(mint);
    }
  }

  return orders;
}

async function main(): Promise<void> {
  let buffer = "";
  let done = false;
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line.length === 0) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "hello") {
        hello = msg;
        if (msg.caps?.max_open_positions) maxOpen = msg.caps.max_open_positions;
        if (msg.fees) {
          txFee = BigInt(msg.fees.base_fee_lamports ?? "5000") + BigInt(msg.fees.priority_fee_lamports ?? "100000");
        }
      } else if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        done = true;
        break;
      }
    }
    if (done) break;
  }
}

main().catch(() => process.exit(1));
