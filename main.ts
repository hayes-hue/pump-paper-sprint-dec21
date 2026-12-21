// Dec 21 Pump.fun paper sprint entry.
// Deterministic replay bot: decisions come only from hello/batch payloads.
// Idea: strong coins that freshly triple from their creation price while
// many distinct buyers participate tend to keep momentum briefly. Buy a
// capped slice, add once if the coin reaches 5x in profit, and leave fast
// on profit, loss, stall, completion, or a short time budget. When the
// 20-coin round-trip guardrail pace lags, smaller relaxed-tier trades fill
// the count instead of forcing the main book into weak coins.
import { createInterface } from "node:readline";

const SOL = 1_000_000_000;
const CFG = {
  entryX: 3.0,
  addX: 5.0,
  buyers: 5,
  sizeSol: 0.38,
  addSol: 0.28,
  profit: 0.28,
  loss: -0.09,
  holdSlots: 140,
  stallSlots: 60,
  slotsOpen: 5,
  freshSlots: 30,
  maxAgeSlots: 6000,
  paceSlots: 45000,
  paceCoins: 20,
};

interface Tracked {
  id: string;
  bornPrice: number;
  nowPrice: number;
  ratio: number;
  buyers: Set<string>;
  reserve: number;
  bornSlot: number;
  seenSlot: number;
  crossed: Map<number, number>;
  done: boolean;
}

interface Holding {
  id: string;
  phase: "buying" | "held" | "selling";
  sentSlot: number;
  filledSlot: number;
  added: boolean;
  bestRatio: number;
  bestSlot: number;
}

const market = new Map<string, Tracked>();
const holdings = new Map<string, Holding>();
const usedCoins = new Set<string>();
let seq = 0;
let balance = 10 * SOL;
let startSlot: number | null = null;
let finishedTrips = 0;

function quotePrice(quote: string, token: string): number {
  const q = Number(quote);
  const t = Number(token);
  return t > 0 ? q / t : 0;
}

function refreshRatio(coin: Tracked, price: number, slot: number): void {
  if (!(price > 0)) return;
  const was = coin.ratio;
  coin.nowPrice = price;
  coin.ratio = price / coin.bornPrice;
  for (const mark of [1.4, 1.8, 2.4, CFG.entryX, CFG.addX]) {
    if (was < mark && coin.ratio >= mark) coin.crossed.set(mark, slot);
  }
}

function newCoin(id: string, price: number, reserve: number, slot: number): Tracked {
  const coin: Tracked = {
    id,
    bornPrice: price,
    nowPrice: price,
    ratio: 1,
    buyers: new Set<string>(),
    reserve,
    bornSlot: slot,
    seenSlot: slot,
    crossed: new Map<number, number>(),
    done: false,
  };
  market.set(id, coin);
  return coin;
}

function ingest(ev: any, slot: number): void {
  if (ev.event === "CreateEvent") {
    const p = quotePrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    if (p > 0 && !market.has(ev.mint)) newCoin(ev.mint, p, 0, slot);
    return;
  }
  if (ev.event === "CompleteEvent") {
    const coin = market.get(ev.mint);
    if (coin) coin.done = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  let coin = market.get(ev.mint);
  if (!coin) {
    const p = quotePrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    if (!(p > 0)) return;
    coin = newCoin(ev.mint, p, Number(ev.real_quote_reserves ?? 0), slot);
  }
  refreshRatio(coin, quotePrice(ev.virtual_quote_reserves, ev.virtual_token_reserves), slot);
  coin.reserve = Number(ev.real_quote_reserves ?? coin.reserve);
  coin.seenSlot = slot;
  if (ev.is_buy) coin.buyers.add(ev.user);
}

function applyFills(batch: any): void {
  for (const fill of batch.fills ?? []) {
    const holding = holdings.get(fill.mint);
    if (!holding) continue;
    if (fill.side === "buy") {
      if (fill.status === "filled" && holding.phase === "buying") {
        holding.phase = "held";
        holding.filledSlot = fill.slot;
        const coin = market.get(fill.mint);
        holding.bestRatio = coin ? coin.ratio : 0;
        holding.bestSlot = fill.slot;
      } else if (fill.status !== "filled" && holding.phase === "buying") {
        holdings.delete(fill.mint);
        usedCoins.delete(fill.mint);
      }
    } else if (fill.side === "sell") {
      if (fill.status === "filled") {
        holdings.delete(fill.mint);
        finishedTrips += 1;
      } else if (holding.phase === "selling") {
        holding.phase = "held";
      }
    }
  }
}

function cappedSize(coin: Tracked, wantSol: number): number {
  const reserveCap = Math.floor(coin.reserve * 0.009);
  const cashCap = Math.floor(balance * 0.5);
  return Math.min(Math.floor(wantSol * SOL), reserveCap, cashCap);
}

function planOrders(batch: any): any[] {
  const slot: number = batch.slot;
  if (startSlot === null) startSlot = slot;
  const out: any[] = [];
  const account = batch.account ?? { cash_lamports: String(balance), positions: [] };
  balance = Number(account.cash_lamports);
  const accountHeld = new Map<string, any>();
  for (const p of account.positions ?? []) accountHeld.set(p.mint, p);

  for (const [id, holding] of [...holdings]) {
    if (holding.phase === "buying" && accountHeld.has(id)) {
      holding.phase = "held";
      holding.filledSlot = slot;
      const coin = market.get(id);
      holding.bestRatio = coin ? coin.ratio : 0;
      holding.bestSlot = slot;
    } else if (holding.phase !== "buying" && !accountHeld.has(id) && slot - holding.sentSlot > 10) {
      holdings.delete(id);
      finishedTrips += 1;
    } else if (holding.phase === "buying" && slot - holding.sentSlot > 30) {
      holdings.delete(id);
      usedCoins.delete(id);
    }
  }

  for (const [id, holding] of holdings) {
    if (holding.phase !== "held" || out.length >= 16) continue;
    const held = accountHeld.get(id);
    const coin = market.get(id);
    if (!held || !coin) continue;
    const tokens = Number(held.token_amount);
    const cost = Number(held.cost_lamports);
    if (!(tokens > 0) || !(cost > 0)) continue;
    if (coin.ratio > holding.bestRatio) {
      holding.bestRatio = coin.ratio;
      holding.bestSlot = slot;
    }
    const gain = coin.nowPrice / (cost / tokens) - 1;
    const age = slot - holding.filledSlot;
    const stalled = slot - holding.bestSlot >= CFG.stallSlots && gain < 0.075;
    const shouldExit =
      gain >= CFG.profit || gain <= CFG.loss || age >= CFG.holdSlots || stalled || coin.done;
    if (shouldExit) {
      out.push({
        side: "sell",
        client_id: `x${seq++}`,
        mint: id,
        token_amount: String(held.token_amount),
        max_slippage_bps: 3000,
      });
      holding.phase = "selling";
      holding.sentSlot = slot;
      continue;
    }
    const addCrossSlot = coin.crossed.get(CFG.addX);
    const freshAdd =
      addCrossSlot !== undefined && slot - addCrossSlot <= CFG.freshSlots;
    if (!holding.added && gain > 0 && freshAdd && coin.ratio >= CFG.addX * 0.95) {
      const amount = cappedSize(coin, CFG.addSol);
      if (amount >= 0.02 * SOL) {
        out.push({
          side: "buy",
          client_id: `p${seq++}`,
          mint: id,
          quote_lamports: String(amount),
          max_slippage_bps: 2000,
        });
        holding.added = true;
        balance -= amount;
      }
    }
  }

  const elapsed = slot - startSlot;
  const dueByNow = CFG.paceCoins * Math.min(1, elapsed / CFG.paceSlots);
  const progress = finishedTrips + holdings.size;
  let needRatio = CFG.entryX;
  let needBuyers = CFG.buyers;
  let wantSol = CFG.sizeSol;
  if (progress < dueByNow - 6) {
    needRatio = 1.4;
    needBuyers = 2;
    wantSol = 0.06;
  } else if (progress < dueByNow - 3) {
    needRatio = 1.8;
    needBuyers = 3;
    wantSol = 0.1;
  } else if (progress < dueByNow) {
    needRatio = 2.4;
    needBuyers = 4;
    wantSol = 0.15;
  }

  const picks = [...market.values()]
    .filter((coin) => {
      if (coin.done || usedCoins.has(coin.id) || holdings.has(coin.id)) return false;
      if (coin.buyers.size < needBuyers) return false;
      if (slot - coin.bornSlot > CFG.maxAgeSlots) return false;
      if (slot - coin.seenSlot > 5) return false;
      const crossedAt = coin.crossed.get(needRatio);
      if (crossedAt === undefined || slot - crossedAt > CFG.freshSlots) return false;
      return coin.ratio >= needRatio * 0.95;
    })
    .sort((a, b) => b.ratio - a.ratio || (a.id < b.id ? -1 : 1));

  for (const coin of picks) {
    if (holdings.size >= CFG.slotsOpen || out.length >= 16) break;
    const amount = cappedSize(coin, wantSol);
    if (amount < 0.02 * SOL) continue;
    out.push({
      side: "buy",
      client_id: `o${seq++}`,
      mint: coin.id,
      quote_lamports: String(amount),
      max_slippage_bps: 2000,
    });
    holdings.set(coin.id, {
      id: coin.id,
      phase: "buying",
      sentSlot: slot,
      filledSlot: slot,
      added: false,
      bestRatio: coin.ratio,
      bestSlot: slot,
    });
    usedCoins.add(coin.id);
    balance -= amount;
  }
  return out;
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (raw) => {
  if (!raw.trim()) return;
  const msg = JSON.parse(raw);
  if (msg.type === "hello") {
    balance = Number(msg.capital?.lamports ?? balance);
    return;
  }
  if (msg.type !== "batch") return;
  for (const ev of msg.events ?? []) ingest(ev, msg.slot);
  for (const mark of msg.marks ?? []) {
    const coin = market.get(mark.mint);
    if (!coin) continue;
    refreshRatio(
      coin,
      quotePrice(mark.virtual_quote_reserves, mark.virtual_token_reserves),
      msg.slot,
    );
    coin.reserve = Number(mark.real_quote_reserves ?? coin.reserve);
  }
  applyFills(msg);
  const orders = planOrders(msg);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
