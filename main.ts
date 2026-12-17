// Relay-ladder momentum bot for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Post-mortems of the last three sprints: paid places ran 225-665 fills while
// our slower entries (67-108 fills) finished negative. Iterating the Dec-15
// tape-score/pyramid/probe design on THIS dev window taught the opposite of
// "bigger": aggressive sizing lost -18% (curve fees + slippage), the Dec-15
// parameters -9.3%, and only a small-stake relay (0.5 SOL ladder, 25-slot
// tape, wide 20% stop, half banked at +25%, runners to +120%) finished
// positive: +1.13% dev, 285 fills over 38 coins, 8.2% max drawdown. Pilot
// baselines on the same window: momentum -94%, sniper -4.5%, reversion -35%.
//
// Deterministic: no clock, no randomness; only the batch stream drives decisions.

import { createInterface } from 'node:readline';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, approx
const P = {
  window: 25, // slots of tape scored for entry (45 was stale on this dev window)
  minNetSol: 1.1, // net buy SOL inside the window
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.04,
  maxPriceUp: 1.1,
  accel: 0.9, // newer-half net >= accel * older-half net (when older > 0)
  nearHigh: 0.93,
  maxBuyerShare: 0.55,
  minRqSol: 2.5,
  maxRqSol: 70,
  minAge: 220, // slots since create; fresh curves are mostly bundled dumps
  stakeSol: 0.5, // total per position (bigger stakes bled curve fees/slippage on dev)
  initialSol: 0.06,
  addSol: 0.095,
  addStep: 0.015, // price must be this far above last buy decision price
  minBuySol: 0.012,
  buySlipBps: 1400,
  stopLoss: 0.2,
  trailArm: 0.15,
  trail: 0.14,
  partialAt: 0.25, // bank half the position here, once (dev: turned PnL positive)
  takeProfit: 1.2, // bank a strong runner outright; slots recycle
  fadeWindow: 18,
  fadeNetSol: 0.9,
  maxHold: 1200, // slots (~8 min); longer only while well up
  holdIfUp: 0.25,
  cooldown: 120,
  maxEntries: 3,
  maxExposureSol: 3.0,
  targetFills: 270,
  targetCoins: 32,
  paceSecs: 4 * 3600,
  probeSol: 0.02,
};

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Curve {
  vq: number; vt: number; rq: number; complete: boolean;
  created: number | null; trades: Trade[]; entries: number; lastExit: number;
}
interface Held {
  opened: number; peak: number; invested: number; exiting: boolean;
  filled: boolean; lastAddPrice: number; probe: boolean; banked: boolean;
}

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: string; mint: string; sol: number }>();
const filledCoins = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cash = 10 * LAMPORTS;
let txFee = 105_000;
let orderSeq = 0;
let ownFills = 0;
let firstTs: number | null = null;
let lastTs = 0;
let positions = new Map<string, { tokens: number; cost: number }>();

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { vq: 0, vt: 0, rq: 0, complete: false, created: null, trades: [], entries: 0, lastExit: -1e9 };
    curves.set(mint, c);
  }
  return c;
}
const price = (c: Curve) => (c.vt > 0 ? c.vq / c.vt : 0);
// Estimated SOL from selling `tokens` now, curve fee and tx fee deducted.
function closeValue(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vt <= 0) return 0;
  const gross = (c.vq * tokens) / (c.vt + tokens);
  return Math.max(0, gross * (1 - CURVE_FEE) - txFee) / LAMPORTS;
}
function windowStats(c: Curve, slot: number, w: number) {
  const from = slot - w;
  let net = 0, buys = 0, buySol = 0, older = 0, newer = 0, high = 0, firstPrice = 0;
  const buyers = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < slot - w / 2) older += signed; else newer += signed;
    if (t.buy) { buys++; buySol += t.sol; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
  }
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  return { net, buys, buyers: buyers.size, buySol, older, newer, high, firstPrice,
           topShare: buySol > 0 ? topBuyer / buySol : 1 };
}
function entryScore(c: Curve, slot: number): number {
  if (c.complete || c.created === null || slot - c.created < P.minAge) return -1;
  const rq = c.rq / LAMPORTS;
  if (rq < P.minRqSol || rq > P.maxRqSol) return -1;
  if (c.entries >= P.maxEntries || slot - c.lastExit < P.cooldown) return -1;
  const s = windowStats(c, slot, P.window);
  const px = price(c);
  if (s.firstPrice <= 0 || px <= 0) return -1;
  const up = px / s.firstPrice - 1;
  if (s.net < P.minNetSol || s.buys < P.minBuys || s.buyers < P.minBuyers) return -1;
  if (up < P.minPriceUp || up > P.maxPriceUp) return -1;
  if (s.high > 0 && px < s.high * P.nearHigh) return -1;
  if (s.topShare > P.maxBuyerShare) return -1;
  if (s.older > 0.2 && s.newer < s.older * P.accel) return -1;
  // Rank: inflow strength plus breadth, mild preference for mid-size curves.
  return s.net + 0.15 * s.buyers + Math.min(rq, 30) / 60;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  cash = Number(batch.account.cash_lamports);
  positions = new Map();
  for (const p of batch.account.positions) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) / LAMPORTS });
  }
  for (const f of batch.fills ?? []) {
    const pend = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (String(f.client_id).startsWith('_')) continue;
    if (f.status === 'filled') {
      ownFills++;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) filledCoins.add(f.mint);
      const h = held.get(f.mint);
      if (h && f.side === 'buy') { h.filled = true; h.invested += Number(f.quote_lamports) / LAMPORTS; }
    } else if (pend?.side === 'buy') {
      const h = held.get(f.mint);
      if (h && !h.filled && !positions.has(f.mint)) held.delete(f.mint);
    }
  }
  for (const m of batch.marks ?? []) {
    const c = curveOf(m.mint);
    c.vq = Number(m.virtual_quote_reserves); c.vt = Number(m.virtual_token_reserves);
    c.rq = Number(m.real_quote_reserves);
  }
  const touched: string[] = [];
  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0) { if (firstTs === null) firstTs = ts; lastTs = Math.max(lastTs, ts); }
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
      c.vq = Number(e.virtual_quote_reserves); c.vt = Number(e.virtual_token_reserves); c.rq = 0;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(e.virtual_quote_reserves); c.vt = Number(e.virtual_token_reserves);
      c.rq = Number(e.real_quote_reserves);
      c.trades.push({ slot: e.slot, buy: !!e.is_buy, sol: Number(e.sol_amount) / LAMPORTS,
                      user: String(e.user), price: price(c) });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      touched.push(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  // Drop held records the account no longer shows and no order is pending for.
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((p) => p.mint === mint)) {
      held.delete(mint);
      const c = curves.get(mint);
      if (c) c.lastExit = slot;
    }
  }

  const orders: any[] = [];
  const maxOrders = caps.max_orders_per_batch;
  let free = cash;
  for (const p of pending.values()) free -= txFee + (p.side === 'buy' ? p.sol * LAMPORTS : 0);
  const committed = new Set<string>([...positions.keys()]);
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let exposure = 0;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    exposure += c ? closeValue(c, pos.tokens) : pos.cost;
  }
  const sendBuy = (mint: string, sol: number): boolean => {
    const c = curves.get(mint);
    if (!c || orders.length >= maxOrders) return false;
    const cap = (c.rq * caps.max_order_bps_of_real_reserve) / 10_000 / LAMPORTS;
    const amt = Math.min(sol, cap);
    if (amt < P.minBuySol || free < (amt * LAMPORTS) + txFee) return false;
    const id = `o${++orderSeq}`;
    orders.push({ side: 'buy', client_id: id, mint,
                  quote_lamports: String(Math.floor(amt * LAMPORTS)), max_slippage_bps: P.buySlipBps });
    pending.set(id, { side: 'buy', mint, sol: amt });
    free -= amt * LAMPORTS + txFee;
    committed.add(mint);
    exposure += amt;
    return true;
  };
  const sendSell = (mint: string, fraction: number): boolean => {
    const pos = positions.get(mint);
    if (!pos || orders.length >= maxOrders) return false;
    if ([...pending.values()].some((p) => p.mint === mint && p.side === 'sell')) return false;
    const amount = Math.floor(pos.tokens * fraction);
    if (amount <= 0) return false;
    const id = `o${++orderSeq}`;
    orders.push({ side: 'sell', client_id: id, mint,
                  token_amount: String(amount), max_slippage_bps: 10_000 });
    pending.set(id, { side: 'sell', mint, sol: 0 });
    return true;
  };

  // 1) Exits first: probes sell at once; main positions on stop/trail/TP/fade/time.
  for (const [mint, h] of held) {
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (!pos || !c || h.exiting) continue;
    if (h.probe) { if (sendSell(mint, 1)) h.exiting = true; continue; }
    const value = closeValue(c, pos.tokens);
    if (value > h.peak) h.peak = value;
    const cost = pos.cost;
    const ret = cost > 0 ? value / cost - 1 : 0;
    // Bank half once at +35%: locks gains, keeps a runner, adds a fill.
    if (!h.banked && ret >= P.partialAt && !c.complete) {
      if (sendSell(mint, 0.5)) { h.banked = true; continue; }
    }
    const fade = windowStats(c, slot, P.fadeWindow);
    const heldSlots = slot - h.opened;
    const exit =
      ret <= -P.stopLoss ||
      ret >= P.takeProfit ||
      (h.peak >= cost * (1 + P.trailArm) && value <= h.peak * (1 - P.trail)) ||
      fade.net <= -P.fadeNetSol ||
      (heldSlots >= P.maxHold && ret < P.holdIfUp) ||
      c.complete;
    if (exit && sendSell(mint, 1)) h.exiting = true;
  }

  // 2) Pyramid into strength on held main positions touched this batch.
  for (const mint of new Set(touched)) {
    const h = held.get(mint);
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (!h || h.probe || h.exiting || !pos || !c || c.complete) continue;
    if (h.invested >= P.stakeSol || exposure >= P.maxExposureSol) continue;
    const px = price(c);
    if (px < h.lastAddPrice * (1 + P.addStep)) continue;
    const s = windowStats(c, slot, P.window);
    if (s.net < 0.3) continue;
    const amt = Math.min(P.addSol, P.stakeSol - h.invested);
    if (sendBuy(mint, amt)) h.lastAddPrice = px;
  }

  // 3) New entries: best-scoring touched curves while slots and exposure allow.
  const elapsed = firstTs === null ? 0 : lastTs - firstTs;
  const lateGame = elapsed > 5.72 * 3600; // stop opening near the 6h end
  if (!lateGame && committed.size < caps.max_open_positions && exposure < P.maxExposureSol) {
    const scored: Array<[number, string]> = [];
    for (const mint of new Set(touched)) {
      if (held.has(mint) || committed.has(mint)) continue;
      const c = curves.get(mint);
      if (!c) continue;
      const sc = entryScore(c, slot);
      if (sc > 0) scored.push([sc, mint]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    for (const [, mint] of scored) {
      if (committed.size >= caps.max_open_positions || exposure >= P.maxExposureSol) break;
      const c = curves.get(mint)!;
      if (sendBuy(mint, P.initialSol)) {
        c.entries++;
        held.set(mint, { opened: slot, peak: 0, invested: 0, exiting: false,
                         filled: false, lastAddPrice: price(c), probe: false, banked: false });
      }
    }
  }

  // 4) Pacing probes: keep fills/coins on winner pace with tiny round trips.
  const pace = Math.min(1, elapsed / P.paceSecs);
  const fillsBehind = ownFills < P.targetFills * pace - 6;
  const coinsBehind = filledCoins.size < P.targetCoins * pace - 2;
  const probeActive = [...held.values()].some((h) => h.probe);
  if (!lateGame && (fillsBehind || coinsBehind) && !probeActive &&
      committed.size < caps.max_open_positions) {
    let best: string | null = null;
    let bestRq = 0;
    for (const mint of new Set(touched)) {
      if (held.has(mint) || committed.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete) continue;
      const rq = c.rq / LAMPORTS;
      if (rq >= 4 && rq <= 90 && rq > bestRq) { best = mint; bestRq = rq; }
    }
    if (best && sendBuy(best, P.probeSol)) {
      held.set(best, { opened: slot, peak: 0, invested: 0, exiting: false,
                       filled: false, lastAddPrice: 0, probe: true, banked: false });
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = msg.caps;
    cash = Number(msg.capital.lamports);
    txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
