// Zenbei's take on the Pump.fun 6-hour paper replay.
//
// Idea in one breath: most new coins are noise, so I only care about the
// rare launch that pulls a serious amount of real SOL into its curve almost
// immediately after birth. Speed of reserve-building is the signal; a coin
// that crawls to the same reserve over many minutes is usually one wallet
// painting prints, and a coin that teleports past the threshold in a single
// slot is usually a bundle looking for exit liquidity. Both get skipped.
//
// Once in, I press only winners: small pyramid adds while price and flow
// keep confirming, never close to graduation where the rug lives. Exits are
// all-or-nothing — a tight-ish stop for the many losers, a wide trailing
// stop on liquidation value so the rare runner can actually run, plus
// creator-sell / flow-flip / time-stop escape hatches.
//
// A tiny probe lane exists purely as insurance for the 20-distinct-coin
// round-trip guardrail: if completed round trips fall behind the pace the
// window demands, a dust-sized buy in a liquid curve is flipped straight
// back out.
//
// Determinism: no clock, no randomness, no I/O beyond the shim. Every
// decision uses only the current batch and what came before it (orders
// fill a couple of slots later, so chasing stale prints is pointless).

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- knobs

const LAMPORTS = Number(LAMPORTS_PER_SOL);

// Velocity gate, two lanes: blistering to a big reserve, or merely fast to
// an even bigger one. Age is slots since the CreateEvent we witnessed.
const LANE_A = { reserveSol: 24, maxAgeSlots: 90 };
const LANE_B = { reserveSol: 34, maxAgeSlots: 240 };
// Crossing batch already way past the lane threshold = one-slot bundle pump.
const ENTRY_RESERVE_CEILING = 38;
// Adds stop well before graduation (~85 SOL); late adds meet the dump.
const ADD_RESERVE_CEILING = 48;
const MIN_BUYER_COUNT = 9; // distinct buyers on the tape
const MAX_SELL_FRACTION = 0.25; // sell SOL share of all flow so far
const MAX_WHALE_SHARE = 0.55; // biggest buyer share of buy flow
const FLOW_WINDOW = 60; // slots looked at for "what's happening now"

// Sizing. The harness caps a batch's buys at 1% of real reserve, so the
// first ticket is mostly cap-bound; adds are intentionally smaller than
// the opener — each add re-bets on fresh confirmation, and spreading the
// same position cap over more proof-steps beats one heroic add.
const OPEN_TICKET_SOL = 0.35;
const ADD_TICKET_SOL = 0.25;
const POSITION_CAP_SOL = 1.1;
const ADD_GAP_SLOTS = 15;
const ADD_PRICE_STEP = 1.25; // price must be +25% vs previous buy
const BUY_SLIPPAGE = 2600; // bps; velocity entries move fast, allow room
const SELL_SLIPPAGE = 5500; // bps; getting out matters more than price

// Exits.
const STOP_RATIO = 0.9; // liquidation value vs cost
const TRAIL_ARM = 1.2; // peak ratio that arms the trailing stop
const TRAIL_GIVEBACK = 0.72; // sell when liq falls to 72% of its peak
const TAKE_RATIO = 4.5; // hard take-profit, don't get greedy past this
const HOLD_LIMIT_SLOTS = 450; // time stop; these coins live fast or die
const GRADUATION_ZONE_SOL = 79; // near migration, bank the win

// Probe lane pacing (guardrail insurance).
const ASSUMED_WINDOW = 54000; // slots in a 6h replay, roughly
const PROBE_TICKET_SOL = 0.025;
const PROBE_MIN_RESERVE = 10;
const ROUND_TRIP_GOAL = 23; // a little headroom over the 20-coin bar

// ---------------------------------------------------------------- bookkeeping

type Print = {
  slot: number;
  isBuy: boolean;
  sol: number;
  who: string;
  px: number;
};

type CoinNote = {
  bornSlot: number | null; // null = we never saw its creation
  creator: string | null;
  creatorDumped: boolean;
  prints: Print[];
  bestPx: number;
  lastPrintSlot: number;
  reserveNow: number; // real SOL after latest ingested trade
  reserveBeforeBatch: number; // real SOL before this batch's trades
};

type HoldingNote = {
  openedSlot: number;
  lastBuySlot: number;
  lastBuyPx: number;
  peakLiq: number;
  peakRatio: number;
  isProbe: boolean;
};

const coins = new Map<string, CoinNote>();
const holdings = new Map<string, HoldingNote>();
const boughtOnce = new Set<string>(); // filled buy of at least 0.01 SOL
const completedTrips = new Set<string>(); // bought, then filled sell
const everTouched = new Set<string>(); // any filled buy at all
let windowStartSlot = -1;
let ticketCounter = 0;

function ticketId(kind: string): string {
  ticketCounter += 1;
  return `${kind}-${ticketCounter}`;
}

function noteFor(mint: string, slot: number): CoinNote {
  let note = coins.get(mint);
  if (!note) {
    note = {
      bornSlot: null,
      creator: null,
      creatorDumped: false,
      prints: [],
      bestPx: 0,
      lastPrintSlot: slot,
      reserveNow: 0,
      reserveBeforeBatch: 0,
    };
    coins.set(mint, note);
  }
  return note;
}

// ---------------------------------------------------------------- curve math

function spotPx(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
}

// What the bag would actually fetch if dumped into the curve this instant:
// constant-product output, haircut ~1.25% for protocol+creator fees. This,
// not spot price, is what stops and trailing logic should watch.
function dumpValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vQuote = Number(curve.virtual_quote_reserves);
  const vToken = Number(curve.virtual_token_reserves);
  const amount = Number(tokens);
  if (vQuote <= 0 || vToken <= 0) return 0;
  return ((amount * vQuote) / (vToken + amount) / LAMPORTS) * 0.9875;
}

type Flow = {
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyerCount: number;
  whaleShare: number;
};

function recentFlow(note: CoinNote, nowSlot: number, lookback: number): Flow {
  const floor = nowSlot - lookback;
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  const byBuyer = new Map<string, number>();
  for (const p of note.prints) {
    if (p.slot < floor) continue;
    if (p.isBuy) {
      buySol += p.sol;
      buyCount += 1;
      byBuyer.set(p.who, (byBuyer.get(p.who) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
    }
  }
  let whale = 0;
  for (const spent of byBuyer.values()) whale = Math.max(whale, spent);
  return {
    buySol,
    sellSol,
    buyCount,
    buyerCount: byBuyer.size,
    whaleShare: buySol > 0 ? whale / buySol : 1,
  };
}

// ---------------------------------------------------------------- ingestion

// Fold one batch into our notes; returns mints that had events, in the
// order first touched. The pre-batch reserve snapshot is what lets entry
// logic detect the exact crossing batch later.
function absorb(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const ev of batch.events) {
    const note = noteFor(ev.mint, batch.slot);
    if (!seen.has(ev.mint)) {
      seen.add(ev.mint);
      touched.push(ev.mint);
      note.reserveBeforeBatch = note.reserveNow;
    }
    if (ev.event === 'CreateEvent') {
      note.bornSlot = ev.slot;
      note.creator = ev.creator;
    } else if (ev.event === 'TradeEvent') {
      if (note.creator === null) note.creator = ev.creator;
      const vToken = Number(BigInt(ev.virtual_token_reserves));
      const vQuote = Number(BigInt(ev.virtual_quote_reserves));
      const px = vToken > 0 ? vQuote / vToken : 0;
      if (px > note.bestPx) note.bestPx = px;
      note.lastPrintSlot = ev.slot;
      note.reserveNow = Number(BigInt(ev.real_quote_reserves)) / LAMPORTS;
      if (!ev.is_buy && note.creator !== null && ev.user === note.creator) {
        note.creatorDumped = true;
      }
      note.prints.push({
        slot: ev.slot,
        isBuy: ev.is_buy,
        sol: Number(BigInt(ev.sol_amount)) / LAMPORTS,
        who: ev.user,
        px,
      });
      // Bound memory: nothing we decide looks back more than ~700 slots.
      if (note.prints.length > 900) {
        const cutoff = batch.slot - 700;
        let drop = 0;
        while (drop < note.prints.length && note.prints[drop].slot < cutoff) drop += 1;
        if (drop > 0) note.prints.splice(0, drop);
      }
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      everTouched.add(fill.mint);
      if (Number(BigInt(fill.quote_lamports)) >= 0.01 * LAMPORTS) {
        boughtOnce.add(fill.mint);
      }
    } else if (boughtOnce.has(fill.mint)) {
      completedTrips.add(fill.mint);
    }
  }
  return touched;
}

// ---------------------------------------------------------------- exit rules

function shouldExit(
  state: BotState,
  batch: Batch,
  mint: string,
  note: HoldingNote,
  liqSol: number,
  costSol: number,
): boolean {
  const heldSlots = batch.slot - note.openedSlot;
  if (note.isProbe) return heldSlots >= 3; // probes flip straight back out

  const coin = coins.get(mint);
  if (coin?.creatorDumped) return true; // creator selling = thesis dead

  const ratio = costSol > 0 ? liqSol / costSol : 0;
  if (ratio <= STOP_RATIO && heldSlots >= 8) return true;
  if (ratio >= TAKE_RATIO) return true;
  // Wide trailing stop, armed only after a real run: let winners breathe.
  // Once the peak is a genuine multi-bagger, tighten the giveback from
  // 28% to 20% of peak liquidation value — at that size, protecting the
  // banked multiple matters more than squeezing out the last leg.
  const trailGiveback = note.peakRatio >= 2.5 ? 0.8 : TRAIL_GIVEBACK;
  if (note.peakRatio >= TRAIL_ARM && liqSol <= note.peakLiq * trailGiveback) return true;
  // Approaching graduation with a profit banked: take it before migration chaos.
  if (reserveSol(state, mint) >= GRADUATION_ZONE_SOL && ratio >= 1.05) return true;

  // Flow flip: sellers suddenly swamp the recent window while we're red
  // and already off the peak — the crowd is leaving, join them.
  if (coin && heldSlots >= 30) {
    const flow = recentFlow(coin, batch.slot, FLOW_WINDOW);
    if (
      flow.sellSol >= 1.2 &&
      flow.sellSol > flow.buySol * 2.4 &&
      ratio < 1.0 &&
      liqSol <= note.peakLiq * 0.9
    ) {
      return true;
    }
  }

  if (heldSlots >= HOLD_LIMIT_SLOTS) return true; // time stop governs the rest
  return false;
}

// ---------------------------------------------------------------- entry rules

type Prospect = { mint: string; rank: number; px: number };

// A prospect must be crossing a velocity lane *on this batch*: reserve was
// below the threshold before the batch and at/above it now, young enough,
// broad buyer base, sellers still a minority, creator hasn't dumped, price
// not already collapsed from its peak, and never held by us before.
function evaluateProspect(state: BotState, batch: Batch, mint: string): Prospect | null {
  const curve = state.curves.get(mint);
  const coin = coins.get(mint);
  if (!curve || !coin || curve.complete) return null;
  if (state.positions.has(mint) || holdings.has(mint)) return null;
  if (coin.creatorDumped || everTouched.has(mint)) return null;
  // Without a witnessed birth we can't prove velocity; such mints are
  // only ever probe material.
  if (coin.bornSlot === null) return null;

  const ageSlots = batch.slot - coin.bornSlot;
  const reserve = reserveSol(state, mint);
  if (reserve > ENTRY_RESERVE_CEILING) return null; // bundled one-slot pump
  const crossedA =
    reserve >= LANE_A.reserveSol &&
    coin.reserveBeforeBatch < LANE_A.reserveSol &&
    ageSlots <= LANE_A.maxAgeSlots;
  const crossedB =
    reserve >= LANE_B.reserveSol &&
    coin.reserveBeforeBatch < LANE_B.reserveSol &&
    ageSlots <= LANE_B.maxAgeSlots;
  if (!crossedA && !crossedB) return null;

  // At this age the tape still holds essentially every trade.
  const flow = recentFlow(coin, batch.slot, LANE_B.maxAgeSlots + 5);
  const totalFlow = flow.buySol + flow.sellSol;
  if (totalFlow <= 0) return null;
  if (flow.sellSol / totalFlow > MAX_SELL_FRACTION) return null;
  if (flow.buyerCount < MIN_BUYER_COUNT) return null;
  if (flow.whaleShare > MAX_WHALE_SHARE) return null;

  const px = spotPx(state, mint);
  if (px <= 0) return null;
  if (coin.bestPx > 0 && px < coin.bestPx * 0.6) return null; // dead bounce

  const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  if (capSol < 0.08) return null;

  // Rank simultaneous prospects: reserve built per slot first, then
  // breadth of the buyer base, penalising whale dominance.
  const velocity = reserve / Math.max(ageSlots, 1);
  const rank =
    Math.log1p(velocity) * 2.0 +
    Math.log1p(flow.buyerCount) * 0.8 +
    Math.log1p(reserve) * 0.5 -
    flow.whaleShare;
  return { mint, rank, px };
}

// Probe target: the most liquid fresh curve we haven't round-tripped,
// still actively trading, creator not dumping. Size is dust; the point is
// the round trip itself, not the PnL.
function pickProbe(state: BotState, batch: Batch, touched: string[]): string | null {
  let choice: string | null = null;
  let choiceReserve = 0;
  for (const mint of touched) {
    if (completedTrips.has(mint) || everTouched.has(mint) || holdings.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = reserveSol(state, mint);
    if (reserve < PROBE_MIN_RESERVE) continue;
    const coin = coins.get(mint);
    if (!coin || coin.creatorDumped) continue;
    if (batch.slot - coin.lastPrintSlot > 5) continue;
    if (reserve > choiceReserve) {
      choiceReserve = reserve;
      choice = mint;
    }
  }
  return choice;
}

// ---------------------------------------------------------------- sizing helper

// min(desired, harness cap) as lamports, or null when the result is dust
// below the caller's floor or unaffordable with the tx fee included.
function sizedBuy(
  state: BotState,
  mint: string,
  desiredSol: number,
  floorSol: number,
  freeCash: bigint,
  txFee: bigint,
): bigint | null {
  const cap = state.maxBuyLamports(mint);
  const desired = BigInt(Math.floor(desiredSol * LAMPORTS));
  const amount = desired < cap ? desired : cap;
  if (amount < BigInt(Math.floor(floorSol * LAMPORTS))) return null;
  if (freeCash < amount + txFee) return null;
  return amount;
}

// ---------------------------------------------------------------- main loop

await runBot({
  onBatch(state, batch) {
    if (windowStartSlot < 0) windowStartSlot = batch.slot;
    const touched = absorb(batch);
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const positionCap = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    const sellInFlight = new Set<string>();
    const buyInFlight = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
      else buyInFlight.add(pending.order.mint);
    }

    // Forget notes for positions that fully closed with nothing pending.
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint) && !buyInFlight.has(mint) && !sellInFlight.has(mint)) {
        holdings.delete(mint);
      }
    }

    // 1) Exits before anything else: a freed slot beats a new idea, and
    //    a stop that waits is a bigger loss.
    for (const [mint, bag] of state.positions) {
      if (orders.length >= orderCap) break;
      if (sellInFlight.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let note = holdings.get(mint);
      if (!note) {
        note = {
          openedSlot: batch.slot,
          lastBuySlot: batch.slot,
          lastBuyPx: spotPx(state, mint),
          peakLiq: 0,
          peakRatio: 0,
          isProbe: false,
        };
        holdings.set(mint, note);
      }
      const liq = dumpValueSol(state, mint, bag.token_amount);
      const cost = Number(bag.cost_lamports) / LAMPORTS;
      if (liq > note.peakLiq) note.peakLiq = liq;
      if (cost > 0 && liq / cost > note.peakRatio) note.peakRatio = liq / cost;

      if (shouldExit(state, batch, mint, note, liq, cost)) {
        orders.push({
          side: 'sell',
          client_id: ticketId('exit'),
          mint,
          token_amount: bag.token_amount,
          max_slippage_bps: SELL_SLIPPAGE,
        });
        freeCash -= txFee;
      }
    }

    // 2) Pyramid adds: only into positions that are winning, still being
    //    bought, priced at least one step above our last ticket, and far
    //    enough from graduation.
    for (const [mint, bag] of state.positions) {
      if (orders.length >= orderCap) break;
      const note = holdings.get(mint);
      if (!note || note.isProbe) continue;
      if (buyInFlight.has(mint) || sellInFlight.has(mint)) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      if (batch.slot - note.lastBuySlot < ADD_GAP_SLOTS) continue;
      const cost = Number(bag.cost_lamports) / LAMPORTS;
      if (cost >= POSITION_CAP_SOL) continue;
      const coin = coins.get(mint);
      if (!coin || coin.creatorDumped) continue;
      if (reserveSol(state, mint) > ADD_RESERVE_CEILING) continue;
      const px = spotPx(state, mint);
      if (px <= 0 || note.lastBuyPx <= 0) continue;
      if (px < note.lastBuyPx * ADD_PRICE_STEP) continue;
      const liq = dumpValueSol(state, mint, bag.token_amount);
      if (cost > 0 && liq / cost < 1.05) continue; // winners only
      const flow = recentFlow(coin, batch.slot, FLOW_WINDOW);
      if (flow.buySol - flow.sellSol < 0.1 || flow.buyCount < 3) continue;
      const amount = sizedBuy(
        state,
        mint,
        Math.min(ADD_TICKET_SOL, POSITION_CAP_SOL - cost),
        0.02,
        freeCash,
        txFee,
      );
      if (amount === null) continue;
      orders.push({
        side: 'buy',
        client_id: ticketId('add'),
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE,
      });
      note.lastBuySlot = batch.slot;
      note.lastBuyPx = px;
      freeCash -= amount + txFee;
    }

    // 3) Fresh velocity entries into whatever position slots remain,
    //    best-ranked prospect first. Sells sent above don't free a slot
    //    until they fill, so committed count stays as the shim reports.
    let committed = state.committedPositionCount();
    if (committed < positionCap && orders.length < orderCap) {
      const prospects: Prospect[] = [];
      for (const mint of touched) {
        if (buyInFlight.has(mint)) continue;
        const prospect = evaluateProspect(state, batch, mint);
        if (prospect) prospects.push(prospect);
      }
      prospects.sort((a, b) => b.rank - a.rank || (a.mint < b.mint ? -1 : 1));
      for (const prospect of prospects) {
        if (committed >= positionCap || orders.length >= orderCap) break;
        const amount = sizedBuy(state, prospect.mint, OPEN_TICKET_SOL, 0.03, freeCash, txFee);
        if (amount === null) continue;
        orders.push({
          side: 'buy',
          client_id: ticketId('open'),
          mint: prospect.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE,
        });
        holdings.set(prospect.mint, {
          openedSlot: batch.slot,
          lastBuySlot: batch.slot,
          lastBuyPx: prospect.px,
          peakLiq: 0,
          peakRatio: 0,
          isProbe: false,
        });
        committed += 1;
        freeCash -= amount + txFee;
      }
    }

    // 4) Probe lane, only when round-trip pace threatens the guardrail:
    //    either behind the linear pace for the goal, or late in the
    //    window with the 20-coin bar still unmet.
    const elapsed = batch.slot - windowStartSlot;
    const expectedTrips = Math.min(
      ROUND_TRIP_GOAL,
      (ROUND_TRIP_GOAL * elapsed) / ASSUMED_WINDOW,
    );
    const tripsInMotion = completedTrips.size + holdings.size;
    const behindPace = elapsed > 2500 && tripsInMotion < expectedTrips - 1.5;
    const lateScramble = elapsed > ASSUMED_WINDOW * 0.72 && completedTrips.size < 20;
    if ((behindPace || lateScramble) && committed < positionCap && orders.length < orderCap) {
      const mint = pickProbe(state, batch, touched);
      if (mint !== null && !buyInFlight.has(mint)) {
        const amount = sizedBuy(state, mint, PROBE_TICKET_SOL, 0.015, freeCash, txFee);
        if (amount !== null) {
          orders.push({
            side: 'buy',
            client_id: ticketId('probe'),
            mint,
            quote_lamports: amount,
            max_slippage_bps: BUY_SLIPPAGE,
          });
          holdings.set(mint, {
            openedSlot: batch.slot,
            lastBuySlot: batch.slot,
            lastBuyPx: spotPx(state, mint),
            peakLiq: 0,
            peakRatio: 0,
            isProbe: true,
          });
          freeCash -= amount + txFee;
        }
      }
    }

    return orders;
  },
});
