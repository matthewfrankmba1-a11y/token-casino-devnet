// Parimutuel pool math for the peer-to-peer sportsbook. Pure functions, no I/O.
//
// Players bet against each other, not against the house. Each game has one pool per
// side. When the game ends, the winning side gets its stakes back plus the losing side's
// stakes, shared in proportion to what each winner put in. The house keeps a small fee
// taken only from the losing side, so a winner never gets back less than they staked.
//
// The pool is refunded in full, with no fee, when:
//   - the game is cancelled, postponed or has no result (winner is null)
//   - nobody backed the winning side (nobody to pay)
//   - everybody backed the winning side (nothing to win)

/** Sides a game can be bet on. Soccer can end in a draw; the other sports can't. */
export const sidesFor = (sport) => (sport === 'Soccer' ? ['home', 'draw', 'away'] : ['home', 'away']);

export function totals(bets, sides) {
  const t = Object.fromEntries(sides.map((s) => [s, 0]));
  for (const b of bets) t[b.side] += b.amount;
  return t;
}

/**
 * What one token on each side would return if that side won, at the pool's current size.
 * Returns null for a side with nothing on it yet. Only an estimate: pools move until kickoff.
 */
export function odds(bets, sides, feeBps) {
  const t = totals(bets, sides);
  const all = Object.values(t).reduce((a, b) => a + b, 0);
  const out = {};
  for (const s of sides) {
    const lose = all - t[s];
    out[s] = t[s] > 0 ? 1 + (lose * (10000 - feeBps)) / 10000 / t[s] : null;
  }
  return out;
}

/**
 * Settles a pool.
 * @param bets    [{ wallet, side, amount }] amounts are whole tokens
 * @param winner  winning side, or null for a void game
 * @returns { kind: 'refund' | 'payout', payouts: { wallet: amount }, fee }
 *          sum(payouts) + fee always equals the pool
 */
export function settlePool(bets, sides, winner, feeBps) {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) throw new Error('bad fee');
  const t = totals(bets, sides);
  const pool = Object.values(t).reduce((a, b) => a + b, 0);
  const add = (m, w, n) => { if (n > 0) m[w] = (m[w] || 0) + n; };

  const win = winner === null ? 0 : t[winner];
  if (winner !== null && !sides.includes(winner)) throw new Error(`unknown side ${winner}`);
  if (winner === null || win === 0 || win === pool) {
    const payouts = {};
    for (const b of bets) add(payouts, b.wallet, b.amount);
    return { kind: 'refund', payouts, fee: 0 };
  }

  const lose = pool - win;
  let fee = Math.floor((lose * feeBps) / 10000);
  const share = BigInt(lose - fee);
  const payouts = {};
  let paid = 0;
  for (const b of bets) {
    if (b.side !== winner) continue;
    // BigInt so large pools can't lose precision; rounding down, the dust goes to the fee.
    const n = b.amount + Number((BigInt(b.amount) * share) / BigInt(win));
    add(payouts, b.wallet, n);
    paid += n;
  }
  fee = pool - paid;
  return { kind: 'payout', payouts, fee };
}
