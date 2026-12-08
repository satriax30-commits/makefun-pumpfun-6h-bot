// Surge & Dip — a two-sleeve paper-trading bot for the pump.fun 6h replay.
//
// hello: the bot answers one batch per slot with at most 16 orders, under the
// hello caps (5 open positions, buys capped at 1% of a curve's real SOL
// reserve, 2-slot latency). Every decision is deterministic: no clock, no
// randomness, only the batch stream, insertion-ordered maps and the seed-free
// tape each curve builds.
//
// Sleeve A — SURGE (early acceleration): a curve 500–2000 slots old
// (~2–7 minutes: fresh curves are mostly bundled launches that get dumped,
// so the bot waits until the tape has something to say) whose last 60
// slots show real buying — net SOL in, at least 8 distinct buyers, no
// single wallet dominating, price up a little but not yet run away,
// sitting near its window high. One buy (0.15 SOL), no pyramid: false
// starts cost little and the tape, not hope, decides the next coin.
//
// Sleeve B — DIP (runner pullback): OFF by default. It was tried on the
// dev window and lost badly (dip-on configs ran ~0.8 SOL worse than
// dip-off at the same surge settings): buying pullbacks on these curves
// is catching falling knives, not value. The code stays, gated by dipOn,
// so the choice is on the record.
//
// Exits (both sleeves, sell the whole position): take-profit +25% on cost,
// stop-loss −12%, a trailing stop that arms at +6% and exits 12% under the
// peak, a fade exit when net flow over 20 slots drops below −1.5 SOL (a
// dump in progress), and a 900-slot time limit that does not apply while
// the position is up 2%+. A completed curve is closed by the replay itself.
//
// Compliance pacing: the run must end with round trips of >= 0.01 SOL on
// >= 20 distinct mints. If the bot's own fills/coins lag a 30-coin /
// 60-fill pace scaled by elapsed block time, it opens tiny 0.01 SOL
// probe round trips on the most liquid traded curve and sells them as soon
// as the buy lands. Probes are insurance, not the strategy: the sleeves
// are expected to carry the count on their own. One of the 5 position
// slots is kept for probes (maxMain 3), so a full book never starves
// them. Probe-only test on dev: 30 coins / 31 trips for −0.026 SOL —
// cheap cover for a thin final window, where the 6h coin count is a
// quarter of the 24h dev window's.
//
// Fees shape every number here: ~1.25% curve fee per leg plus 0.000105 SOL
// of transaction fee per order, so a round trip costs ~2.5% + 0.00021 SOL
// before it earns anything. Stakes stay small and exits stay tight because
// most new curves die; the edge is many small shots at runners, cut fast.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Surge entry window, in slots. */
  surgeWindow: number;
  /** Surge: net buy SOL (buys minus sells) over the window. */
  surgeMinNet: number;
  /** Surge: buy trades in the window. */
  surgeMinBuys: number;
  /** Surge: distinct buying wallets in the window. */
  surgeMinBuyers: number;
  /** Surge: price now over window-start price, minus 1 (lower bound). */
  surgeMinUp: number;
  /** Surge: same rise, upper bound — skip curves that already ran away. */
  surgeMaxUp: number;
  /** Surge: price now at least this share of the window high. */
  surgeNearHigh: number;
  /** Surge: largest single wallet's share of the window's buy SOL. */
  surgeMaxBuyerShare: number;
  /** Surge: slots since CreateEvent, lower bound. */
  surgeMinAge: number;
  /** Surge: slots since CreateEvent, upper bound. */
  surgeMaxAge: number;
  /** Surge: curve real SOL at entry, lower bound. */
  surgeMinRq: number;
  /** Surge: curve real SOL at entry, upper bound. */
  surgeMaxRq: number;
  /** SOL staked in one position (single buy, no pyramid). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: exit when value reaches cost * (1 + tp). */
  tp: number;
  /** Stop loss: exit when value falls below cost * (1 - sl). */
  sl: number;
  /** Trailing stop: exit when value falls this far under its peak. */
  trail: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Fade window in slots for the dump-detection exit. */
  fadeWindow: number;
  /** Fade exit when net SOL over the fade window falls below -fadeSol. */
  fadeSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Dip sleeve on/off. */
  dipOn: boolean;
  /** Dip: run-up from first seen price (high / first - 1) needed. */
  dipRunUp: number;
  /** Dip: pullback from the recent high needed (1 - price / high). */
  dipPullback: number;
  /** Dip: how far back the recent high may be, in slots. */
  dipWindow: number;
  /** Dip: net-flow lookback in slots (must be >= 0). */
  dipFlowWindow: number;
  /** Dip: curve real SOL at entry, lower bound. */
  dipMinRq: number;
  /** Most main (surge + dip) positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets: coins and fills by the end of the window. */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time the pace is scaled over (the 6h final window). */
  paceSecs: number;
  /** Probe round-trip size in SOL. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  surgeWindow: 60,
  surgeMinNet: 3.0,
  surgeMinBuys: 4,
  surgeMinBuyers: 8,
  surgeMinUp: 0.02,
  surgeMaxUp: 0.25,
  surgeNearHigh: 0.97,
  surgeMaxBuyerShare: 0.4,
  surgeMinAge: 500,
  surgeMaxAge: 2000,
  surgeMinRq: 0.5,
  surgeMaxRq: 25,
  stakeSol: 0.15,
  minBuySol: 0.01,
  buySlipBps: 2000,
  tp: 0.25,
  sl: 0.12,
  trail: 0.12,
  trailArm: 0.06,
  fadeWindow: 20,
  fadeSol: 1.5,
  maxHold: 900,
  holdIfUp: 0.02,
  cooldown: 200,
  maxEntries: 2,
  dipOn: false,
  dipRunUp: 0.3,
  dipPullback: 0.1,
  dipWindow: 300,
  dipFlowWindow: 40,
  dipMinRq: 5,
  maxMain: 3,
  maxExposureSol: 2,
  targetCoins: 30,
  targetFills: 60,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Price of the first trade ever seen on this curve. */
  firstPrice: number;
  /** Highest trade price seen, and the slot it was seen at. */
  highPrice: number;
  highSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.surgeWindow, p.fadeWindow, p.dipWindow, p.dipFlowWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, firstPrice: 0, highPrice: 0, highSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Surge entry signal on a curve's tape at slot `now`. */
  const surgeSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.surgeMinRq || rqSol > p.surgeMaxRq) return false;
    if (t.created === null || now - t.created < p.surgeMinAge || now - t.created > p.surgeMaxAge) return false;
    const from = now - p.surgeWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.surgeMinBuys || byUser.size < p.surgeMinBuyers) return false;
    if (buySol - sellSol < p.surgeMinNet) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.surgeMinUp || up > p.surgeMaxUp) return false;
    if (last < high * p.surgeNearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.surgeMaxBuyerShare * buySol) return false;
    return true;
  };

  /** Dip entry signal on a curve's tape at slot `now` (price = current price). */
  const dipSignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (!p.dipOn) return false;
    if (rqSol < p.dipMinRq) return false;
    if (t.created === null || now - t.created < 60) return false;
    if (t.firstPrice <= 0 || t.highPrice <= 0) return false;
    if (now - t.highSlot > p.dipWindow) return false;
    if (t.highPrice / t.firstPrice - 1 < p.dipRunUp) return false;
    if (price > t.highPrice * (1 - p.dipPullback)) return false;
    if (flow(t, now, p.dipFlowWindow) < 0) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (t.firstPrice <= 0) t.firstPrice = price;
          if (price > t.highPrice) {
            t.highPrice = price;
            t.highSlot = e.slot;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: whole-position sells on TP / SL / trailing / fade / time.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.tp)) exit = true;
        if (!exit && value < cost * (1 - p.sl)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries: surge first, dip second, one small buy per coin.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const surge = surgeSignal(t, now, rqSol);
        const dip = !surge && dipSignal(t, now, rqSol, price);
        if (!surge && !dip) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
