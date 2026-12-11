import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../lib/games.js';

test('slots return to player is just under 93%', () => {
  let staked = 0, paid = 0;
  for (let i = 0; i < 300000; i++) { staked += 1; paid += G.spinSlots(1).payout; }
  const rtp = paid / staked;
  assert.ok(rtp > 0.89 && rtp < 0.96, `rtp ${rtp}`);
});

test('roulette pays the right multiples', () => {
  for (let i = 0; i < 2000; i++) {
    const { number: n, payout } = G.spinRoulette({ n17: 10, red: 10, d1: 10 });
    let want = 0;
    if (n === 17) want += 360;
    if (n > 0 && G.REDS.includes(n)) want += 20;
    if (n >= 1 && n <= 12) want += 30;
    assert.equal(payout, want, `number ${n}`);
  }
  assert.equal(G.rouletteMaxPayout({ n1: 5, red: 5 }), 190);
  assert.ok(G.validRouletteKey('n36') && !G.validRouletteKey('n37') && !G.validRouletteKey('__proto__') && !G.validRouletteKey('toString'));
});

test('blackjack hand values count aces as 1 or 11', () => {
  const c = (...r) => r.map((x) => ({ r: x, s: '♠' }));
  assert.equal(G.handValue(c('A', 'K')), 21);
  assert.equal(G.handValue(c('A', 'A', '9')), 21);
  assert.equal(G.handValue(c('K', 'Q', '5')), 25);
});

test('blackjack hands always finish with a valid payout', () => {
  for (let i = 0; i < 5000; i++) {
    const h = G.startBlackjack(10);
    while (!h.done) (G.handValue(h.p) < 17 ? G.hit : G.stand)(h);
    assert.ok([0, 10, 20, 25].includes(h.payout), `payout ${h.payout}`);
    const pub = G.publicHand(h);
    assert.equal(pub.dealer.includes(null), false);
  }
  const live = G.startBlackjack(10);
  if (!live.done) assert.equal(G.publicHand(live).dealer[1], null, 'hole card hidden mid-hand');
});
