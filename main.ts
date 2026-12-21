// Pump.fun 6H paper sprint bot, Dec 21 round (v2: tuned strong-coin short holds).
// Protocol: agent-fun/replay/v2. Reads hello/batch/done lines on stdin,
// replies to every batch with orders on stdout. Deterministic: no clock,
// no randomness; decisions depend only on the event stream.
//
// Strategy: enter only on a fresh cross up through 3.0x the creation price
// with at least 5 distinct buyers (broad demand, not one wallet painting
// the curve). One round trip per coin. Add once on a fresh 5x cross while
// in profit. Exit on +28% take profit, -9% stop loss, 140-slot time stop,
// or a stall (no new peak for 60 slots without much profit). If round-trip
// progress falls behind the 20-coin guardrail pace for a 6-hour window,
// relax the entry multiple in tiers with smaller size so the guardrail is
// met without giving the main book away.
import { createInterface } from "node:readline";

type Coin = {
  mint: string;
  createPrice: number;
  price: number;
  multiple: number;
  buyers: Set<string>;
  realReserve: number;
  createSlot: number;
  lastSlot: number;
  crossedAt: Map<number, number>; // threshold -> slot of fresh cross up
  complete: boolean;
};

type Position = {
  mint: string;
  state: "pendingBuy" | "open" | "pendingSell";
  orderSlot: number;
  entrySlot: number;
  addedOn: boolean;
  peakMultiple: number;
  peakSlot: number;
};

const LAMPORTS = 1_000_000_000;
const ENTRY_MULTIPLE = 3.0;
const ADD_MULTIPLE = 5.0;
const MIN_BUYERS = 5;
const TARGET_SOL = 0.38;
const ADD_SOL = 0.28;
const TAKE_PROFIT = 0.28;
const STOP_LOSS = -0.09;
const TIME_STOP_SLOTS = 140;
const STALL_SLOTS = 60;
const MAX_OPEN = 5;
const CROSS_FRESH_SLOTS = 30;
const MAX_COIN_AGE_SLOTS = 6000;
// Guardrail pacing: 20 round trips inside a 6h window (~54000 slots).
const PACE_WINDOW_SLOTS = 45000;
const PACE_TARGET = 20;

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const traded = new Set<string>();
let orderSeq = 0;
let cash = 10 * LAMPORTS;
let firstSlot: number | null = null;
let completedRoundTrips = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  return t > 0 ? q / t : 0;
}

function notePrice(c: Coin, p: number, slot: number): void {
  if (!(p > 0)) return;
  const before = c.multiple;
  c.price = p;
  c.multiple = p / c.createPrice;
  for (const th of [1.4, 1.8, 2.4, ENTRY_MULTIPLE, ADD_MULTIPLE]) {
    if (before < th && c.multiple >= th) c.crossedAt.set(th, slot);
  }
}

function handleEvent(ev: any, slot: number): void {
  if (ev.event === "CreateEvent") {
    const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    if (p > 0 && !coins.has(ev.mint)) {
      coins.set(ev.mint, {
        mint: ev.mint,
        createPrice: p,
        price: p,
        multiple: 1,
        buyers: new Set(),
        realReserve: 0,
        createSlot: slot,
        lastSlot: slot,
        crossedAt: new Map(),
        complete: false,
      });
    }
    return;
  }
  if (ev.event === "CompleteEvent") {
    const c = coins.get(ev.mint);
    if (c) c.complete = true;
    return;
  }
  if (ev.event === "TradeEvent") {
    let c = coins.get(ev.mint);
    if (!c) {
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (!(p > 0)) return;
      c = {
        mint: ev.mint,
        createPrice: p,
        price: p,
        multiple: 1,
        buyers: new Set(),
        realReserve: Number(ev.real_quote_reserves ?? 0),
        createSlot: slot,
        lastSlot: slot,
        crossedAt: new Map(),
        complete: false,
      };
      coins.set(ev.mint, c);
    }
    notePrice(c, priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves), slot);
    c.realReserve = Number(ev.real_quote_reserves ?? c.realReserve);
    c.lastSlot = slot;
    if (ev.is_buy) c.buyers.add(ev.user);
  }
}

function handleFills(batch: any): void {
  for (const fill of batch.fills ?? []) {
    const pos = positions.get(fill.mint);
    if (!pos) continue;
    if (fill.side === "buy") {
      if (fill.status === "filled") {
        if (pos.state === "pendingBuy") {
          pos.state = "open";
          pos.entrySlot = fill.slot;
          const c = coins.get(fill.mint);
          pos.peakMultiple = c ? c.multiple : 0;
          pos.peakSlot = fill.slot;
        }
      } else if (pos.state === "pendingBuy") {
        // Buy never landed: free the slot, allow a later fresh cross.
        positions.delete(fill.mint);
        traded.delete(fill.mint);
      }
    } else if (fill.side === "sell") {
      if (fill.status === "filled") {
        positions.delete(fill.mint);
        completedRoundTrips++;
      } else if (pos.state === "pendingSell") {
        pos.state = "open"; // retry the exit next batch
      }
    }
  }
}

function orderSize(c: Coin, targetSol: number): number {
  const cap = Math.floor(c.realReserve * 0.009); // under 1% of real reserve
  return Math.min(Math.floor(targetSol * LAMPORTS), cap, Math.floor(cash * 0.5));
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: any[] = [];
  const account = batch.account ?? { cash_lamports: String(cash), positions: [] };
  cash = Number(account.cash_lamports);
  const held = new Map<string, any>();
  for (const pos of account.positions ?? []) held.set(pos.mint, pos);

  // Reconcile: a pending buy the account already holds is open; an open
  // position the account no longer holds (flattened by the harness) is done.
  for (const [mint, pos] of [...positions]) {
    if (pos.state === "pendingBuy" && held.has(mint)) {
      pos.state = "open";
      pos.entrySlot = slot;
      const c = coins.get(mint);
      pos.peakMultiple = c ? c.multiple : 0;
      pos.peakSlot = slot;
    } else if (pos.state !== "pendingBuy" && !held.has(mint) && slot - pos.orderSlot > 10) {
      positions.delete(mint);
      completedRoundTrips++;
    } else if (pos.state === "pendingBuy" && slot - pos.orderSlot > 30) {
      positions.delete(mint); // stale pending buy, no fill seen
      traded.delete(mint);
    }
  }

  // Exits and add-ons for open positions.
  for (const [mint, pos] of positions) {
    if (pos.state !== "open" || orders.length >= 16) continue;
    const heldPos = held.get(mint);
    const coin = coins.get(mint);
    if (!heldPos || !coin) continue;
    const tokens = Number(heldPos.token_amount);
    const cost = Number(heldPos.cost_lamports);
    if (!(tokens > 0) || !(cost > 0)) continue;
    if (coin.multiple > pos.peakMultiple) {
      pos.peakMultiple = coin.multiple;
      pos.peakSlot = slot;
    }
    const pnl = coin.price / (cost / tokens) - 1;
    const heldSlots = slot - pos.entrySlot;
    const stall = slot - pos.peakSlot >= STALL_SLOTS && pnl < 0.08;
    if (pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || heldSlots >= TIME_STOP_SLOTS || stall || coin.complete) {
      orders.push({
        side: "sell",
        client_id: `s${orderSeq++}`,
        mint,
        token_amount: String(heldPos.token_amount),
        max_slippage_bps: 3000,
      });
      pos.state = "pendingSell";
      pos.orderSlot = slot;
      continue;
    }
    const addCross = coin.crossedAt.get(ADD_MULTIPLE);
    if (
      !pos.addedOn &&
      pnl > 0 &&
      addCross !== undefined &&
      slot - addCross <= CROSS_FRESH_SLOTS &&
      coin.multiple >= ADD_MULTIPLE * 0.95
    ) {
      const size = orderSize(coin, ADD_SOL);
      if (size >= 0.02 * LAMPORTS) {
        orders.push({
          side: "buy",
          client_id: `a${orderSeq++}`,
          mint,
          quote_lamports: String(size),
          max_slippage_bps: 2000,
        });
        pos.addedOn = true;
        cash -= size;
      }
    }
  }

  // Entry tier: main book, or relaxed tiers when behind guardrail pace.
  const elapsed = slot - firstSlot;
  const paceDue = PACE_TARGET * Math.min(1, elapsed / PACE_WINDOW_SLOTS);
  const progress = completedRoundTrips + positions.size;
  let entryMultiple = ENTRY_MULTIPLE;
  let minBuyers = MIN_BUYERS;
  let targetSol = TARGET_SOL;
  if (progress < paceDue - 6) {
    entryMultiple = 1.4;
    minBuyers = 2;
    targetSol = 0.06;
  } else if (progress < paceDue - 3) {
    entryMultiple = 1.8;
    minBuyers = 3;
    targetSol = 0.1;
  } else if (progress < paceDue) {
    entryMultiple = 2.4;
    minBuyers = 4;
    targetSol = 0.15;
  }

  const candidates = [...coins.values()]
    .filter((c) => {
      if (c.complete || traded.has(c.mint) || positions.has(c.mint)) return false;
      if (c.buyers.size < minBuyers) return false;
      if (slot - c.createSlot > MAX_COIN_AGE_SLOTS) return false;
      if (slot - c.lastSlot > 5) return false;
      const crossed = c.crossedAt.get(entryMultiple);
      if (crossed === undefined || slot - crossed > CROSS_FRESH_SLOTS) return false;
      return c.multiple >= entryMultiple * 0.95;
    })
    .sort((a, b) => b.multiple - a.multiple || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (positions.size >= MAX_OPEN || orders.length >= 16) break;
    const size = orderSize(c, targetSol);
    if (size < 0.02 * LAMPORTS) continue;
    orders.push({
      side: "buy",
      client_id: `b${orderSeq++}`,
      mint: c.mint,
      quote_lamports: String(size),
      max_slippage_bps: 2000,
    });
    positions.set(c.mint, {
      mint: c.mint,
      state: "pendingBuy",
      orderSlot: slot,
      entrySlot: slot,
      addedOn: false,
      peakMultiple: c.multiple,
      peakSlot: slot,
    });
    traded.add(c.mint);
    cash -= size;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    cash = Number(msg.capital?.lamports ?? cash);
    return;
  }
  if (msg.type === "done") return;
  if (msg.type === "batch") {
    for (const ev of msg.events ?? []) handleEvent(ev, msg.slot);
    for (const mark of msg.marks ?? []) {
      const c = coins.get(mark.mint);
      if (!c) continue;
      notePrice(c, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves), msg.slot);
      c.realReserve = Number(mark.real_quote_reserves ?? c.realReserve);
    }
    handleFills(msg);
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
