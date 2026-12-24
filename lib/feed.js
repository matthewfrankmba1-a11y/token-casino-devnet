// The public "Recent bets" list: every player's bets, live ones first.
//
// Casino bets are recorded here as they happen. Sports bets are read from the sportsbook,
// which already saves them, so the two can't disagree. Coin flips are read from their own saved list the same way: unlike
// a blackjack hand, a flip survives a restart.
import fs from 'node:fs';
import path from 'node:path';

const KEEP = 50;            // finished casino bets remembered
const SHOW_LIVE = 20, SHOW_DONE = 30;

export class Feed {
  constructor(file) {
    this.file = file;
    this.bets = []; // oldest first: { id, wallet, game, stake, at, payout } with payout null while live
    try { this.bets = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
    // A hand in progress lives in memory only, so a restart ends it and the stake is lost.
    for (const b of this.bets) if (b.payout === null) b.payout = 0;
  }
  // The list is only for show: failing to save it must never get in the way of a bet or payout.
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.bets));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { console.error('Could not save the bet feed:', e.message); }
  }
  /** Records a bet whose stake has landed. */
  start(id, wallet, game, stake, now = Date.now()) {
    this.bets.push({ id, wallet, game, stake, at: now, payout: null });
    this.save();
  }
  finish(id, payout, now = Date.now()) {
    const b = this.bets.find((x) => x.id === id);
    if (!b || b.payout !== null) return;
    b.payout = payout; b.at = now;
    let extra = this.bets.filter((x) => x.payout !== null).length - KEEP;
    if (extra > 0) {
      const oldest = this.bets.filter((x) => x.payout !== null).sort((x, y) => x.at - y.at).slice(0, extra);
      this.bets = this.bets.filter((x) => !oldest.includes(x));
    }
    this.save();
  }
  /** Everything to show, live bets first and newest first within each group. */
  list(sportsGames = [], flips = []) {
    const all = [...this.bets, ...sportsBets(sportsGames), ...flipBets(flips)].sort((a, b) => b.at - a.at);
    return [
      ...all.filter((b) => b.payout === null).slice(0, SHOW_LIVE),
      ...all.filter((b) => b.payout !== null).slice(0, SHOW_DONE),
    ];
  }
}

/** One entry per player per game: a player can add to a bet, and is paid once for all of it. */
export function sportsBets(games) {
  const out = [];
  for (const g of games) {
    const byWallet = new Map();
    for (const b of g.bets) {
      const e = byWallet.get(b.wallet);
      if (e) { e.stake += b.amount; e.at = Math.max(e.at, b.at); }
      else byWallet.set(b.wallet, {
        id: `${g.id}:${b.wallet}`, wallet: b.wallet, game: 'sports', stake: b.amount, at: b.at, payout: null,
        pick: b.side === 'draw' ? `Draw, ${g.away} at ${g.home}` : b.side === 'home' ? g.home : g.away,
      });
    }
    if (g.result) for (const e of byWallet.values()) {
      e.payout = g.payouts.find((p) => p.wallet === e.wallet)?.amount ?? 0;
      e.at = g.result.at;
      if (g.result.kind === 'refund') e.refunded = true;
    }
    out.push(...byWallet.values());
  }
  return out;
}

/** Coin flips whose stake has landed. Ones still being sent, or that never landed, are left out. */
export function flipBets(flips) {
  const out = [];
  for (const f of flips) {
    if (f.state === 'sending' || f.state === 'cancelled') continue;
    const live = f.state === 'waiting';
    out.push({
      id: f.id, wallet: f.player, game: 'coinflip', stake: f.stake, at: live ? f.at : f.settledAt, payout: live ? null : f.payout,
      pick: f.side === 'heads' ? 'Heads' : 'Tails', ...(f.refunded ? { refunded: true } : {}),
    });
  }
  return out;
}
