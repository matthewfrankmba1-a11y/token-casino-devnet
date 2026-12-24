// Spending limits that bound how much the hot wallet can lose, whatever a client does.
//
// Each limit is independent, so a bypass of one (say, rotating IP addresses past the
// per-IP limit) still runs into the global daily caps and the SOL floor.
import fs from 'node:fs';
import path from 'node:path';

/** Counts events per key in a sliding time window. */
export class RateLimiter {
  constructor(limit, windowMs) { this.limit = limit; this.windowMs = windowMs; this.hits = new Map(); }
  /** Records a hit and returns true if it is within the limit. Rejected hits are not counted. */
  allow(key, now = Date.now()) {
    const from = now - this.windowMs;
    const list = (this.hits.get(key) || []).filter((t) => t > from);
    if (list.length >= this.limit) { this.hits.set(key, list); return false; }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }
  /** Takes back the latest hit, for an action that was allowed but then failed. */
  undo(key) { this.hits.get(key)?.pop(); }
  prune(now = Date.now()) {
    for (const [k, list] of this.hits) if (!list.some((t) => t > now - this.windowMs)) this.hits.delete(k);
  }
}

/** UTC calendar day, used to reset the daily caps. */
export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/**
 * Daily totals, saved to disk so a restart can't reset them:
 *   faucetClaims  faucet payouts today
 *   bets          bets accepted today
 *   flips         coin flips accepted today (also counted in bets); each one costs the house SOL
 *   houseLoss     tokens paid out minus stakes taken today (negative when the house is up)
 *   exposure      worst-case payouts of bets still in flight (not saved: in-flight bets die with the process)
 */
export class DailyLedger {
  constructor(file, limits) {
    this.file = file;
    this.limits = limits; // { faucetClaims, bets, houseLoss, flips }
    this.exposure = 0;
    this.state = { day: utcDay(), faucetClaims: 0, bets: 0, houseLoss: 0, flips: 0 };
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (s.day === utcDay()) this.state = { ...this.state, ...s };
    } catch { /* first run */ }
  }
  roll(now = Date.now()) {
    if (this.state.day !== utcDay(now)) this.state = { day: utcDay(now), faucetClaims: 0, bets: 0, houseLoss: 0, flips: 0 };
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.state));
      fs.renameSync(this.file + '.tmp', this.file); // atomic, so a crash can't leave half a file
    } catch (e) { console.error('Could not save daily ledger:', e.message); }
  }
  /** Reserves one faucet claim, or returns a reason it can't. */
  takeFaucet(now) {
    this.roll(now);
    if (this.state.faucetClaims >= this.limits.faucetClaims) return 'The faucet has given out all of today\'s tokens. Try again tomorrow (UTC).';
    this.state.faucetClaims++; this.save();
    return null;
  }
  /** Reserves one coin flip on top of its bet, or returns a reason it can't. */
  takeFlip(now) {
    this.roll(now);
    if (this.state.flips >= this.limits.flips) return 'Today\'s coin flips have all been used. Try again tomorrow (UTC).';
    this.state.flips++; this.save();
    return null;
  }
  refundFlip() { this.state.flips = Math.max(0, this.state.flips - 1); this.save(); }
  refundFaucet() { this.state.faucetClaims = Math.max(0, this.state.faucetClaims - 1); this.save(); }
  /**
   * Reserves room for a bet whose largest possible payout is `maxPayout` and whose stake
   * is `stake`. The bet is refused unless, even if every bet in flight wins its maximum,
   * today's house loss stays within the limit.
   */
  takeBet(stake, maxPayout, now) {
    this.roll(now);
    if (this.state.bets >= this.limits.bets) return 'The casino has reached today\'s bet limit. Try again tomorrow (UTC).';
    const worst = this.state.houseLoss + this.exposure + (maxPayout - stake);
    if (worst > this.limits.houseLoss) return 'The casino has reached today\'s payout limit. Try again tomorrow (UTC).';
    this.state.bets++; this.exposure += maxPayout - stake; this.save();
    return null;
  }
  /** Releases a reservation for a bet that never happened (expired or failed before the stake landed). */
  cancelBet(stake, maxPayout) { this.state.bets = Math.max(0, this.state.bets - 1); this.exposure -= maxPayout - stake; this.save(); }
  /** Settles a bet: frees its reservation and books the real result. */
  settleBet(stake, maxPayout, payout) {
    this.exposure -= maxPayout - stake;
    this.state.houseLoss += payout - stake;
    this.save();
  }
}

/**
 * Pauses everything that costs the house SOL once its balance falls to the floor, so the
 * wallet can never be run to zero. The balance is cached briefly so a flood of requests
 * doesn't become a flood of RPC calls.
 */
export class SolFloor {
  constructor(getLamports, floorLamports, cacheMs = 10_000) {
    this.getLamports = getLamports; this.floor = floorLamports; this.cacheMs = cacheMs;
    this.cached = null; this.at = 0;
  }
  async lamports(now = Date.now()) {
    if (this.cached === null || now - this.at > this.cacheMs) { this.cached = await this.getLamports(); this.at = now; }
    return this.cached;
  }
  /** Lowers the cached balance by what we're about to spend, so bursts can't overshoot the floor. */
  spend(lamports) { if (this.cached !== null) this.cached -= lamports; }
  async check(costLamports) {
    return (await this.lamports()) - costLamports < this.floor
      ? 'The casino is paused for maintenance. Please check back later.'
      : null;
  }
}
