import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { CoinFlips, sideOf, betMemo, sideFromMemo } from '../lib/coinflip.js';
import { DailyLedger } from '../lib/guard.js';
import {
  VRF_PROGRAM, networkStateAddress, requestAddress, requestInstruction, seedOfRequest,
  decodeRequest, decodeNetworkState, responsesFromLogs, checkRandomness, quorum,
} from '../lib/vrf.js';

const HOUSE = Keypair.generate().publicKey.toBase58();
const find = (side) => { for (;;) { const r = randomBytes(64); if (sideOf(r) === side) return r; } };

/** A CoinFlips on a scratch folder, with a fake chain the test controls. */
function table(over = {}) {
  const dir = over.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flip-'));
  const t = { dir, chain: {}, height: 0, paid: [], settled: [], cancelled: [], alerts: [] };
  t.flips = new CoinFlips({
    file: path.join(dir, 'flips.json'), failedLog: path.join(dir, 'failed.jsonl'), house: HOUSE,
    read: async (seeds) => seeds.map((s) => t.chain[s] ?? null),
    blockHeight: async () => t.height,
    pay: async (f) => { t.paid.push([f.player, f.payout]); return 'paysig'; },
    onSettle: (f) => t.settled.push(f.id), onCancel: (f) => t.cancelled.push(f.id), alert: (m) => t.alerts.push(m),
    ...over,
  });
  t.bet = (id, side = 'heads', at = Date.now()) => t.flips.add({ id, player: 'P', side, stake: 25, seed: 's-' + id, betSig: 'b-' + id, lastValidBlockHeight: 100 }, at);
  t.state = (id) => t.flips.flips.get(id).state;
  return t;
}

test('the coin is fair and depends only on the randomness', () => {
  let heads = 0;
  for (let i = 0; i < 40000; i++) if (sideOf(randomBytes(64)) === 'heads') heads++;
  assert.ok(Math.abs(heads / 40000 - 0.5) < 0.015, `${heads} heads`); // 6 standard deviations
  // Fixed so the rule can't change quietly: players check old flips with it.
  assert.equal(sideOf(Buffer.alloc(64, 0)), 'tails');
  assert.equal(sideOf(Buffer.alloc(64, 1)), 'heads');
  assert.equal(sideFromMemo(betMemo('tails')), 'tails');
  assert.equal(sideFromMemo('BitWager coin flip v1: edge'), null);
});

test('a win pays twice the stake once, a loss pays nothing', async () => {
  const t = table();
  t.bet('w'); t.bet('l');
  t.chain['s-w'] = { client: HOUSE, randomness: find('heads') };
  t.chain['s-l'] = { client: HOUSE, randomness: find('tails') };
  await Promise.all([t.flips.tick(), t.flips.tick()]);
  await t.flips.tick();
  assert.deepEqual(t.paid, [['P', 50]]);
  assert.deepEqual(t.settled, ['w', 'l']);
  assert.equal(t.flips.view(t.flips.flips.get('w')).payoutSignature, 'paysig');
  assert.equal(t.flips.view(t.flips.flips.get('l')).payout, 0);
  assert.ok(t.flips.flips.get('l').settledAt > 0);
});

test('nothing is decided until the oracles answer', async () => {
  const t = table();
  t.bet('a');
  t.chain['s-a'] = { client: HOUSE, randomness: null };
  await t.flips.tick(1000);
  assert.equal(t.state('a'), 'waiting');
  assert.equal(t.flips.view(t.flips.flips.get('a')).result, null);
  assert.deepEqual([t.paid, t.settled], [[], []]);
});

test('requesting the seed yourself to peek at the result does not make a bet', async () => {
  const t = table();
  t.bet('a');
  t.chain['s-a'] = { client: 'attacker', randomness: find('heads') };
  t.height = 100_000;
  await t.flips.tick();
  assert.equal(t.state('a'), 'cancelled');
  assert.deepEqual([t.paid, t.cancelled], [[], ['a']]);
});

test('a bet that never landed is released only after its transaction has expired', async () => {
  const t = table();
  t.bet('a');
  t.height = 101;
  await t.flips.tick();
  assert.equal(t.state('a'), 'sending');
  t.height = 251;
  await t.flips.tick();
  assert.equal(t.state('a'), 'cancelled');
  await t.flips.tick();
  assert.deepEqual(t.cancelled, ['a']);
});

test('silent oracles mean one full refund, even if they answer later', async () => {
  const t = table();
  t.bet('a', 'heads', 0);
  t.chain['s-a'] = { client: HOUSE, randomness: null };
  await t.flips.tick(0);
  await t.flips.tick(9 * 60_000);
  assert.deepEqual(t.paid, []);
  await t.flips.tick(11 * 60_000);
  t.chain['s-a'].randomness = find('heads');
  await t.flips.tick(12 * 60_000);
  assert.deepEqual(t.paid, [['P', 25]]);
  assert.equal(t.flips.view(t.flips.flips.get('a')).refunded, true);
});

test('a failed chain read changes nothing', async () => {
  const t = table({ read: async () => { throw new Error('rpc down'); } });
  t.bet('a');
  t.height = 1e6;
  await assert.rejects(t.flips.tick(1e9));
  assert.equal(t.state('a'), 'sending');
});

test('a restart finishes open flips but never resends a payout cut off midway', async () => {
  const t = table({ pay: () => new Promise(() => {}) }); // the server dies while this is in flight
  t.bet('cut'); t.bet('open');
  t.chain['s-cut'] = { client: HOUSE, randomness: find('heads') };
  t.flips.tick();
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(t.state('cut'), 'paying');

  const again = table({ dir: t.dir });
  assert.equal(again.state('cut'), 'failed');
  assert.match(fs.readFileSync(path.join(t.dir, 'failed.jsonl'), 'utf8'), /"id":"cut"/);
  assert.equal(again.alerts.length, 1);
  again.chain['s-cut'] = t.chain['s-cut'];
  again.chain['s-open'] = { client: HOUSE, randomness: find('heads') };
  await again.flips.tick();
  assert.deepEqual(again.settled, ['open']);
  assert.equal(again.paid.length, 1);

  fs.writeFileSync(path.join(t.dir, 'flips.json'), '{broken');
  assert.throws(() => table({ dir: t.dir }), 'a damaged file must not be treated as empty');
});

test('the daily flip cap holds and refunds give a slot back', () => {
  const d = new DailyLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'flip-')), 'l.json'), { faucetClaims: 1, bets: 9, houseLoss: 99, flips: 1 });
  assert.equal(d.takeFlip(), null);
  assert.match(d.takeFlip(), /tomorrow/);
  d.refundFlip();
  assert.equal(d.takeFlip(), null);
});

test('ORAO requests match the bytes its own SDK produces', () => {
  const VECTOR = '2697d106c3661cd90707070707070707070707070707070707070707070707070707070707070707';
  const seed = Buffer.alloc(32, 7), payer = new PublicKey(Buffer.alloc(32, 1)), treasury = new PublicKey(Buffer.alloc(32, 2));
  const ix = requestInstruction(payer, treasury, seed);
  assert.equal(ix.data.toString('hex'), VECTOR);
  assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
    ['4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', true, true],
    ['5ER1oENnV4srxYdAynUfRzWeQCPQaqMiAp4VqyMbSqnK', false, true],
    ['8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR', false, true],
    ['AAUXyX6xQWshb944zu6oVm9vvwiz9oWdTZvZc5CFwzP8', false, true],
    ['11111111111111111111111111111111', false, false],
  ]);
  assert.deepEqual(seedOfRequest(VRF_PROGRAM, ix.data), seed);
  assert.equal(seedOfRequest(payer, ix.data), null);
});

test('reads ORAO accounts and refuses anything else', () => {
  const pending = Buffer.from('8befb8d7e356bfe2000101010101010101010101010101010101010101010101010101010101010101070707070707070707070707070707070707070707070707070707070707070700000000', 'hex'), fulfilled = Buffer.from('8befb8d7e356bfe2010101010101010101010101010101010101010101010101010101010101010101070707070707070707070707070707070707070707070707070707070707070709090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909090909', 'hex'), state = Buffer.from('d4ed943861f533a90505050505050505050505050505050505050505050505050505050505050505020202020202020202020202020202020202020202020202020202020202020287d61200000000000200000003030303030303030303030303030303030303030303030303030303030303030404040404040404040404040404040404040404040404040404040404040404000500000000000000', 'hex');
  const client = new PublicKey(Buffer.alloc(32, 1)).toBase58(), seed = Buffer.alloc(32, 7);
  const p = decodeRequest(pending), f = decodeRequest(fulfilled), n = decodeNetworkState(state);
  assert.deepEqual([p.client.toBase58(), p.seed, p.randomness], [client, seed, null]);
  assert.deepEqual([f.client.toBase58(), f.seed, f.randomness], [client, seed, Buffer.alloc(64, 9)]);
  assert.deepEqual([n.treasury.toBytes()[0], n.requestFee, n.authorities.map((a) => a.toBytes()[0])], [2, 1234567, [3, 4]]);
  assert.throws(() => decodeRequest(state));
  assert.throws(() => decodeRequest(fulfilled.subarray(0, 100)));
});

test('randomness is accepted only with enough genuine oracle signatures', () => {
  const seed = randomBytes(32);
  const oracles = Array.from({ length: 4 }, () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { oracle: new PublicKey(publicKey.export({ format: 'der', type: 'spki' }).subarray(12)).toBase58(), privateKey };
  });
  const names = oracles.map((o) => o.oracle);
  const answer = (list, s = seed) => list.map(({ oracle, privateKey }) => ({ oracle, signature: sign(null, s, privateKey) }));
  const mix = (rs) => rs.reduce((a, r) => a.map((b, i) => b ^ r.signature[i]), Buffer.alloc(64));
  const good = answer(oracles.slice(0, 3));
  assert.equal(quorum(3, 4) && !quorum(2, 4), true);
  assert.equal(checkRandomness(seed, mix(good), good, names), null);
  assert.match(checkRandomness(seed, randomBytes(64), good, names), /add up/);
  assert.match(checkRandomness(seed, mix(good.slice(1)), good.slice(1), names), /only 2 of 4/);
  assert.match(checkRandomness(seed, mix(good), good, names.slice(1)), /not an ORAO oracle/);
  const other = answer(oracles.slice(0, 3), randomBytes(32));
  assert.match(checkRandomness(seed, mix(other), other, names), /not valid/);
  const twice = [good[0], good[0], good[1]];
  assert.match(checkRandomness(seed, mix(twice), twice, names), /twice/);

  const event = Buffer.concat([Buffer.from([44, 10, 78, 252, 168, 82, 206, 223]), seed, new PublicKey(names[0]).toBuffer(), good[0].signature]);
  assert.deepEqual(responsesFromLogs(['Program log: hi', 'Program data: ' + event.toString('base64')], seed), [good[0]]);
  assert.deepEqual(responsesFromLogs(['Program data: ' + event.toString('base64')], randomBytes(32)), []);
});
