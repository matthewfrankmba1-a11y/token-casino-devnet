// The peer-to-peer sportsbook: games, pools, bets and settlement, saved to disk.
//
// Money flow: a bet moves the player's tokens into the house account, where they sit in
// escrow until the game ends. The house never takes the other side of a bet. At the end
// the escrow is paid out by settlePool (lib/pools.js); the house keeps only the fee.
//
// Payouts are idempotent across crashes: each one is marked 'sending' and saved before
// it is sent. If the process dies mid-send, the payout is not retried on restart (it may
// have landed); it is logged for the operator to check by hand instead.
import fs from 'node:fs';
import path from 'node:path';
import { sidesFor, settlePool, odds, totals } from './pools.js';
import { winnerOf } from './sports.js';

const HOUR = 3600_000, DAY = 24 * HOUR;
const utcDays = (now, offsets) => offsets.map((o) => new Date(now + o * DAY).toISOString().slice(0, 10));

export class Sportsbook {
  /**
   * @param o.file        where games and bets are saved
   * @param o.provider    { schedule(days), lookup(id) } from lib/sports.js
   * @param o.feeBps      house fee in basis points of the losing side (200 = 2%)
   * @param o.pay         async (walletBase58, amount) => signature
   * @param o.alert       (message) => void
   * @param o.failedLog   file for payouts that need a human
   */
  constructor(o) {
    Object.assign(this, { feeBps: 200, maxPerWallet: 5000, voidAfterMs: 4 * DAY, alert: () => {}, ...o });
    this.games = new Map();
    this.holds = new Map(); // id -> { gameId, wallet, side, amount } for bets being signed
    this.queue = Promise.resolve();
    try {
      for (const g of JSON.parse(fs.readFileSync(this.file, 'utf8')).games || []) this.games.set(g.id, g);
    } catch { /* first run */ }
    // A payout caught mid-send by a crash may or may not have landed: never resend it blindly.
    for (const g of this.games.values()) for (const p of g.payouts || []) {
      if (p.status === 'sending') { p.status = 'failed'; p.error = 'server stopped while sending; check the chain before paying by hand'; this.logFailed(g, p); }
    }
    this.save();
    for (const g of this.games.values()) if (g.state === 'paying') this.enqueue(() => this.payAll(g));
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify({ games: [...this.games.values()] }));
    fs.renameSync(this.file + '.tmp', this.file);
  }
  enqueue(fn) { this.queue = this.queue.then(fn).catch((e) => console.error('[sports]', e)); return this.queue; }
  logFailed(g, p) {
    if (this.failedLog) fs.appendFileSync(this.failedLog, JSON.stringify({ at: new Date().toISOString(), kind: 'sports', game: g.id, wallet: p.wallet, payout: p.amount, error: p.error }) + '\n');
    this.alert(`a sportsbook payout of ${p.amount} to ${p.wallet} for ${g.away} @ ${g.home} needs checking (see failed-payouts.jsonl)`);
  }

  /** Tokens the house holds for players: stakes in open pools plus payouts not yet sent. */
  escrow() {
    let n = 0;
    for (const g of this.games.values()) {
      if (g.state === 'open') n += g.bets.reduce((a, b) => a + b.amount, 0);
      else if (g.state === 'paying') n += g.payouts.filter((p) => p.status === 'due' || p.status === 'sending').reduce((a, p) => a + p.amount, 0);
    }
    for (const h of this.holds.values()) n += h.amount;
    return n;
  }

  isOpen(g, now = Date.now()) { return g.state === 'open' && g.status === 'scheduled' && now < g.start; }

  /** Pulls today's and tomorrow's games, then checks results for games that have bets. */
  async refresh(now = Date.now()) {
    const fresh = await this.provider.schedule(utcDays(now, [0, 1])); // only games not yet started can join
    for (const f of fresh) this.upsert(f, now);
    for (const g of this.games.values()) {
      if (g.state !== 'open' || now < g.start) continue;
      if (g.bets.length === 0) continue;
      let latest = null;
      try { latest = await this.provider.lookup(g.id); } catch (e) { console.warn('[sports] lookup', g.id, e.message); }
      if (latest) this.upsert(latest, now);
      this.maybeSettle(g, now);
    }
    // Forget finished or betless games after two days.
    for (const [id, g] of this.games) {
      const old = now > g.start + 2 * DAY;
      if (old && (g.state === 'done' || (g.state === 'open' && g.bets.length === 0))) this.games.delete(id);
    }
    this.save();
  }

  upsert(f, now = Date.now()) {
    const g = this.games.get(f.id);
    if (!g) {
      // Only games that haven't started can join the board.
      if (f.status !== 'scheduled' || f.start <= now) return;
      this.games.set(f.id, { ...f, sides: sidesFor(f.sport), state: 'open', bets: [], createdAt: now });
      return;
    }
    if (g.state !== 'open') return;
    // Names and league never change after bets exist; the kickoff time can move.
    // A game that had bets and then reports 'scheduled' again (postponed into the future)
    // keeps its existing start, so bets can't be placed after the original kickoff.
    const keepStart = g.bets.length > 0 && f.start > g.start && now >= g.start;
    Object.assign(g, { status: f.status, homeScore: f.homeScore, awayScore: f.awayScore, start: keepStart ? g.start : f.start });
    if (keepStart && f.status === 'scheduled') g.status = 'live';
  }

  maybeSettle(g, now = Date.now()) {
    if (g.state !== 'open') return;
    if ([...this.holds.values()].some((h) => h.gameId === g.id)) return; // a bet is still landing
    if (g.status === 'final') this.settle(g, winnerOf(g), now);
    else if (g.status === 'void') this.settle(g, null, now, 'cancelled or postponed');
    else if (now > g.start + this.voidAfterMs) this.settle(g, null, now, 'no result reported');
  }

  /** Locks in the result and queues the payouts. winner null = refund everyone. */
  settle(g, winner, now = Date.now(), note) {
    if (g.state !== 'open') throw new Error('already settled');
    const r = settlePool(g.bets, g.sides, winner, this.feeBps);
    g.result = { winner, kind: r.kind, fee: r.fee, note: note || null, at: now };
    g.payouts = Object.entries(r.payouts).map(([wallet, amount]) => ({ wallet, amount, status: 'due' }));
    g.state = g.payouts.length ? 'paying' : 'done';
    this.save();
    if (g.state === 'paying') this.enqueue(() => this.payAll(g));
  }

  async payAll(g) {
    for (const p of g.payouts) {
      if (p.status !== 'due') continue;
      p.status = 'sending'; this.save();
      try { p.sig = await this.pay(p.wallet, p.amount); p.status = 'paid'; }
      catch (e) { p.status = 'failed'; p.error = String(e.message).slice(0, 200); this.logFailed(g, p); }
      this.save();
    }
    g.state = 'done'; this.save();
  }

  /** Checks a new bet and holds its place while the player signs. Returns a reason or null. */
  hold(id, gameId, wallet, side, amount, now = Date.now()) {
    const g = this.games.get(gameId);
    if (!g) return 'That game is not on the board.';
    if (!this.isOpen(g, now)) return 'Betting on that game has closed.';
    if (!g.sides.includes(side)) return 'Pick a side for that game.';
    const mine = [...g.bets, ...[...this.holds.values()].filter((h) => h.gameId === gameId)].filter((b) => b.wallet === wallet);
    if (mine.some((b) => b.side !== side)) return 'You already backed the other side of this game.';
    if (mine.reduce((a, b) => a + b.amount, 0) + amount > this.maxPerWallet) return `You can put at most ${this.maxPerWallet} on one game.`;
    this.holds.set(id, { gameId, wallet, side, amount });
    return null;
  }
  release(id) { this.holds.delete(id); }
  /** Books a bet whose stake has landed in escrow. */
  commit(id, sig, now = Date.now()) {
    const h = this.holds.get(id);
    if (!h) throw new Error('no hold');
    this.holds.delete(id);
    const g = this.games.get(h.gameId);
    g.bets.push({ wallet: h.wallet, side: h.side, amount: h.amount, sig, at: now });
    this.save();
    return g;
  }

  /** The board as players see it. Bets are shown as totals plus the caller's own. */
  view(g, wallet, now = Date.now()) {
    return {
      id: g.id, league: g.league, sport: g.sport, home: g.home, away: g.away, start: g.start,
      status: g.status, homeScore: g.homeScore, awayScore: g.awayScore, sides: g.sides,
      open: this.isOpen(g, now), state: g.state,
      totals: totals(g.bets, g.sides), bettors: new Set(g.bets.map((b) => b.wallet)).size,
      odds: odds(g.bets, g.sides, this.feeBps),
      result: g.result ? { winner: g.result.winner, kind: g.result.kind, note: g.result.note } : null,
      mine: wallet ? g.bets.filter((b) => b.wallet === wallet).map((b) => ({ side: b.side, amount: b.amount, sig: b.sig })) : [],
      myPayout: wallet ? (g.payouts || []).filter((p) => p.wallet === wallet).map((p) => ({ amount: p.amount, status: p.status, sig: p.sig || null }))[0] || null : null,
    };
  }
  board(wallet, now = Date.now()) {
    return [...this.games.values()]
      // Games nobody bet on drop off at kickoff; settled games stay up for a day.
      .filter((g) => (g.bets.length > 0 || now < g.start) && (g.state !== 'done' || now - g.start < DAY || (wallet && g.bets.some((b) => b.wallet === wallet))))
      .sort((a, b) => a.start - b.start)
      .map((g) => this.view(g, wallet, now));
  }
}
