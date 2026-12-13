// Pump.fun 6h paper replay bot: mature-momentum entries with pyramiding,
// trailing liquidation-value exits, and a small probe lane that keeps the
// 20-coin round-trip guardrail on pace.
//
// Protocol shape (agent-fun/replay/v2): the harness sends one hello, then a
// batch per slot carrying that slot's events, marks and fills; we answer each
// batch with orders. Orders decided on slot s fill around slot s+2, so every
// decision here uses only information already present in the current batch
// or earlier ones. The bot is fully deterministic: no clock, no randomness,
// no I/O beyond the shim, and iteration is always insertion ordered.
//
// Strategy sketch:
//   * Track a short tape per mint (recent trades, buyers, creator activity).
//   * Enter only coins that already proved demand: some age past the bundled
//     launch slots, a real SOL reserve large enough that the 1%-of-reserve
//     order cap is meaningful, strong net inflow over the last window, many
//     distinct buyers, no single buyer dominating, creator has not sold,
//     and a price that rose moderately rather than going parabolic.
//   * Start modestly, then pyramid adds while flow and price keep confirming,
//     capped per position. Round-trip fees are ~2.5%, so dust buys are waste.
//   * Exit the whole position on stop-loss, trailing drawdown from the peak
//     liquidation value, creator sell, flow reversal, stagnation, time stop,
//     or near graduation.
//   * If completed round trips fall behind the pace needed for 20 distinct
//     coins over an assumed ~54k-slot window, spend a free slot on a tiny
//     probe buy in a liquid curve and sell it right after it fills.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MIN_AGE_SLOTS = 25; // skip the bundled-launch slots
const MAX_AGE_SLOTS = 6000; // stale curves rarely restart cleanly
const MIN_REAL_SOL = 3.0; // below this the 1% order cap is too small
const MAX_REAL_SOL = 62.0; // near graduation the remaining upside is thin
const FLOW_WINDOW = 250; // slots of tape used for entry flow
const FAST_WINDOW = 60; // slots of tape used for immediate confirmation
const MIN_NET_FLOW_SOL = 0.9;
const MIN_FAST_NET_SOL = 0.15;
const MIN_BUY_RATIO = 0.62; // buy SOL / (buy+sell SOL) in FLOW_WINDOW
const MIN_DISTINCT_BUYERS = 8;
const MAX_TOP_BUYER_SHARE = 0.5;
const MIN_MOMENTUM = 1.04; // price now vs price at window start
const MAX_MOMENTUM = 2.4; // already parabolic: chasing is negative EV
const MIN_TRADES_WINDOW = 10;

// Sizing.
const FIRST_BUY_SOL = 0.1;
const ADD_BUY_SOL = 0.12;
const MAX_POSITION_SOL = 0.85;
const ADD_COOLDOWN_SLOTS = 18;
const ADD_MIN_PRICE_GAIN = 1.04; // vs last buy price
const BUY_SLIPPAGE_BPS = 1800;
const SELL_SLIPPAGE_BPS = 5500;

// Exits.
const STOP_RATIO = 0.72; // liquidation value vs cost
const TRAIL_ARM_RATIO = 1.3; // peak liq/cost needed before trailing bites
const TRAIL_DROP = 0.8; // sell at 80% of peak liquidation value
const HARD_TAKE_RATIO = 3.2; // bank a huge winner even without a pullback
const STAGNATION_SLOTS = 1100;
const STAGNATION_RATIO = 1.08;
const TIME_STOP_SLOTS = 2600;
const GRADUATION_REAL_SOL = 76;

// Probe lane (guardrail insurance).
const ASSUMED_WINDOW_SLOTS = 54000;
const PROBE_BUY_SOL = 0.025;
const PROBE_MIN_REAL_SOL = 4.0;
const TARGET_ROUND_TRIPS = 23; // a little headroom over the 20-coin bar

// ------------------------------------------------------------------ state

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintWatch {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  creatorSold: boolean;
  tape: TapePrint[];
  peakPrice: number;
  lastTradeSlot: number;
}

interface PositionMeta {
  mint: string;
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  buyCount: number;
  spentSol: number;
  peakLiqSol: number;
  peakRatio: number;
  probe: boolean;
  sellSentSlot: number;
}

const watches = new Map<string, MintWatch>();
const metas = new Map<string, PositionMeta>();
const boughtMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // bought mints with a filled sell
const everHeld = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;

function nextId(tag: string): string {
  orderSeq += 1;
  return `${tag}${orderSeq}`;
}

function watchFor(mint: string, slot: number): MintWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      creatorSold: false,
      tape: [],
      peakPrice: 0,
      lastTradeSlot: slot,
    };
    watches.set(mint, w);
  }
  return w;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c === undefined ? 0 : Number(c.real_quote_reserves) / SOL;
}

// Approximate SOL received for selling `tokens` into the curve right now,
// after the ~1.25% protocol+creator fee. Constant-product liquidation value.
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  return ((t * vq) / (vt + t) / SOL) * 0.9875;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  distinctBuyers: number;
  topBuyerShare: number;
  startPrice: number;
  trades: number;
}

function flowStats(w: MintWatch, nowSlot: number, window: number): FlowStats {
  const from = nowSlot - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  let startPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const p of w.tape) {
    if (p.slot < from) continue;
    if (startPrice === 0) startPrice = p.price;
    if (p.buy) {
      buySol += p.sol;
      buys += 1;
      perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
      sells += 1;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    buySol,
    sellSol,
    buys,
    sells,
    distinctBuyers: perBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    startPrice,
    trades: buys + sells,
  };
}

// ------------------------------------------------------------------ ingest

function ingestBatch(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events) {
    const w = watchFor(e.mint, batch.slot);
    if (!touchedSet.has(e.mint)) {
      touchedSet.add(e.mint);
      touched.push(e.mint);
    }
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
      w.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      if (w.creator === null) w.creator = e.creator;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const price = vt > 0 ? vq / vt : 0;
      if (price > w.peakPrice) w.peakPrice = price;
      w.lastTradeSlot = e.slot;
      if (!e.is_buy && w.creator !== null && e.user === w.creator) {
        w.creatorSold = true;
      }
      w.tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / SOL,
        user: e.user,
        price,
      });
      // Keep the tape bounded; entry windows never look back further.
      if (w.tape.length > 900) {
        const cutoff = batch.slot - 700;
        let drop = 0;
        while (drop < w.tape.length && w.tape[drop].slot < cutoff) drop += 1;
        if (drop > 0) w.tape.splice(0, drop);
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      everHeld.add(f.mint);
      if (Number(BigInt(f.quote_lamports)) >= 0.01 * SOL) boughtMints.add(f.mint);
    } else if (boughtMints.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }
  return touched;
}

// ------------------------------------------------------------------ exits

function exitReason(
  state: BotState,
  batch: Batch,
  meta: PositionMeta,
  liqSol: number,
  costSol: number,
): string | null {
  const w = watches.get(meta.mint);
  const age = batch.slot - meta.firstBuySlot;
  if (meta.probe) return age >= 3 ? 'probe-done' : null;
  if (w !== undefined && w.creatorSold) return 'creator-sold';
  const ratio = costSol > 0 ? liqSol / costSol : 0;
  if (ratio <= STOP_RATIO && age >= 8) return 'stop-loss';
  if (ratio >= HARD_TAKE_RATIO) return 'hard-take';
  if (meta.peakRatio >= TRAIL_ARM_RATIO && liqSol <= meta.peakLiqSol * TRAIL_DROP) {
    return 'trailing';
  }
  if (realSolOf(state, meta.mint) >= GRADUATION_REAL_SOL && ratio >= 1.05) {
    return 'near-graduation';
  }
  // Flow reversal: sellers suddenly dominate the fast window.
  if (w !== undefined && age >= 30) {
    const fast = flowStats(w, batch.slot, FAST_WINDOW);
    if (
      fast.sellSol >= 0.8 &&
      fast.sellSol > fast.buySol * 1.9 &&
      liqSol <= meta.peakLiqSol * 0.94
    ) {
      return 'flow-reversal';
    }
  }
  if (age >= STAGNATION_SLOTS && ratio < STAGNATION_RATIO) return 'stagnation';
  if (age >= TIME_STOP_SLOTS) return 'time-stop';
  return null;
}

// ------------------------------------------------------------------ entries

interface Candidate {
  mint: string;
  score: number;
  price: number;
}

function scoreCandidate(state: BotState, batch: Batch, mint: string): Candidate | null {
  const curve = state.curves.get(mint);
  const w = watches.get(mint);
  if (curve === undefined || w === undefined || curve.complete) return null;
  if (state.positions.has(mint) || metas.has(mint)) return null;
  if (w.creatorSold) return null;

  const born = w.createdSlot ?? w.firstSeenSlot;
  const age = batch.slot - born;
  if (w.createdSlot !== null && (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS)) return null;
  if (w.createdSlot === null && age < MIN_AGE_SLOTS) return null;

  const real = realSolOf(state, mint);
  if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) return null;

  const flow = flowStats(w, batch.slot, FLOW_WINDOW);
  if (flow.trades < MIN_TRADES_WINDOW) return null;
  const net = flow.buySol - flow.sellSol;
  if (net < MIN_NET_FLOW_SOL) return null;
  const total = flow.buySol + flow.sellSol;
  if (total <= 0 || flow.buySol / total < MIN_BUY_RATIO) return null;
  if (flow.distinctBuyers < MIN_DISTINCT_BUYERS) return null;
  if (flow.topBuyerShare > MAX_TOP_BUYER_SHARE) return null;

  const fast = flowStats(w, batch.slot, FAST_WINDOW);
  if (fast.buySol - fast.sellSol < MIN_FAST_NET_SOL) return null;
  if (fast.buys < 3) return null;

  const price = priceOf(state, mint);
  if (price <= 0 || flow.startPrice <= 0) return null;
  const momentum = price / flow.startPrice;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;
  // Do not buy a coin already far below its peak: that is a dead bounce.
  if (w.peakPrice > 0 && price < w.peakPrice * 0.55) return null;

  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  if (capSol < 0.03) return null;

  const score =
    Math.log1p(net) * 2.2 +
    Math.log1p(flow.distinctBuyers) * 1.1 +
    Math.log1p(fast.buySol - fast.sellSol) * 1.6 +
    Math.min(momentum - 1, 1) * 1.4 +
    Math.log1p(real) * 0.35 -
    flow.topBuyerShare * 1.2;
  return { mint, score, price };
}

function probeCandidate(state: BotState, batch: Batch, touched: string[]): string | null {
  let best: string | null = null;
  let bestReal = 0;
  for (const mint of touched) {
    if (roundTripped.has(mint) || everHeld.has(mint) || metas.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const real = realSolOf(state, mint);
    if (real < PROBE_MIN_REAL_SOL) continue;
    const w = watches.get(mint);
    if (w === undefined || w.creatorSold) continue;
    if (batch.slot - w.lastTradeSlot > 5) continue;
    if (real > bestReal) {
      bestReal = real;
      best = mint;
    }
  }
  return best;
}

// ------------------------------------------------------------------ main loop

await runBot({
  onHello(state) {
    // hello carries caps/fees; nothing to precompute beyond noting them.
    void state.hello.caps.max_open_positions;
  },

  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingestBatch(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // Drop metas for positions that are fully closed and have nothing pending.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        metas.delete(mint);
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = {
          mint,
          firstBuySlot: batch.slot,
          lastBuySlot: batch.slot,
          lastBuyPrice: priceOf(state, mint),
          buyCount: 1,
          spentSol: Number(holding.cost_lamports) / SOL,
          peakLiqSol: 0,
          peakRatio: 0,
          probe: false,
          sellSentSlot: -1,
        };
        metas.set(mint, meta);
      }
      const liq = liquidationSol(state, mint, holding.token_amount);
      const cost = Number(holding.cost_lamports) / SOL;
      if (liq > meta.peakLiqSol) meta.peakLiqSol = liq;
      if (cost > 0 && liq / cost > meta.peakRatio) meta.peakRatio = liq / cost;

      const reason = exitReason(state, batch, meta, liq, cost);
      if (reason !== null) {
        orders.push({
          side: 'sell',
          client_id: nextId('x'),
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        meta.sellSentSlot = batch.slot;
        freeCash -= txFee;
      }
    }

    // ---- pyramid adds on confirming winners.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const meta = metas.get(mint);
      if (meta === undefined || meta.probe) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      if (batch.slot - meta.lastBuySlot < ADD_COOLDOWN_SLOTS) continue;
      const cost = Number(holding.cost_lamports) / SOL;
      if (cost >= MAX_POSITION_SOL) continue;
      const w = watches.get(mint);
      if (w === undefined || w.creatorSold) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || meta.lastBuyPrice <= 0) continue;
      if (price < meta.lastBuyPrice * ADD_MIN_PRICE_GAIN) continue;
      const liq = liquidationSol(state, mint, holding.token_amount);
      if (cost > 0 && liq / cost < 1.05) continue; // only add to winners
      const fast = flowStats(w, batch.slot, FAST_WINDOW);
      if (fast.buySol - fast.sellSol < 0.1 || fast.buys < 3) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(Math.min(ADD_BUY_SOL, MAX_POSITION_SOL - cost) * SOL));
      const amount = want < cap ? want : cap;
      if (amount < BigInt(Math.floor(0.02 * SOL))) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        client_id: nextId('a'),
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      meta.lastBuySlot = batch.slot;
      meta.lastBuyPrice = price;
      meta.buyCount += 1;
      meta.spentSol += Number(amount) / SOL;
      freeCash -= amount + txFee;
    }

    // ---- fresh entries fill remaining position slots, best score first.
    let committed = state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill, so committed
    // stays as the shim reports it; that keeps us inside the position cap.
    if (committed < maxPositions && orders.length < maxOrders) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (pendingBuy.has(mint)) continue;
        const c = scoreCandidate(state, batch, mint);
        if (c !== null) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (committed >= maxPositions || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(c.mint);
        const want = BigInt(Math.floor(FIRST_BUY_SOL * SOL));
        const amount = want < cap ? want : cap;
        if (amount < BigInt(Math.floor(0.03 * SOL))) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({
          side: 'buy',
          client_id: nextId('e'),
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        metas.set(c.mint, {
          mint: c.mint,
          firstBuySlot: batch.slot,
          lastBuySlot: batch.slot,
          lastBuyPrice: c.price,
          buyCount: 1,
          spentSol: Number(amount) / SOL,
          peakLiqSol: 0,
          peakRatio: 0,
          probe: false,
          sellSentSlot: -1,
        });
        committed += 1;
        freeCash -= amount + txFee;
      }
    }

    // ---- probe lane: only when round-trip pace threatens the guardrail.
    const elapsed = batch.slot - firstSlot;
    const expected = (TARGET_ROUND_TRIPS * elapsed) / ASSUMED_WINDOW_SLOTS;
    const inFlightTrips = roundTripped.size + metas.size;
    const behindPace = elapsed > 2500 && inFlightTrips < expected - 1.5;
    const latePanic =
      elapsed > ASSUMED_WINDOW_SLOTS * 0.72 && roundTripped.size < 20;
    if (
      (behindPace || latePanic) &&
      committed < maxPositions &&
      orders.length < maxOrders
    ) {
      const mint = probeCandidate(state, batch, touched);
      if (mint !== null && !pendingBuy.has(mint)) {
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(PROBE_BUY_SOL * SOL));
        const amount = want < cap ? want : cap;
        if (amount >= BigInt(Math.floor(0.015 * SOL)) && freeCash >= amount + txFee) {
          orders.push({
            side: 'buy',
            client_id: nextId('p'),
            mint,
            quote_lamports: amount,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          metas.set(mint, {
            mint,
            firstBuySlot: batch.slot,
            lastBuySlot: batch.slot,
            lastBuyPrice: priceOf(state, mint),
            buyCount: 1,
            spentSol: Number(amount) / SOL,
            peakLiqSol: 0,
            peakRatio: 0,
            probe: true,
            sellSentSlot: -1,
          });
          freeCash -= amount + txFee;
        }
      }
    }

    return orders;
  },
});
