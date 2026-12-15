// mf-pump-paper-1215 — deterministic paper-trading bot for make.fun's pumpfun-replay
// template (pumpfun-forward-6h, ranked by net_pnl). Paper money only.
//
// Idea, in one paragraph: most pump.fun coins die within minutes and a small
// minority run toward bonding-curve completion (~85 SOL of real reserve, where
// price is roughly 15x the launch price). The order cap is 1% of a coin's real
// SOL reserve per reply, so a single buy is always small; meaningful exposure
// has to be built by adding repeatedly, in step with other buyers, while a
// coin is demonstrably running — and cut quickly when it stops. So the bot:
//   1. screens new coins for early, broad-based momentum (real reserve in a
//      tradeable band, many distinct buyers, buy-dominated recent flow, price
//      rising but not already parabolic or dumped from its peak, creator not
//      selling);
//   2. enters with a cap-sized buy and keeps adding cap-sized buys on a
//      cooldown while external buy flow confirms the move, up to a per-coin
//      share of equity;
//   3. exits on a trailing stop, a hard stop, momentum death (flow flips or
//      goes quiet), or banks part of a large gain and lets the rest ride.
// At most 5 coins are held at once (the harness cap), which forces rotation:
// dead positions are sold to free slots for fresh runners. Every decision is a
// pure function of the event stream — no clock, no randomness, no network —
// so two executions produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters
// Sizes are in SOL unless noted. Each value is a deliberate trade-off, not a
// fit to one window: the final window is fresh chain data.

const P = {
  // Entry band on real SOL reserve. Below ~2.5 SOL the 1% order cap is too
  // small to matter and the coin is mostly noise; above ~35 SOL the price
  // is already ~4.7x launch and the remaining run to completion is under
  // 3.2x while dump risk is highest. Slow runners that eventually complete
  // pass through this band with heavy trade counts, so the screen below
  // (crowd + flow + reserve velocity) is what separates them from the many
  // coins that merely touch the band and die.
  minRealSol: 2.5,
  maxRealSol: 35,
  // A coin must show a crowd, not one wallet painting the tape.
  minTrades: 20,
  minBuyers: 10,
  // Recent flow (last ~60 slots of trades) must be buy-dominated, and price
  // must be up over the last ~60 slots but not vertical (chasing a >2.6x
  // move buys the top of a spike that the 2-slot latency makes worse).
  flowWindowSlots: 60,
  minBuyShare: 0.65,
  momWindowSlots: 60,
  minMomentum: 1.04,
  maxMomentum: 2.6,
  // Never buy a coin already dumped well off its peak: that is distribution,
  // not a dip, on this venue.
  maxDrawdownFromPeak: 0.12,
  // Creator selling early is the single clearest rug tell available.
  creatorSellVetoSol: 0.05,
  // Adds: cap-sized, at most one per cooldown, only while other buyers are
  // spending at least this multiple of our add in the flow window (we follow
  // the crowd, we do not try to be the crowd — our own buys move the curve
  // and that impact is paid back on exit).
  addCooldownSlots: 5,
  addFlowMultiple: 1.0,
  // Per-coin exposure cap as a share of current equity. Five coins at this
  // cap would over-commit, so cash checks bind first; the cap mainly stops
  // one coin from eating the whole book.
  maxPositionShare: 0.5,
  // Exits. Round-trip curve fees are ~2.5%, so stops are set well clear of
  // fee noise. The trailing stop is wide because runners routinely wick
  // 15-25% mid-run; the hard stop bounds a single mistake.
  hardStop: 0.85, // sell all at <= 85% of average cost price
  trailStop: 0.65, // sell all at <= 65% of peak price since entry
  trailArm: 1.5, // trailing stop arms only once up 50% (before that, hard stop + flow death govern)
  // No partial profit-taking: the tail (a coin running several x) pays for
  // all the small losers, and banking early truncates exactly that tail.
  // bankAt is therefore set out of reach; the code path stays so the choice
  // is explicit rather than an omission.
  bankAt: 99,
  bankFraction: 0.4,
  // Pyramiding gate: adds only while price is at least this multiple of
  // average cost. Below it, a position is unproven and gets no more money;
  // averaging down into momentum that has already failed is how this
  // strategy loses, and the gate is the main defence.
  addMinMultiple: 1.32,
  // Momentum death: no trades for this long, or recent flow sell-dominated
  // while underwater, means the story is over.
  quietSlots: 600,
  deathBuyShare: 0.38,
  // Slippage tolerance (bps). Buys that miss can be retried next batch, so
  // keep them honest; exits must fill, so allow more.
  buySlippageBps: 900,
  sellSlippageBps: 1600,
  // Guardrail pacing: the harness wants round trips on >= 20 coins. If we
  // are behind that pace late in the run, loosen the entry screen rather
  // than finish unqualified. Slots are ~0.4s, so 27000 slots ~ 3 hours.
  paceSlots: 27_000,
  paceDistinct: 22,
};

// ---------------------------------------------------------------- per-coin state

interface FlowTrade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  peakPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  flow: FlowTrade[];
  samples: { slot: number; price: number; realSol: number }[];
  creator: string | null;
  creatorSoldSol: number;
  // position bookkeeping (mirrors fills we observe)
  entryPeakPrice: number;
  lastAddSlot: number;
  banked: boolean;
  everBought: boolean;
  closed: boolean;
  lastExitSlot: number;
}

const coins = new Map<string, Coin>();
let startSlot: number | null = null;
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      peakPrice: 0,
      lastTradeSlot: slot,
      trades: 0,
      buyers: new Set(),
      flow: [],
      samples: [],
      creator: null,
      creatorSoldSol: 0,
      entryPeakPrice: 0,
      lastAddSlot: -1_000_000,
      banked: false,
      everBought: false,
      closed: false,
      lastExitSlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Curve price in lamports per token unit, as a float (ratios are what matter). */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function flowStats(c: Coin, nowSlot: number): { buySol: number; sellSol: number; buyShare: number } {
  let buySol = 0;
  let sellSol = 0;
  for (const t of c.flow) {
    if (nowSlot - t.slot > P.flowWindowSlots) continue;
    if (t.buy) buySol += t.sol;
    else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  return { buySol, sellSol, buyShare: total > 0 ? buySol / total : 0 };
}

function priceAgo(c: Coin, nowSlot: number, windowSlots: number): number | null {
  // Oldest sample still inside the window is the reference; require the
  // window to actually span some time so momentum is not a single tick.
  let ref: number | null = null;
  for (const s of c.samples) {
    if (nowSlot - s.slot <= windowSlots) {
      ref = s.price;
      break;
    }
  }
  if (ref === null || c.samples.length === 0) return null;
  const oldest = c.samples[0];
  if (nowSlot - Math.max(oldest.slot, nowSlot - windowSlots) < windowSlots / 3) return null;
  return ref;
}

function equityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += BigInt(Math.floor(Number(holding.token_amount) * price));
  }
  return equity;
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) out.add(p.order.mint);
  return out;
}

// ---------------------------------------------------------------- strategy

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot === null) startSlot = slot;
  const caps = state.hello.caps;
  const txFee = state.txFeeLamports();

  // --- ingest events into per-coin state
  const touched = new Set<string>();
  for (const e of batch.events) {
    const c = coin(e.mint, slot);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = slot;
      c.creator = e.creator;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.peakPrice = Math.max(c.peakPrice, price);
      c.samples.push({ slot, price, realSol: 0 });
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const realSol = Number(BigInt(e.real_quote_reserves)) / Number(LAMPORTS_PER_SOL);
      c.trades += 1;
      c.lastTradeSlot = slot;
      c.peakPrice = Math.max(c.peakPrice, price);
      const sol = Number(BigInt(e.sol_amount)) / Number(LAMPORTS_PER_SOL);
      if (e.is_buy) c.buyers.add(e.user);
      else if (c.creator !== null && e.user === c.creator) c.creatorSoldSol += sol;
      c.flow.push({ slot, sol, buy: e.is_buy, user: e.user });
      const last = c.samples[c.samples.length - 1];
      if (!last || slot - last.slot >= 3) c.samples.push({ slot, price, realSol });
      else {
        last.price = price;
        last.realSol = realSol;
      }
    } else if (e.event === 'CompleteEvent') {
      c.closed = true;
    }
  }
  // prune flow/samples for touched coins (bounded memory, deterministic)
  for (const mint of touched) {
    const c = coins.get(mint)!;
    while (c.flow.length > 0 && slot - c.flow[0].slot > P.flowWindowSlots * 3) c.flow.shift();
    while (c.samples.length > 2 && slot - c.samples[0].slot > P.momWindowSlots * 4) c.samples.shift();
  }

  // --- observe fills for round-trip pacing
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtMints.add(f.mint);
    else if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
  }

  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  let free = state.freeCashLamports();
  const equity = equityLamports(state);
  const maxPositionLamports = BigInt(Math.floor(Number(equity) * P.maxPositionShare));

  // --- exits first: freeing a slot matters more than any new entry
  const exiting = new Set<string>();
  for (const [mint, holding] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || !c || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || holding.token_amount === 0n) continue;
    c.entryPeakPrice = Math.max(c.entryPeakPrice, price);
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const multiple = avgCost > 0 ? price / avgCost : 1;
    const flow = flowStats(c, slot);
    const quiet = slot - c.lastTradeSlot > P.quietSlots;
    const flowDead = flow.buySol + flow.sellSol > 0.2 && flow.buyShare < P.deathBuyShare;

    let sellFraction = 0;
    if (multiple <= P.hardStop) sellFraction = 1;
    else if (multiple >= P.trailArm && price <= c.entryPeakPrice * P.trailStop) sellFraction = 1;
    else if (quiet && multiple < 1.6) sellFraction = 1;
    else if (flowDead && multiple < 1.05) sellFraction = 1;
    else if (!c.banked && multiple >= P.bankAt) sellFraction = P.bankFraction;

    if (sellFraction > 0) {
      const tokens =
        sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 1000))) / 1000n;
      if (tokens > 0n && free >= txFee) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: P.sellSlippageBps,
        });
        free -= txFee;
        if (sellFraction >= 1) {
          exiting.add(mint);
          c.lastExitSlot = slot;
        } else c.banked = true;
      }
    }
  }

  // --- adds to held runners
  for (const [mint, holding] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pending.has(mint) || exiting.has(mint)) continue;
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || !c || curve.complete) continue;
    if (slot - c.lastAddSlot < P.addCooldownSlots) continue;
    if (holding.cost_lamports >= maxPositionLamports) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (avgCost > 0 && price < avgCost * P.addMinMultiple) continue; // pyramid winners only
    if (c.peakPrice > 0 && price < c.peakPrice * (1 - P.maxDrawdownFromPeak)) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < LAMPORTS_PER_SOL / 100n) continue;
    const room = maxPositionLamports - holding.cost_lamports;
    const amount = cap < room ? cap : room;
    const flow = flowStats(c, slot);
    const amountSol = Number(amount) / Number(LAMPORTS_PER_SOL);
    if (flow.buyShare < P.minBuyShare) continue;
    if (flow.buySol < amountSol * P.addFlowMultiple) continue;
    if (free < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
    free -= amount + txFee;
    c.lastAddSlot = slot;
  }

  // --- new entries, best score first
  let slotsFree = caps.max_open_positions - state.committedPositionCount() + exiting.size;
  if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
    const behindPace =
      slot - startSlot > P.paceSlots && roundTripped.size < P.paceDistinct;
    const candidates: { mint: string; score: number; amount: bigint }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || !c || curve.complete || c.closed) continue;
      if (slot - c.lastExitSlot < 150) continue; // no immediate re-entry churn
      if (c.creatorSoldSol > P.creatorSellVetoSol) continue;
      const realSol = Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
      const minReal = behindPace ? 1.0 : P.minRealSol;
      if (realSol < minReal || realSol > P.maxRealSol) continue;
      if (c.trades < (behindPace ? 8 : P.minTrades)) continue;
      if (c.buyers.size < (behindPace ? 5 : P.minBuyers)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (c.peakPrice > 0 && price < c.peakPrice * (1 - P.maxDrawdownFromPeak)) continue;
      const ref = priceAgo(c, slot, P.momWindowSlots);
      if (ref === null || ref <= 0) continue;
      const momentum = price / ref;
      if (momentum < (behindPace ? 1.0 : P.minMomentum) || momentum > P.maxMomentum) continue;
      const flow = flowStats(c, slot);
      if (flow.buyShare < (behindPace ? 0.5 : P.minBuyShare)) continue;
      if (flow.buySol < 0.35) continue; // somebody real is spending
      // Reserve velocity: runners add SOL to the curve fast. Require the
      // real reserve to be up materially versus ~25 slots ago, so we join
      // a move in progress instead of a coin merely sitting at a level.
      let realAgo: number | null = null;
      for (const s of c.samples) {
        if (slot - s.slot <= 25) {
          realAgo = s.realSol;
          break;
        }
      }
      if (!behindPace && realAgo !== null && realSol < realAgo * 1.18 + 0.8) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < LAMPORTS_PER_SOL / 100n) continue; // 0.01 SOL round-trip floor
      const amount = cap < maxPositionLamports ? cap : maxPositionLamports;
      // Score: momentum and crowd breadth, mildly favouring deeper reserve
      // (bigger cap, closer to completion) without chasing late entries.
      const score =
        Math.log(momentum) * 2 +
        Math.log(1 + c.buyers.size) * 0.35 +
        Math.log(1 + flow.buySol) * 0.5 +
        Math.log(1 + realSol) * 0.22;
      candidates.push({ mint, score, amount });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (free < cand.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.amount,
        max_slippage_bps: P.buySlippageBps,
      });
      free -= cand.amount + txFee;
      slotsFree -= 1;
      const c = coins.get(cand.mint)!;
      c.lastAddSlot = slot;
      c.banked = false;
      const curve = state.curves.get(cand.mint)!;
      c.entryPeakPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      c.everBought = true;
    }
  }

  return orders;
}

await runBot({ onBatch });
