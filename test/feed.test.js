import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Feed, sportsBets, flipBets } from '../lib/feed.js';

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'feed-')), 'feed.json');

test('live bets come first, then finished ones, newest first', () => {
  const f = new Feed(file());
  f.start('a', 'w1', 'blackjack', 25, 1);
  f.start('b', 'w2', 'slots', 5, 2); f.finish('b', 0, 3);
  f.start('c', 'w3', 'roulette', 10, 4); f.finish('c', 20, 5);
  assert.deepEqual(f.list().map((b) => b.id), ['a', 'c', 'b']);
  f.finish('a', 50, 6);
  assert.deepEqual(f.list().map((b) => [b.id, b.payout]), [['a', 50], ['c', 20], ['b', 0]]);
  f.finish('a', 999, 7);
  assert.equal(f.list()[0].payout, 50, 'a bet finishes once');
});

test('old finished bets are dropped, live ones never are', () => {
  const f = new Feed(file());
  f.start('live', 'w', 'blackjack', 1, 0);
  for (let i = 1; i <= 200; i++) { f.start('b' + i, 'w', 'slots', 1, i); f.finish('b' + i, 0, i); }
  assert.equal(f.bets.length, 51);
  assert.equal(f.list()[0].id, 'live');
  assert.equal(f.list()[1].id, 'b200');
});

test('after a restart the list is kept and interrupted hands are over', () => {
  const p = file(), f = new Feed(p);
  f.start('a', 'w', 'blackjack', 25, 1);
  f.start('b', 'w', 'slots', 5, 2); f.finish('b', 10, 3);
  assert.deepEqual(new Feed(p).list().map((b) => [b.id, b.payout]), [['b', 10], ['a', 0]]);
});

test('sports bets are live until settled, one entry per player', () => {
  const g = {
    id: 'g', home: 'Lakers', away: 'Celtics', result: null,
    bets: [{ wallet: 'w1', side: 'home', amount: 10, at: 1 }, { wallet: 'w1', side: 'home', amount: 5, at: 3 }, { wallet: 'w2', side: 'away', amount: 20, at: 2 }],
  };
  assert.deepEqual(sportsBets([g]).map((b) => [b.wallet, b.pick, b.stake, b.at, b.payout]), [['w1', 'Lakers', 15, 3, null], ['w2', 'Celtics', 20, 2, null]]);
  g.result = { kind: 'win', at: 9 }; g.payouts = [{ wallet: 'w1', amount: 34 }];
  assert.deepEqual(sportsBets([g]).map((b) => [b.payout, b.at, b.refunded]), [[34, 9, undefined], [0, 9, undefined]]);
  g.result = { kind: 'refund', at: 9 }; g.payouts = [{ wallet: 'w1', amount: 15 }, { wallet: 'w2', amount: 20 }];
  assert.ok(sportsBets([g]).every((b) => b.refunded && b.payout === b.stake));
});

test('coin flips are listed once their stake has landed, and live until settled', () => {
  const flip = (id, state, more = {}) => ({ id, player: 'w', side: 'tails', stake: 10, at: 5, state, ...more });
  const flips = [
    flip('sent', 'sending'), flip('dead', 'cancelled'), flip('live', 'waiting'),
    flip('won', 'paying', { payout: 20, settledAt: 8 }), flip('lost', 'done', { payout: 0, settledAt: 9 }),
    flip('back', 'done', { payout: 10, settledAt: 7, refunded: true }), flip('late', 'failed', { payout: 20, settledAt: 6 }),
  ];
  const list = new Feed(file()).list([], new Map(flips.map((f) => [f.id, f])).values());
  assert.deepEqual(list.map((b) => [b.id, b.payout]), [['live', null], ['lost', 0], ['won', 20], ['back', 10], ['late', 20]]);
  assert.deepEqual(list.filter((b) => b.refunded).map((b) => b.id), ['back']);
  assert.deepEqual(flipBets([flip('live', 'waiting')])[0], { id: 'live', wallet: 'w', game: 'coinflip', stake: 10, at: 5, payout: null, pick: 'Tails' });
});
