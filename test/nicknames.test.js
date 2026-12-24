import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Nicknames, nameProblem, nicknameMessage, signedBy } from '../lib/nicknames.js';

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nick-')), 'nicknames.json');

test('ordinary names are fine', () => {
  for (const n of ['Matthew', 'lucky_7', 'Big-Win', 'Scunthorpe', 'Cassidy', 'abc', 'Modesty', 'Housecat', 'a234567890123456']) assert.equal(nameProblem(n), null, n);
});

test('names that are unsafe, abusive or sound like staff are refused', () => {
  const bad = ['ab', 'x'.repeat(17), '', null, '<b>hi</b>', 'a b c', 'Воb', 'bob\u202Ebob', '__bob', 'a--b', 'abcd…wxyz',
    'fuck', 'f_u_c_k', 'sh1t', 'H1tler',
    'admin', 'Adm1n', 'BitWager', 'b1t_wager', '0fficial', 'Support-Team', 'house', 'H0use', 'dealer', 'you'];
  for (const n of bad) assert.ok(nameProblem(n), String(n));
});

test('names are unique by how they look, and a rename frees the old one', () => {
  const n = new Nicknames(file());
  assert.equal(n.set('w1', 'Lucky_Bob'), null);
  for (const copy of ['Lucky_Bob', 'luckybob', 'Lucky-B0b', '1ucky_Bob']) assert.match(n.set('w2', copy), /taken/, copy);
  assert.equal(n.set('w1', 'LuckyBob'), null, 'the owner can restyle it');
  assert.equal(n.set('w1', 'Carol'), null);
  assert.equal(n.set('w2', 'Lucky_Bob'), null);
  assert.equal(n.get('w1'), 'Carol');
  assert.equal(n.get('w3'), null);
});

test('names survive a restart, and blocked ones are hidden and refused', () => {
  const f = file();
  new Nicknames(f).set('w1', 'Carol');
  assert.equal(new Nicknames(f).get('w1'), 'Carol');
  const blocked = new Nicknames(f, ['', ' carol ']);
  assert.equal(blocked.get('w1'), null);
  assert.ok(blocked.set('w2', 'Carol'));
});

test('an unreadable names file is set aside, not overwritten', () => {
  const f = file();
  fs.writeFileSync(f, '{oops');
  new Nicknames(f).set('w1', 'Carol');
  assert.equal(fs.readFileSync(f + '.bad', 'utf8'), '{oops');
  assert.equal(new Nicknames(f).get('w1'), 'Carol');
});

test('only the wallet itself can sign for its name', () => {
  const keys = () => { const k = generateKeyPairSync('ed25519'); return { ...k, raw: k.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32) }; };
  const a = keys(), b = keys(), msg = nicknameMessage('Carol', 'w1', 'id1');
  const sig = sign(null, Buffer.from(msg), a.privateKey).toString('base64');
  assert.equal(signedBy(a.raw, msg, sig), true);
  assert.equal(signedBy(b.raw, msg, sig), false);
  assert.equal(signedBy(a.raw, nicknameMessage('Mallory', 'w1', 'id1'), sig), false);
  assert.equal(signedBy(a.raw, nicknameMessage('Carol', 'w1', 'id2'), sig), false, 'an old signature is not reusable');
  for (const junk of [undefined, '', 'AAAA']) assert.equal(signedBy(a.raw, msg, junk), false);
});
