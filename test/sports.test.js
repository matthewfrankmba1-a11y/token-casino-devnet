import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { settlePool, odds, sidesFor } from '../lib/pools.js';
import { normalizeSportsDb, winnerOf } from '../lib/sports.js';
import { Sportsbook } from '../lib/sportsbook.js';

const two = sidesFor('Basketball'), three = sidesFor('Soccer');
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

test('winners split the losing side pro rata, minus a 2% fee', () => {
  const bets = [
    { wallet: 'A', side: 'home', amount: 100 },
    { wallet: 'B', side: 'home', amount: 300 },
    { wallet: 'C', side: 'away', amount: 600 },
  ];
  const r = settlePool(bets, two, 'home', 200);
  assert.equal(r.kind, 'payout');
  // losing side 600, fee 12, 588 shared 1:3 -> A 147, B 441
  assert.deepEqual(r.payouts, { A: 247, B: 741 });
  assert.equal(r.fee, 12);
  assert.equal(sum(r.payouts) + r.fee, 1000);
});

test('payouts plus fee always equal the pool, and winners never get less than their stake', () => {
  for (let i = 0; i < 500; i++) {
    const bets = Array.from({ length: 1 + (i % 9) }, (_, k) => ({ wallet: `w${k % 5}`, side: three[(i * 7 + k) % 3], amount: 1 + ((i * 31 + k * 17) % 997) }));
    const winner = three[i % 3];
    const r = settlePool(bets, three, winner, 200);
    const pool = bets.reduce((a, b) => a + b.amount, 0);
    assert.equal(sum(r.payouts) + r.fee, pool);
    assert.ok(r.fee >= 0);
    if (r.kind === 'payout') for (const b of bets.filter((x) => x.side === winner)) assert.ok(r.payouts[b.wallet] >= b.amount);
  }
});

test('refunds in full, with no fee, for a void game or a one-sided pool', () => {
  const bets = [{ wallet: 'A', side: 'home', amount: 50 }, { wallet: 'A', side: 'home', amount: 25 }, { wallet: 'B', side: 'away', amount: 10 }];
  assert.deepEqual(settlePool(bets, two, null, 200), { kind: 'refund', payouts: { A: 75, B: 10 }, fee: 0 });
  const oneSided = bets.filter((b) => b.side === 'home');
  assert.equal(settlePool(oneSided, two, 'home', 200).kind, 'refund'); // everyone won: nothing to win
  assert.equal(settlePool(oneSided, two, 'away', 200).kind, 'refund'); // nobody won: nobody to pay
  assert.throws(() => settlePool(bets, two, 'draw', 200));
});

test('odds show what one token returns if that side wins', () => {
  const o = odds([{ wallet: 'A', side: 'home', amount: 100 }, { wallet: 'B', side: 'away', amount: 300 }], two, 200);
  assert.equal(o.home, 1 + 294 / 100);
  assert.equal(o.away, 1 + 98 / 300);
  assert.equal(odds([], two, 200).home, null);
});

test('reads TheSportsDB events, including status, UTC time and draws', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const ns = normalizeSportsDb({ idEvent: '1', idLeague: '4387', strHomeTeam: 'A', strAwayTeam: 'B', strTimestamp: '2026-12-18T01:00:00', strStatus: 'NS' }, now);
  assert.equal(ns.start, Date.parse('2026-12-18T01:00:00Z'));
  assert.equal(ns.status, 'scheduled');
  assert.equal(ns.league, 'NBA');
  const ft = normalizeSportsDb({ idEvent: '2', idLeague: '4328', strTimestamp: '2026-12-16T15:00:00', strStatus: 'Match Finished', intHomeScore: '1', intAwayScore: '1' }, now);
  assert.equal(ft.status, 'final');
  assert.equal(winnerOf(ft), 'draw');
  const nflTie = { ...ft, sport: 'American Football' };
  assert.equal(winnerOf(nflTie), null, 'a tie outside soccer is a refund');
  assert.equal(normalizeSportsDb({ idEvent: '3', strStatus: 'Postponed', strTimestamp: '2026-12-16T15:00:00' }, now).status, 'void');
  assert.equal(normalizeSportsDb({ idEvent: '4', strStatus: 'Match Finished', strTimestamp: '2026-12-16T15:00:00' }, now).status, 'live', 'final with no score waits');
});

function book(games, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'));
  const paid = [];
  const state = { games };
  const sb = new Sportsbook({
    file: path.join(dir, 'sports.json'), failedLog: path.join(dir, 'failed.jsonl'),
    provider: { schedule: async () => state.games, lookup: async (id) => state.games.find((g) => g.id === id) || null },
    pay: async (w, n) => { paid.push([w, n]); return `sig-${w}`; },
    ...extra,
  });
  return { sb, paid, state, dir };
}
const T0 = Date.parse('2026-12-17T12:00:00Z');
const game = (over = {}) => ({ id: 'g1', league: 'NBA', sport: 'Basketball', home: 'H', away: 'A', start: T0 + 3600_000, status: 'scheduled', homeScore: null, awayScore: null, ...over });

test('sportsbook: bets lock at kickoff and settle from the final score', async () => {
  const { sb, paid, state } = book([game()]);
  await sb.refresh(T0);
  assert.equal(sb.hold('h1', 'g1', 'A', 'home', 100, T0), null);
  sb.commit('h1', 's1', T0);
  assert.equal(sb.hold('h2', 'g1', 'B', 'away', 300, T0), null);
  sb.commit('h2', 's2', T0);
  assert.match(sb.hold('h3', 'g1', 'A', 'away', 5, T0), /other side/);
  assert.match(sb.hold('h4', 'g1', 'C', 'draw', 5, T0), /Pick a side/);
  assert.match(sb.hold('h5', 'g1', 'C', 'home', 5, T0 + 3600_000), /closed/);
  assert.equal(sb.escrow(), 400);

  state.games = [game({ status: 'final', homeScore: 101, awayScore: 99 })];
  await sb.refresh(T0 + 4 * 3600_000);
  await sb.queue;
  assert.deepEqual(paid, [['A', 100 + 294]]);
  assert.equal(sb.games.get('g1').state, 'done');
  assert.equal(sb.escrow(), 0);
});

test('sportsbook: waits for a bet still being signed, refunds a postponed game', async () => {
  const { sb, paid, state } = book([game()]);
  await sb.refresh(T0);
  sb.hold('a', 'g1', 'A', 'home', 10, T0); sb.commit('a', 's', T0);
  sb.hold('b', 'g1', 'B', 'away', 20, T0); sb.commit('b', 's', T0);
  sb.hold('c', 'g1', 'C', 'away', 5, T0); // still signing
  state.games = [game({ status: 'void' })];
  await sb.refresh(T0 + 7200_000);
  assert.equal(sb.games.get('g1').state, 'open', 'not settled while a bet is in flight');
  sb.release('c');
  await sb.refresh(T0 + 7300_000);
  await sb.queue;
  assert.deepEqual(paid.sort(), [['A', 10], ['B', 20]]);
});

test('sportsbook: a postponed game cannot reopen for bets after its first kickoff', async () => {
  const { sb, state } = book([game()]);
  await sb.refresh(T0);
  sb.hold('a', 'g1', 'A', 'home', 10, T0); sb.commit('a', 's', T0);
  state.games = [game({ start: T0 + 30 * 3600_000 })];
  await sb.refresh(T0 + 2 * 3600_000);
  assert.match(sb.hold('x', 'g1', 'B', 'away', 10, T0 + 2 * 3600_000), /closed/);
});

test('sportsbook: a payout cut off by a crash is logged, not sent twice', async () => {
  const { sb, dir } = book([game()]);
  await sb.refresh(T0);
  sb.hold('a', 'g1', 'A', 'home', 10, T0); sb.commit('a', 's', T0);
  const g = sb.games.get('g1');
  g.state = 'paying'; g.payouts = [{ wallet: 'A', amount: 10, status: 'sending' }];
  sb.save();
  const paid = [];
  const again = new Sportsbook({ file: path.join(dir, 'sports.json'), failedLog: path.join(dir, 'failed.jsonl'), provider: sb.provider, pay: async (w, n) => { paid.push([w, n]); } });
  await again.queue;
  assert.deepEqual(paid, []);
  assert.equal(again.games.get('g1').payouts[0].status, 'failed');
  assert.match(fs.readFileSync(path.join(dir, 'failed.jsonl'), 'utf8'), /"wallet":"A"/);
});

test('sportsbook: per-wallet cap per game counts bets still being signed', async () => {
  const { sb } = book([game()], { maxPerWallet: 100 });
  await sb.refresh(T0);
  assert.equal(sb.hold('a', 'g1', 'A', 'home', 60, T0), null);
  assert.match(sb.hold('b', 'g1', 'A', 'home', 60, T0), /at most 100/);
});
