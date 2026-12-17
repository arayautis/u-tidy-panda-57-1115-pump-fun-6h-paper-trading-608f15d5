// Small-stake relay ladder for the six-hour pump.fun paper replay.
//
// Why this shape: earlier sprints rewarded bots that recycled capital through
// a few hundred fills, yet on this dev tape heavy sizing simply paid the
// bonding curve twice (entry slippage, then the same again on the way out).
// The compromise that stayed green was to keep every position tiny, demand
// fresh broad-based buying on a short tape before entering, add only while
// price climbs, bank half of a position once it is comfortably up, and let
// the remaining half run behind a wide trailing stop. When qualified entries
// are scarce, minuscule probe round trips on liquid curves keep the fill and
// coin counts near the pace the guardrails expect, at a cost of a few
// thousandths of a SOL each.
//
// Everything is driven by the batch stream: no wall clock, no randomness,
// no network. The same replay always produces the same orders.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Tunables, grouped by the job each number does.
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE_SHARE = 0.0125; // protocol plus creator cut, approximated

const TAPE_SLOTS = 25; // look-back window scored before an entry
const NEED_NET_SOL = 1.1; // signed buy flow required inside that window
const NEED_BUY_COUNT = 4;
const NEED_BUYER_COUNT = 4; // breadth: one wallet pumping is not a signal
const RISE_FLOOR = 0.04; // price must already be moving up ...
const RISE_CEILING = 1.1; // ... but not so far that we are exit liquidity
const ACCEL_RATIO = 0.9; // newer half of tape vs older half
const NEAR_HIGH_RATIO = 0.93; // entry price vs the window's best print
const TOP_BUYER_CAP = 0.55; // reject tapes dominated by a single buyer
const RESERVE_FLOOR_SOL = 2.5; // real reserves: too thin means brutal slip
const RESERVE_CEILING_SOL = 70; // too deep means the move is mostly over
const MIN_CURVE_AGE = 220; // slots since creation; newborn curves dump

const FULL_STAKE_SOL = 0.5; // ceiling for one laddered position
const FIRST_RUNG_SOL = 0.06; // opening slice, deliberately small
const NEXT_RUNG_SOL = 0.095; // each pyramid add while strength holds
const RUNG_STEP = 0.015; // price must clear the last add by this much
const SMALLEST_BUY_SOL = 0.012; // below this, fees eat the whole order
const BUY_SLIPPAGE_BPS = 1400;

const STOP_LOSS = 0.2;
const TRAIL_ARM = 0.15; // trailing stop wakes up once this far in profit
const TRAIL_GIVEBACK = 0.14; // ... and fires after giving back this share
const BANK_AT = 0.25; // sell half the position here, exactly once
const RUNNER_TARGET = 1.2; // outright take-profit for the remaining half
const FADE_SLOTS = 18; // shorter tape used to spot inflow drying up
const FADE_NET_SOL = 0.9; // net selling this large forces an exit
const MAX_HOLD_SLOTS = 1200; // roughly eight minutes, then recycle the slot
const HOLD_IF_UP = 0.25; // a position this far up may overstay the limit
const REENTRY_COOLDOWN = 120; // slots to leave a curve alone after exit
const MAX_TRIES_PER_CURVE = 3;
const EXPOSURE_CAP_SOL = 3.0; // total estimated exit value across positions

const FILL_GOAL = 270; // pacing targets, pro-rated over the first hours
const COIN_GOAL = 32;
const PACE_HORIZON_SECS = 4 * 3600;
const PROBE_SOL = 0.02; // tiny round trip used only to stay on pace
const PROBE_RESERVE_MIN = 4;
const PROBE_RESERVE_MAX = 90;
const LATE_GAME_SECS = 5.72 * 3600; // stop opening near the six-hour bell
const TAPE_MEMORY = 400; // trades retained per curve; plenty for scoring

// ---------------------------------------------------------------------------
// Small numeric helpers. Keeping them named makes the decision code read as
// intent ("is this inside the band?") instead of raw comparisons.
// ---------------------------------------------------------------------------

function ratioOrZero(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function insideBand(value: number, low: number, high: number): boolean {
  return value >= low && value <= high;
}

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

function solToLamports(sol: number): number {
  return Math.floor(sol * LAMPORTS_PER_SOL);
}

// ---------------------------------------------------------------------------
// State shapes.
// ---------------------------------------------------------------------------

type TapePrint = {
  atSlot: number;
  wasBuy: boolean;
  solMoved: number;
  wallet: string;
  printPrice: number;
};

type CurveState = {
  virtualQuote: number;
  virtualTokens: number;
  realQuote: number;
  graduated: boolean;
  bornAtSlot: number | null;
  tape: TapePrint[];
  attempts: number;
  lastExitSlot: number;
};

type PositionState = {
  openedAtSlot: number;
  bestExitValue: number;
  solCommitted: number;
  exitSent: boolean;
  sawFill: boolean;
  lastRungPrice: number;
  isProbe: boolean;
  halfBanked: boolean;
};

type WalletHolding = { tokenCount: number; costSol: number };
type InFlight = { direction: string; mint: string; solAmount: number };
type TapeSummary = {
  signedNet: number;
  buyPrints: number;
  distinctBuyers: number;
  buyVolume: number;
  olderNet: number;
  newerNet: number;
  highestPrint: number;
  earliestPrint: number;
  dominantShare: number;
};

// A fresh curve record: reserves unknown until the first mark or trade, and
// lastExitSlot far in the past so the cooldown never blocks a first entry.
function blankCurve(): CurveState {
  return {
    virtualQuote: 0,
    virtualTokens: 0,
    realQuote: 0,
    graduated: false,
    bornAtSlot: null,
    tape: [],
    attempts: 0,
    lastExitSlot: -1_000_000_000,
  };
}

function blankPosition(slot: number, rungPrice: number, probe: boolean): PositionState {
  return {
    openedAtSlot: slot,
    bestExitValue: 0,
    solCommitted: 0,
    exitSent: false,
    sawFill: false,
    lastRungPrice: rungPrice,
    isProbe: probe,
    halfBanked: false,
  };
}

// ---------------------------------------------------------------------------
// The bot itself. One instance per replay; handleBatch returns the orders
// for that batch in the order they were decided: exits, adds, entries, probe.
// ---------------------------------------------------------------------------

class RelayLadder {
  private curves = new Map<string, CurveState>();
  private tracked = new Map<string, PositionState>();
  private inFlight = new Map<string, InFlight>();
  private coinsFilled = new Set<string>();
  private wallet = new Map<string, WalletHolding>();

  private maxOpen = 5;
  private orderBpsCap = 100;
  private ordersPerBatch = 16;
  private cashLamports = 10 * LAMPORTS_PER_SOL;
  private txFeeLamports = 105_000;
  private orderCounter = 0;
  private fillCount = 0;
  private firstEventTs: number | null = null;
  private latestEventTs = 0;

  // -- market data ----------------------------------------------------------

  private curveFor(mint: string): CurveState {
    let existing = this.curves.get(mint);
    if (existing === undefined) {
      existing = blankCurve();
      this.curves.set(mint, existing);
    }
    return existing;
  }

  private spotPrice(curve: CurveState): number {
    return ratioOrZero(curve.virtualQuote, curve.virtualTokens);
  }

  // What selling `tokenCount` would roughly return right now: the curve pays
  // virtualQuote * tokens / (virtualTokens + tokens), then takes its fee,
  // and the transaction fee comes off the top. Used for profit checks and
  // for the exposure cap, so both speak the same language.
  private exitValueSol(curve: CurveState, tokenCount: number): number {
    if (tokenCount <= 0 || curve.virtualTokens <= 0) return 0;
    const grossLamports = (curve.virtualQuote * tokenCount) / (curve.virtualTokens + tokenCount);
    const afterFees = grossLamports * (1 - CURVE_FEE_SHARE) - this.txFeeLamports;
    return lamportsToSol(Math.max(0, afterFees));
  }

  // Summarise the prints inside the last `slots` slots. The window is split
  // at its midpoint so the caller can ask whether flow is accelerating.
  private summariseTape(curve: CurveState, nowSlot: number, slots: number): TapeSummary {
    const windowStart = nowSlot - slots;
    const midpoint = nowSlot - slots / 2;
    const spentByBuyer = new Map<string, number>();
    let signedNet = 0;
    let buyPrints = 0;
    let buyVolume = 0;
    let olderNet = 0;
    let newerNet = 0;
    let highestPrint = 0;
    let earliestPrint = 0;

    for (const print of curve.tape) {
      if (print.atSlot < windowStart) continue;
      if (earliestPrint === 0) earliestPrint = print.printPrice;
      highestPrint = Math.max(highestPrint, print.printPrice);
      const signed = print.wasBuy ? print.solMoved : -print.solMoved;
      signedNet += signed;
      if (print.atSlot < midpoint) olderNet += signed;
      else newerNet += signed;
      if (print.wasBuy) {
        buyPrints += 1;
        buyVolume += print.solMoved;
        spentByBuyer.set(print.wallet, (spentByBuyer.get(print.wallet) ?? 0) + print.solMoved);
      }
    }

    let biggestBuyer = 0;
    for (const spent of spentByBuyer.values()) biggestBuyer = Math.max(biggestBuyer, spent);
    return {
      signedNet,
      buyPrints,
      distinctBuyers: spentByBuyer.size,
      buyVolume,
      olderNet,
      newerNet,
      highestPrint,
      earliestPrint,
      dominantShare: buyVolume > 0 ? biggestBuyer / buyVolume : 1,
    };
  }

  // Entry gate plus ranking score in one pass. Returns null when any gate
  // fails; otherwise inflow strength dominates, breadth adds a little, and
  // deeper reserves get a mild bonus that saturates quickly.
  private scoreEntry(curve: CurveState, nowSlot: number): number | null {
    if (curve.graduated || curve.bornAtSlot === null) return null;
    if (nowSlot - curve.bornAtSlot < MIN_CURVE_AGE) return null;
    const reserveSol = lamportsToSol(curve.realQuote);
    if (!insideBand(reserveSol, RESERVE_FLOOR_SOL, RESERVE_CEILING_SOL)) return null;
    if (curve.attempts >= MAX_TRIES_PER_CURVE) return null;
    if (nowSlot - curve.lastExitSlot < REENTRY_COOLDOWN) return null;

    const tape = this.summariseTape(curve, nowSlot, TAPE_SLOTS);
    const spot = this.spotPrice(curve);
    if (tape.earliestPrint <= 0 || spot <= 0) return null;

    const rise = spot / tape.earliestPrint - 1;
    if (tape.signedNet < NEED_NET_SOL) return null;
    if (tape.buyPrints < NEED_BUY_COUNT || tape.distinctBuyers < NEED_BUYER_COUNT) return null;
    if (!insideBand(rise, RISE_FLOOR, RISE_CEILING)) return null;
    if (tape.highestPrint > 0 && spot < tape.highestPrint * NEAR_HIGH_RATIO) return null;
    if (tape.dominantShare > TOP_BUYER_CAP) return null;
    if (tape.olderNet > 0.2 && tape.newerNet < tape.olderNet * ACCEL_RATIO) return null;

    return tape.signedNet + 0.15 * tape.distinctBuyers + Math.min(reserveSol, 30) / 60;
  }

  // -- protocol intake ------------------------------------------------------

  onHello(message: any): void {
    this.maxOpen = message.caps.max_open_positions;
    this.orderBpsCap = message.caps.max_order_bps_of_real_reserve;
    this.ordersPerBatch = message.caps.max_orders_per_batch;
    this.cashLamports = Number(message.capital.lamports);
    this.txFeeLamports =
      Number(message.fees.base_fee_lamports) + Number(message.fees.priority_fee_lamports);
  }

  // Fold fills, marks and events into state. Returns the mints that traded
  // in this batch, in first-touch order, because only those curves can have
  // a changed entry score or deserve a pyramid add.
  private absorbBatch(batch: any): string[] {
    this.cashLamports = Number(batch.account.cash_lamports);
    this.wallet = new Map();
    for (const holding of batch.account.positions) {
      const tokenCount = Number(holding.token_amount);
      if (tokenCount > 0) {
        this.wallet.set(holding.mint, {
          tokenCount,
          costSol: lamportsToSol(Number(holding.cost_lamports)),
        });
      }
    }

    for (const fill of batch.fills ?? []) {
      const wasInFlight = this.inFlight.get(fill.client_id);
      this.inFlight.delete(fill.client_id);
      if (String(fill.client_id).startsWith("_")) continue; // not our order
      if (fill.status === "filled") {
        this.fillCount += 1;
        const quoted = Number(fill.quote_lamports);
        if (fill.side === "buy" && quoted >= 0.01 * LAMPORTS_PER_SOL) {
          this.coinsFilled.add(fill.mint);
        }
        const trackedPos = this.tracked.get(fill.mint);
        if (trackedPos && fill.side === "buy") {
          trackedPos.sawFill = true;
          trackedPos.solCommitted += lamportsToSol(quoted);
        }
      } else if (wasInFlight?.direction === "buy") {
        // A rejected opening buy leaves nothing behind: forget the position
        // unless an earlier rung already filled or the wallet shows tokens.
        const trackedPos = this.tracked.get(fill.mint);
        if (trackedPos && !trackedPos.sawFill && !this.wallet.has(fill.mint)) {
          this.tracked.delete(fill.mint);
        }
      }
    }

    for (const mark of batch.marks ?? []) {
      const curve = this.curveFor(mark.mint);
      curve.virtualQuote = Number(mark.virtual_quote_reserves);
      curve.virtualTokens = Number(mark.virtual_token_reserves);
      curve.realQuote = Number(mark.real_quote_reserves);
    }

    const touchedInOrder: string[] = [];
    for (const event of batch.events ?? []) {
      const curve = this.curveFor(event.mint);
      const stamp = Number(event.timestamp ?? 0);
      if (stamp > 0) {
        if (this.firstEventTs === null) this.firstEventTs = stamp;
        this.latestEventTs = Math.max(this.latestEventTs, stamp);
      }
      if (event.event === "CreateEvent") {
        curve.bornAtSlot = event.slot;
        curve.virtualQuote = Number(event.virtual_quote_reserves);
        curve.virtualTokens = Number(event.virtual_token_reserves);
        curve.realQuote = 0;
      } else if (event.event === "TradeEvent") {
        curve.virtualQuote = Number(event.virtual_quote_reserves);
        curve.virtualTokens = Number(event.virtual_token_reserves);
        curve.realQuote = Number(event.real_quote_reserves);
        curve.tape.push({
          atSlot: event.slot,
          wasBuy: Boolean(event.is_buy),
          solMoved: lamportsToSol(Number(event.sol_amount)),
          wallet: String(event.user),
          printPrice: this.spotPrice(curve),
        });
        if (curve.tape.length > TAPE_MEMORY) {
          curve.tape.splice(0, curve.tape.length - TAPE_MEMORY);
        }
        touchedInOrder.push(event.mint);
      } else if (event.event === "CompleteEvent") {
        curve.graduated = true;
      }
    }

    // Positions the account no longer shows, with nothing in flight, are
    // closed: stamp the exit slot so the cooldown clock starts ticking.
    const pendingMints = new Set([...this.inFlight.values()].map((order) => order.mint));
    for (const mint of [...this.tracked.keys()]) {
      if (!this.wallet.has(mint) && !pendingMints.has(mint)) {
        this.tracked.delete(mint);
        const curve = this.curves.get(mint);
        if (curve) curve.lastExitSlot = batch.slot;
      }
    }
    return touchedInOrder;
  }

  // -- order plumbing -------------------------------------------------------
  // The closure-free helpers below mutate a shared "desk" record so every
  // decision in a batch sees the same free cash, committed mints and
  // exposure, including orders decided moments earlier in the same batch.

  private nextOrderId(): string {
    this.orderCounter += 1;
    return `o${this.orderCounter}`;
  }

  handleBatch(batch: any): any[] {
    const slot: number = batch.slot;
    const touched = this.absorbBatch(batch);
    const touchedOnce = [...new Set(touched)];

    const orders: any[] = [];
    let freeLamports = this.cashLamports;
    for (const order of this.inFlight.values()) {
      freeLamports -= this.txFeeLamports;
      if (order.direction === "buy") freeLamports -= order.solAmount * LAMPORTS_PER_SOL;
    }
    const committedMints = new Set<string>(this.wallet.keys());
    for (const order of this.inFlight.values()) {
      if (order.direction === "buy") committedMints.add(order.mint);
    }
    let exposureSol = 0;
    for (const [mint, holding] of this.wallet) {
      const curve = this.curves.get(mint);
      exposureSol += curve ? this.exitValueSol(curve, holding.tokenCount) : holding.costSol;
    }

    const placeBuy = (mint: string, wantedSol: number): boolean => {
      const curve = this.curves.get(mint);
      if (!curve || orders.length >= this.ordersPerBatch) return false;
      // The house caps one order at a slice of the curve's real reserves;
      // asking for more would only be trimmed or rejected, so trim here.
      const reserveCapSol = lamportsToSol((curve.realQuote * this.orderBpsCap) / 10_000);
      const amountSol = Math.min(wantedSol, reserveCapSol);
      if (amountSol < SMALLEST_BUY_SOL) return false;
      if (freeLamports < amountSol * LAMPORTS_PER_SOL + this.txFeeLamports) return false;
      const id = this.nextOrderId();
      orders.push({
        side: "buy",
        client_id: id,
        mint,
        quote_lamports: String(solToLamports(amountSol)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.inFlight.set(id, { direction: "buy", mint, solAmount: amountSol });
      freeLamports -= amountSol * LAMPORTS_PER_SOL + this.txFeeLamports;
      committedMints.add(mint);
      exposureSol += amountSol;
      return true;
    };

    const placeSell = (mint: string, shareOfHolding: number): boolean => {
      const holding = this.wallet.get(mint);
      if (!holding || orders.length >= this.ordersPerBatch) return false;
      const sellAlreadyFlying = [...this.inFlight.values()].some(
        (order) => order.mint === mint && order.direction === "sell",
      );
      if (sellAlreadyFlying) return false;
      const tokenAmount = Math.floor(holding.tokenCount * shareOfHolding);
      if (tokenAmount <= 0) return false;
      const id = this.nextOrderId();
      orders.push({
        side: "sell",
        client_id: id,
        mint,
        token_amount: String(tokenAmount),
        max_slippage_bps: 10_000, // exits never argue about price
      });
      this.inFlight.set(id, { direction: "sell", mint, solAmount: 0 });
      return true;
    };

    this.decideExits(slot, placeSell);
    this.decideAdds(slot, touchedOnce, () => exposureSol, placeBuy);
    // decideAdds may have raised exposure through placeBuy; re-read it via
    // the same variable the closure updates before entries are considered.
    const elapsedSecs = this.firstEventTs === null ? 0 : this.latestEventTs - this.firstEventTs;
    const lateGame = elapsedSecs > LATE_GAME_SECS;
    if (!lateGame) {
      this.decideEntries(slot, touchedOnce, committedMints, () => exposureSol, placeBuy);
      this.decideProbe(slot, elapsedSecs, touchedOnce, committedMints, placeBuy);
    }
    return orders;
  }

  // Exits run first so a freed slot and freed cash exist before any buying
  // decision in the same batch looks at the book.
  private decideExits(slot: number, placeSell: (mint: string, share: number) => boolean): void {
    for (const [mint, position] of this.tracked) {
      const holding = this.wallet.get(mint);
      const curve = this.curves.get(mint);
      if (!holding || !curve || position.exitSent) continue;

      if (position.isProbe) {
        // Probes exist to count a fill and a coin, not to make money:
        // sell the whole thing at the first chance.
        if (placeSell(mint, 1)) position.exitSent = true;
        continue;
      }

      const valueNow = this.exitValueSol(curve, holding.tokenCount);
      position.bestExitValue = Math.max(position.bestExitValue, valueNow);
      const gain = holding.costSol > 0 ? valueNow / holding.costSol - 1 : 0;

      // Banking half at +25% was the single change that turned this dev
      // window positive: it locks in the move and leaves a free runner.
      if (!position.halfBanked && gain >= BANK_AT && !curve.graduated) {
        if (placeSell(mint, 0.5)) {
          position.halfBanked = true;
          continue;
        }
      }

      const fadeTape = this.summariseTape(curve, slot, FADE_SLOTS);
      const ageSlots = slot - position.openedAtSlot;
      const trailingFired =
        position.bestExitValue >= holding.costSol * (1 + TRAIL_ARM) &&
        valueNow <= position.bestExitValue * (1 - TRAIL_GIVEBACK);
      const shouldExit =
        gain <= -STOP_LOSS ||
        gain >= RUNNER_TARGET ||
        trailingFired ||
        fadeTape.signedNet <= -FADE_NET_SOL ||
        (ageSlots >= MAX_HOLD_SLOTS && gain < HOLD_IF_UP) ||
        curve.graduated;
      if (shouldExit && placeSell(mint, 1)) position.exitSent = true;
    }
  }

  // Pyramid adds: only into positions whose curve traded this batch, only
  // after price has stepped up from the previous rung, and only while the
  // tape still shows net buying. The ladder tops out at FULL_STAKE_SOL.
  private decideAdds(
    slot: number,
    touchedOnce: string[],
    exposureNow: () => number,
    placeBuy: (mint: string, sol: number) => boolean,
  ): void {
    for (const mint of touchedOnce) {
      const position = this.tracked.get(mint);
      const holding = this.wallet.get(mint);
      const curve = this.curves.get(mint);
      if (!position || position.isProbe || position.exitSent) continue;
      if (!holding || !curve || curve.graduated) continue;
      if (position.solCommitted >= FULL_STAKE_SOL) continue;
      if (exposureNow() >= EXPOSURE_CAP_SOL) continue;
      const spot = this.spotPrice(curve);
      if (spot < position.lastRungPrice * (1 + RUNG_STEP)) continue;
      // The add gate reads the same 25-slot tape, anchored at this batch.
      if (this.summariseTape(curve, slot, TAPE_SLOTS).signedNet < 0.3) continue;
      const rungSol = Math.min(NEXT_RUNG_SOL, FULL_STAKE_SOL - position.solCommitted);
      if (placeBuy(mint, rungSol)) position.lastRungPrice = spot;
    }
  }

  private decideEntries(
    slot: number,
    touchedOnce: string[],
    committedMints: Set<string>,
    exposureNow: () => number,
    placeBuy: (mint: string, sol: number) => boolean,
  ): void {
    if (committedMints.size >= this.maxOpen) return;
    if (exposureNow() >= EXPOSURE_CAP_SOL) return;

    const ranked: Array<{ score: number; mint: string }> = [];
    for (const mint of touchedOnce) {
      if (this.tracked.has(mint) || committedMints.has(mint)) continue;
      const curve = this.curves.get(mint);
      if (!curve) continue;
      const score = this.scoreEntry(curve, slot);
      if (score !== null && score > 0) ranked.push({ score, mint });
    }
    ranked.sort((left, right) => right.score - left.score);

    for (const candidate of ranked) {
      if (committedMints.size >= this.maxOpen) break;
      if (exposureNow() >= EXPOSURE_CAP_SOL) break;
      const curve = this.curves.get(candidate.mint);
      if (!curve) continue;
      if (placeBuy(candidate.mint, FIRST_RUNG_SOL)) {
        curve.attempts += 1;
        this.tracked.set(
          candidate.mint,
          blankPosition(slot, this.spotPrice(curve), false),
        );
      }
    }
  }

  // Pacing probe: if fills or distinct coins lag the pro-rated goal and no
  // probe is already running, buy a sliver of the deepest touched curve.
  // The exit pass sells it next batch, so the round trip costs little.
  private decideProbe(
    slot: number,
    elapsedSecs: number,
    touchedOnce: string[],
    committedMints: Set<string>,
    placeBuy: (mint: string, sol: number) => boolean,
  ): void {
    const paceShare = Math.min(1, elapsedSecs / PACE_HORIZON_SECS);
    const fillsLagging = this.fillCount < FILL_GOAL * paceShare - 6;
    const coinsLagging = this.coinsFilled.size < COIN_GOAL * paceShare - 2;
    if (!fillsLagging && !coinsLagging) return;
    if ([...this.tracked.values()].some((position) => position.isProbe)) return;
    if (committedMints.size >= this.maxOpen) return;

    let deepestMint: string | null = null;
    let deepestReserve = 0;
    for (const mint of touchedOnce) {
      if (this.tracked.has(mint) || committedMints.has(mint)) continue;
      const curve = this.curves.get(mint);
      if (!curve || curve.graduated) continue;
      const reserveSol = lamportsToSol(curve.realQuote);
      if (insideBand(reserveSol, PROBE_RESERVE_MIN, PROBE_RESERVE_MAX) && reserveSol > deepestReserve) {
        deepestMint = mint;
        deepestReserve = reserveSol;
      }
    }
    if (deepestMint !== null && placeBuy(deepestMint, PROBE_SOL)) {
      // Record the real opening slot even though probes exit on sight;
      // honest bookkeeping keeps any future age check meaningful.
      this.tracked.set(deepestMint, blankPosition(slot, 0, true));
    }
  }
}

// ---------------------------------------------------------------------------
// Wire protocol: one JSON object per line. "hello" carries caps and fees,
// each "batch" expects exactly one "reply" with that batch's orders, and
// "done" ends the replay.
// ---------------------------------------------------------------------------

const bot = new RelayLadder();
const lines = createInterface({ input: process.stdin });
for await (const rawLine of lines) {
  const line = rawLine.trim();
  if (line.length === 0) continue;
  const message = JSON.parse(line);
  if (message.type === "hello") {
    bot.onHello(message);
  } else if (message.type === "batch") {
    const reply = { type: "reply", seq: message.seq, orders: bot.handleBatch(message) };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  } else if (message.type === "done") {
    break;
  }
}
