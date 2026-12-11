// Pump.fun Paper Sprint entry — a two-mode launch trader for agent-fun/replay/v2.
//
// Idea, in one paragraph: almost every pump.fun coin bleeds out, a few run hard, and
// the fees (95 + 30 bps a side, plus a flat tx fee) eat any strategy that churns.
// So this bot only buys coins that have already shown somebody else wants them
// (price already up from the create price, real SOL in the curve, several distinct
// buyers, no creator dump), buys small, takes the first profit quickly, and gets
// out — by stop, trailing stop, stall rule, or a short max hold — before the bleed
// compounds. Two entry modes share the five position slots:
//
//   Mode A — early sniper. A coin in its first few slots after creation, already
//   up 20–200% from its create price, with a small creator buy and at most a
//   handful of early buyers. Stake 0.02 SOL, one buy per coin, at most three
//   such positions at once.
//
//   Mode B — survivor momentum. A coin that is still alive 50–500 slots after
//   creation, still up 10–200% from create, with positive net flow over the
//   last 50 slots. Stake 0.05 SOL, at most two such positions at once. These
//   are the coins that did not instantly die; they lose the least per trade
//   on the dev window.
//
// Exits are the same shape in both modes, with per-mode numbers: sell half at
// the first take-profit (+10%), let the rest run to a second target, cut at a
// hard stop, trail the peak once the first target is hit, never let a winner
// turn into a loser after the first take-profit (breakeven guard), and dump a
// position that has not moved after its stall window. A creator sell while
// holding is an exit in both modes.
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O, no
// network, nothing read outside this repository. Deterministic: the same input
// batches always produce the same orders.

import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunables. Every number below was picked by sweeping the kit's dev dataset
// offline and then confirming with `grade-local`; see README for the numbers.
// ---------------------------------------------------------------------------

const LAMPORT = 1n;
const SOL = 1_000_000_000n * LAMPORT;

// Curve fees the bot pays on every fill (protocol 95 + creator 30 bps).
const FEE_BPS = 125n;

// --- Mode A: early sniper ---------------------------------------------------
const A_MAX_AGE = 3; // slots after the CreateEvent
const A_STAKE = 20_000_000n * LAMPORT; // 0.02 SOL
const A_MIN_REAL = 300_000_000n * LAMPORT; // 0.3 SOL in the curve
const A_MAX_REAL = 30_000_000_000n * LAMPORT; // 30 SOL
const A_MAX_DEV_BUY = 2_500_000_000n * LAMPORT; // 2.5 SOL
const A_MAX_BUYERS = 3;
const A_MIN_RUNUP_BPS = 12_000; // price already +20% over create
const A_MAX_RUNUP_BPS = 30_000; // ... but not already +200%
const A_MAX_CONCURRENT = 3;

// --- Mode B: survivor momentum ----------------------------------------------
const B_MIN_AGE = 50;
const B_MAX_AGE = 500;
const B_STAKE = 50_000_000n * LAMPORT; // 0.05 SOL
const B_MIN_TRADES = 3;
const B_MIN_BUYERS = 2;
const B_MAX_BUYERS = 3;
const B_MIN_REAL = 300_000_000n * LAMPORT; // 0.3 SOL in the curve
const B_MAX_REAL = 30_000_000_000n * LAMPORT; // 30 SOL
const B_MAX_DEV_BUY = 2_500_000_000n * LAMPORT; // 2.5 SOL
const B_MIN_RUNUP_BPS = 11_000; // price already +10% over create
const B_MAX_RUNUP_BPS = 30_000;
const B_FLOW_WINDOW = 50; // slots
const B_MIN_FLOW = 100_000_000n * LAMPORT; // +0.1 SOL net flow
const B_MAX_CONCURRENT = 2;

// --- Exits, per mode ---------------------------------------------------------
interface ExitPlan {
  tp1Bps: number; // first take-profit: sell half here
  tp2Bps: number; // second take-profit: sell the rest here
  slBps: number; // hard stop under cost
  trailArmBps: number; // trailing stop arms once up this far
  trailBps: number; // ... then exits on a fall this far from the peak
  maxHold: number; // slots, then out regardless
  stallAfter: number; // slots, then out if still below stallProfitBps
  stallProfitBps: number;
}

const A_EXITS: ExitPlan = {
  tp1Bps: 1_000, // +10%
  tp2Bps: 3_000, // +30%
  slBps: 2_000, // -20%
  trailArmBps: 1_000,
  trailBps: 500, // -5% from peak
  maxHold: 100,
  stallAfter: 50,
  stallProfitBps: 500, // +5%
};

const B_EXITS: ExitPlan = {
  tp1Bps: 1_000, // +10%
  tp2Bps: 5_000, // +50%
  slBps: 1_500, // -15%
  trailArmBps: 1_000,
  trailBps: 500, // -5% from peak
  maxHold: 100,
  stallAfter: 1_000_000, // off: survivors already proved they move
  stallProfitBps: 0,
};

// Smallest single buy worth paying the tx fee for; also the guardrail's
// round-trip floor (0.01 SOL).
const MIN_BUY = 10_000_000n * LAMPORT;

// Slippage allowance on buys and sells (bps). 100% means a fill is almost
// never refused for moving in the two slots of latency; the stop logic, not
// the slippage check, is what gets us out.
const SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------------------
// Per-coin tape, built from the batches as they arrive.
// ---------------------------------------------------------------------------

interface TapeTick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: TapeTick[];
  /** Never buy this coin again (bought, exited, filtered out, completed). */
  done: boolean;
  complete: boolean;
}

type Mode = 'A' | 'B';

interface Held {
  mode: Mode;
  plan: ExitPlan;
  openedSlot: number;
  /** Tx fees paid on this position's fills so far. */
  txPaid: bigint;
  /** Best net value (after one tx fee) seen since open / since TP1. */
  best: bigint;
  tookTp1: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Price now over the create price, in bps (10000 = unchanged). */
function runupBps(c: Coin, vq: bigint, vt: bigint): bigint {
  if (vt <= 0n || c.vt0 <= 0n || c.vq0 <= 0n) return BPS;
  return (vq * c.vt0 * BPS) / (vt * c.vq0);
}

/** Net lamports bought minus sold, over the last `window` slots. */
function recentFlow(c: Coin, slot: number, window: number): bigint {
  const from = slot - window;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
  return net;
}

function createBot() {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with one of our sells in flight. */
  const selling = new Set<Pubkey>();
  /** Buy client_id -> mode, so a fill tells us which plan the position gets. */
  const buyMode = new Map<string, Mode>();
  let nextId = 1;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  function openCountByMode(state: BotState, mode: Mode): number {
    let n = 0;
    for (const mint of state.positions.keys()) {
      if (held.get(mint)?.mode === mode) n++;
    }
    for (const [id, p] of state.pending) {
      if (p.order.side === 'buy' && buyMode.get(id) === mode) n++;
    }
    return n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    readEvents(batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }

    // Fold fills into our position book. The harness's own closes have
    // client_ids starting with '_'.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      if (f.side === 'buy' && f.status === 'filled') {
        const mode = buyMode.get(f.client_id) ?? 'A';
        const h = held.get(f.mint);
        if (h === undefined) {
          held.set(f.mint, {
            mode,
            plan: mode === 'A' ? A_EXITS : B_EXITS,
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            tookTp1: false,
          });
        } else {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
      } else if (f.side === 'sell' && f.status !== 'rejected') {
        const h = held.get(f.mint);
        if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      }
      if (f.status === 'filled' && f.side === 'sell') {
        // A sell that emptied the position leaves nothing held.
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          selling.delete(f.mint);
        }
      }
    }
    for (const mint of [...selling]) {
      if (!hasPendingSell(state, mint)) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
        held.delete(mint);
      }
    }

    // ---- Exits first: never let a loser sit while a new coin is bought. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        // Position we do not recognise (should not happen): track it with
        // mode A's plan so it still gets managed.
        h = { mode: 'A', plan: A_EXITS, openedSlot: state.slot, txPaid: tx, best: 0n, tookTp1: false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const plan = h.plan;
      // Value if sold now, net of the one tx fee the sell would pay.
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      // Cost of the tokens still held, plus tx fees already paid on them.
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;

      let exitAll = false;
      let exitHalf = false;
      if (basis > 0n) {
        // First take-profit: bank half, then the rest plays with house money.
        if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(plan.tp1Bps))) {
          exitHalf = true;
        }
        // Second take-profit, hard stop, trailing stop, breakeven guard.
        if (value * BPS >= basis * (BPS + BigInt(plan.tp2Bps))) exitAll = true;
        if (value * BPS <= basis * (BPS - BigInt(plan.slBps))) exitAll = true;
        if (
          h.best * BPS >= basis * (BPS + BigInt(plan.trailArmBps)) &&
          value * BPS <= h.best * (BPS - BigInt(plan.trailBps))
        ) {
          exitAll = true;
        }
        if (h.tookTp1 && value <= basis) exitAll = true; // breakeven guard
      }
      if (state.slot - h.openedSlot >= plan.maxHold) exitAll = true;
      if (
        state.slot - h.openedSlot >= plan.stallAfter &&
        basis > 0n &&
        value * BPS < basis * (BPS + BigInt(plan.stallProfitBps))
      ) {
        exitAll = true;
      }
      if (c !== undefined && c.devSold) exitAll = true; // creator sold: leave
      if (c !== undefined && c.complete) exitAll = true;

      if (exitHalf && !exitAll) {
        const half = pos.token_amount / 2n;
        if (half > 0n && half < pos.token_amount) {
          const id = `s${nextId++}`;
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
          selling.add(mint);
          h.tookTp1 = true;
          h.best = 0n; // re-arm the trailing stop on the remaining half
          continue;
        }
      }
      if (!exitAll) continue;
      const id = `s${nextId++}`;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // ---- Entries. ----
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete) continue;
      if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;

      const age = state.slot - c.createSlot;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;

      // Pick the mode. A coin only gets one shot: once its age passes the
      // sniper window it can still qualify as a survivor, but a coin that
      // failed either mode's filters is left alone.
      let mode: Mode | null = null;
      let stake = 0n;
      if (age <= A_MAX_AGE) {
        if (openCountByMode(state, 'A') >= A_MAX_CONCURRENT) continue;
        const rq = curve.real_quote_reserves;
        if (rq < A_MIN_REAL || rq > A_MAX_REAL) continue;
        if (c.devBuy > A_MAX_DEV_BUY) continue;
        if (c.buyers.size > A_MAX_BUYERS) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const runup = runupBps(c, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (runup < BigInt(A_MIN_RUNUP_BPS) || runup > BigInt(A_MAX_RUNUP_BPS)) continue;
        if (c.bought > 0n && c.soldByOthers > c.bought) continue; // others already net sellers: skip
        mode = 'A';
        stake = A_STAKE;
      } else if (age >= B_MIN_AGE && age <= B_MAX_AGE) {
        if (openCountByMode(state, 'B') >= B_MAX_CONCURRENT) continue;
        const rq = curve.real_quote_reserves;
        if (rq < B_MIN_REAL || rq > B_MAX_REAL) continue;
        if (c.devBuy > B_MAX_DEV_BUY) continue;
        if (c.trades < B_MIN_TRADES || c.buyers.size < B_MIN_BUYERS || c.buyers.size > B_MAX_BUYERS) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        if (c.bought > 0n && c.soldByOthers > c.bought) continue; // others already net sellers: skip
        const runup = runupBps(c, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (runup < BigInt(B_MIN_RUNUP_BPS) || runup > BigInt(B_MAX_RUNUP_BPS)) continue;
        if (recentFlow(c, state.slot, B_FLOW_WINDOW) < B_MIN_FLOW) continue;
        mode = 'B';
        stake = B_STAKE;
      } else {
        // Too old for the sniper, too young for momentum: leave it alone
        // until its age reaches the momentum window.
        continue;
      }
      if (mode === null) continue;

      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = stake < maxBuy ? stake : maxBuy;
      if (amount < MIN_BUY) continue;
      if (free < amount + tx * 2n) continue;
      const id = `${mode.toLowerCase()}${nextId++}`;
      buyMode.set(id, mode);
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
      free -= amount + tx;
      c.done = true; // one buy per coin, whatever the fill does
    }

    return orders;
  }

  return { onBatch };
}

await runBot(createBot());
