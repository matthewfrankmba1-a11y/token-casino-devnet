import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RateLimiter, DailyLedger, SolFloor, utcDay } from '../lib/guard.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')), 'ledger.json');

test('rate limiter allows the limit, then refuses until the window passes', () => {
  const l = new RateLimiter(3, 1000);
  assert.deepEqual([1, 2, 3, 4].map(() => l.allow('a', 0)), [true, true, true, false]);
  assert.equal(l.allow('b', 0), true, 'keys are independent');
  assert.equal(l.allow('a', 1001), true, 'window slides');
});

test('a hit that is undone does not use up the limit', () => {
  const l = new RateLimiter(1, 1000);
  assert.equal(l.allow('a', 0), true);
  l.undo('a');
  assert.deepEqual([l.allow('a', 1), l.allow('a', 2)], [true, false]);
});

test('faucet cap holds and refunds give a slot back', () => {
  const d = new DailyLedger(tmp(), { faucetClaims: 2, bets: 10, houseLoss: 1000 });
  assert.equal(d.takeFaucet(), null);
  assert.equal(d.takeFaucet(), null);
  assert.match(d.takeFaucet(), /today/);
  d.refundFaucet();
  assert.equal(d.takeFaucet(), null);
});

test('bets are refused if every bet in flight winning its maximum would pass the loss limit', () => {
  const d = new DailyLedger(tmp(), { faucetClaims: 10, bets: 100, houseLoss: 1000 });
  // Each bet: stake 10, max payout 360 -> worst-case house loss 350.
  assert.equal(d.takeBet(10, 360), null); // 350 reserved
  assert.equal(d.takeBet(10, 360), null); // 700
  assert.match(d.takeBet(10, 360), /payout limit/, '1050 would pass 1000');
  d.settleBet(10, 360, 0);                // a loss for the player: house +10, reservation freed
  assert.equal(d.state.houseLoss, -10);
  assert.equal(d.takeBet(10, 360), null); // 350 + 350 - 10 = 690
  d.settleBet(10, 360, 360); d.settleBet(10, 360, 360);
  assert.equal(d.state.houseLoss, 690);
  assert.equal(d.exposure, 0);
  assert.match(d.takeBet(10, 360), /payout limit/, '690 + 350 > 1000');
  assert.equal(d.takeBet(10, 300), null, '690 + 290 fits');
});

test('daily totals survive a restart, and reset on a new UTC day', () => {
  const f = tmp();
  const a = new DailyLedger(f, { faucetClaims: 1, bets: 100, houseLoss: 1000 });
  a.takeFaucet(); a.takeBet(10, 20); a.settleBet(10, 20, 20);
  const b = new DailyLedger(f, { faucetClaims: 1, bets: 100, houseLoss: 1000 });
  assert.match(b.takeFaucet(), /today/, 'restart does not reset the cap');
  assert.equal(b.state.houseLoss, 10);
  const tomorrow = Date.now() + 24 * 3600 * 1000;
  assert.equal(b.takeFaucet(tomorrow), null);
  assert.equal(b.state.day, utcDay(tomorrow));
  assert.equal(b.state.houseLoss, 0);
});

test('SOL floor pauses before the balance would fall below it, and counts spending in bursts', async () => {
  let calls = 0;
  const f = new SolFloor(async () => { calls++; return 1_000_000; }, 900_000, 60_000);
  assert.equal(await f.check(50_000), null);
  f.spend(50_000);
  assert.equal(await f.check(50_000), null);  // 950k - 50k = 900k, exactly the floor
  f.spend(50_000);
  assert.match(await f.check(50_000), /paused/); // 900k - 50k < floor
  assert.equal(calls, 1, 'balance is cached between checks');
});
