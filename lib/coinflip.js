// Coin flips decided by ORAO VRF (lib/vrf.js), not by this server.
//
// The player signs one transaction that does everything at once: it pays the stake, writes
// the chosen side on-chain, and requests the randomness. So the bet is locked in before the
// result exists, and the result can't be requested again. Solana runs a transaction in full
// or not at all, which gives this file its one source of truth: if the request account
// exists and the house paid for it, the stake landed too.
//
// Flips are saved to disk before they're sent, so a restart picks up where it left off.
// As in the sportsbook, a payout caught mid-send by a crash is logged, never resent blindly.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const SIDES = ['heads', 'tails'];
export const FLIP_MULTIPLIER = 2; // even money, no house edge
// Extra blocks to wait before calling a bet dead, in case the RPC node we ask is behind.
const LAG_BLOCKS = 150;
const KEEP_MS = 7 * 24 * 3600_000;

/** Randomness -> side: the lowest bit of the first byte of its SHA-256. */
export const sideOf = (randomness) => SIDES[createHash('sha256').update(randomness).digest()[0] & 1];
/** Written on-chain in the bet, so the side the player picked is public before the result is. */
export const betMemo = (side) => `BitWager coin flip v1: ${side}`;
export const sideFromMemo = (memo) => SIDES.find((s) => betMemo(s) === memo) ?? null;

export class CoinFlips {
  /**
   * @param o.file         where flips are saved
   * @param o.failedLog    file for payouts that need a human
   * @param o.house        house wallet address (base58)
   * @param o.read         async (seedHex[]) => [{ client, randomness } | null], one per seed
   * @param o.blockHeight  async () => latest finalized block height
   * @param o.pay          async (flip) => signature; sends flip.payout to flip.player
   * @param o.onSettle     (flip) => void, once, when the result is known (or refunded)
   * @param o.onCancel     (flip) => void, once, when the bet turns out never to have landed
   */
  constructor(o) {
    Object.assign(this, { refundAfterMs: 10 * 60_000, alert: () => {}, onSettle: () => {}, onCancel: () => {}, ...o });
    this.flips = new Map();
    this.busy = false;
    let saved = null;
    try { saved = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    // A damaged file must stop the server: starting empty would forget stakes players are owed on.
    if (saved !== null) for (const f of JSON.parse(saved)) this.flips.set(f.id, f);
    for (const f of this.flips.values()) if (f.state === 'paying') this.payFailed(f, 'server stopped while sending; check the chain before paying by hand');
    this.save();
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify([...this.flips.values()]));
    fs.renameSync(this.file + '.tmp', this.file);
  }
  payFailed(f, error) {
    Object.assign(f, { state: 'failed', error });
    fs.appendFileSync(this.failedLog, JSON.stringify({ at: new Date().toISOString(), kind: 'coinflip', id: f.id, player: f.player, payout: f.payout, bet: f.betSig, error }) + '\n');
    this.alert(`a coin flip payout of ${f.payout} to ${f.player} needs checking (see failed-payouts.jsonl)`);
  }

  /** Flips not finished yet. 'sending': the stake may or may not have landed. 'waiting': it has. */
  open() { return [...this.flips.values()].filter((f) => f.state === 'sending' || f.state === 'waiting'); }

  /** Records a flip just before its transaction is sent. */
  add({ id, player, side, stake, seed, betSig, lastValidBlockHeight }, now = Date.now()) {
    this.flips.set(id, { id, player, side, stake, seed, betSig, lastValidBlockHeight, state: 'sending', at: now });
    this.save();
  }

  /** Moves every open flip along. Safe to call often; overlapping calls are ignored. */
  async tick(now = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    try {
      const open = this.open();
      if (open.length) {
        // Height first: an account still missing after its transaction expired never will exist.
        const height = open.some((f) => f.state === 'sending') ? await this.blockHeight() : 0;
        const reqs = await this.read(open.map((f) => f.seed));
        for (const [i, f] of open.entries()) await this.advance(f, reqs[i], height, now);
      }
      let forgot = false;
      for (const [id, f] of this.flips) if (now - f.at > KEEP_MS && f.state !== 'sending' && f.state !== 'waiting') { this.flips.delete(id); forgot = true; }
      if (forgot) this.save();
    } finally { this.busy = false; }
  }

  async advance(f, req, height, now) {
    // Anyone can request randomness for a seed, but only the house can be the client of
    // its own requests. A stranger's request makes our transaction fail, so the bet never lands.
    const landed = !!req && req.client === this.house;
    if (!landed) {
      if (f.state === 'sending' && height > f.lastValidBlockHeight + LAG_BLOCKS) {
        f.state = 'cancelled'; this.save(); this.onCancel(f);
      }
      return;
    }
    if (f.state === 'sending') { f.state = 'waiting'; f.landedAt = now; this.save(); }
    if (req.randomness) {
      f.result = sideOf(req.randomness);
      f.payout = f.result === f.side ? f.stake * FLIP_MULTIPLIER : 0;
    } else if (now - f.landedAt > this.refundAfterMs) {
      // The account was read a moment ago and has no answer, so nobody here knows the result.
      f.refunded = true;
      f.payout = f.stake;
    } else return;
    f.settledAt = now;
    f.state = f.payout > 0 ? 'paying' : 'done';
    this.save();
    this.onSettle(f);
    if (f.state === 'done') return;
    try { f.payoutSig = await this.pay(f); f.state = 'done'; }
    catch (e) { this.payFailed(f, String(e.message).slice(0, 200)); }
    this.save();
  }

  view(f) {
    return {
      id: f.id, side: f.side, stake: f.stake, state: f.state, result: f.result ?? null, refunded: !!f.refunded,
      payout: f.payout ?? null, betSignature: f.betSig, payoutSignature: f.payoutSig ?? null,
    };
  }
}
