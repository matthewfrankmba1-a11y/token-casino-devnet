import test from 'node:test';
import assert from 'node:assert/strict';
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { createTransferCheckedInstruction, createSetAuthorityInstruction, AuthorityType, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { betMemo } from '../lib/coinflip.js';
import { memoInstruction } from '../lib/solana.js';
import { requestInstruction } from '../lib/vrf.js';
import { checkSigned, LIGHTHOUSE_PROGRAM, MAX_PRIORITY_FEE } from '../lib/txcheck.js';

const house = Keypair.generate(), player = Keypair.generate(), stranger = Keypair.generate();
const [mint, from, to] = [0, 0, 0].map(() => Keypair.generate().publicKey);
const blockhash = Keypair.generate().publicKey.toBase58();
const bet = (amount = 25) => createTransferCheckedInstruction(from, mint, to, player.publicKey, amount, 0, [], TOKEN_2022_PROGRAM_ID);
const limit = (units) => ComputeBudgetProgram.setComputeUnitLimit({ units });
const price = (microLamports) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
const lighthouse = (kind) => new TransactionInstruction({ programId: LIGHTHOUSE_PROGRAM, keys: [{ pubkey: from, isSigner: false, isWritable: false }], data: Buffer.from([kind, 0, 1]) });
// A guard that keeps the player on as a signer when their bet is taken out.
const playerGuard = lighthouse(5);
playerGuard.keys.push({ pubkey: player.publicKey, isSigner: true, isWritable: false });
const build = (ixs, feePayer = house.publicKey, hash = blockhash) => new Transaction({ feePayer, blockhash: hash, lastValidBlockHeight: 1 }).add(...ixs);

const ours = [limit(400_000), price(0), bet()];
const message = build(ours).serializeMessage();
/** Signs as a wallet would, then reads it back from the wire as the server does. */
function signed(ixs, { feePayer, hash, signers = [player] } = {}) {
  const tx = build(ixs, feePayer, hash);
  tx.partialSign(...signers);
  return Transaction.from(tx.serialize({ requireAllSignatures: false }));
}
const check = (ixs, o) => checkSigned(message, signed(ixs, o));

const refused = (ixs, why, o) => { const r = check(ixs, o); assert.equal(r.ok, false); assert.match(r.why, why); };

test('an unchanged transaction passes', () => assert.deepEqual(check(ours), { ok: true, fee: 0 }));

test("Phantom's guards and a small priority fee pass, and both signatures stay valid", () => {
  const tx = signed([limit(200_000), price(100_000), lighthouse(5), bet(), lighthouse(9), lighthouse(10)]);
  assert.deepEqual(checkSigned(message, tx), { ok: true, fee: 20_000 });
  tx.partialSign(house);
  assert.equal(tx.verifySignatures(), true);
});

test('Lighthouse instructions that write accounts are refused', () => {
  for (const kind of [0, 1, 18, 255]) refused([...ours, lighthouse(kind)], /instruction added/);
});

test('priority fees are capped, including with no unit limit or a repeated instruction', () => {
  assert.equal(check([limit(1_000_000), price(MAX_PRIORITY_FEE), bet()]).ok, true);
  refused([limit(1_000_000), price(MAX_PRIORITY_FEE + 1), bet()], /over the limit/);
  refused([price(MAX_PRIORITY_FEE), bet()], /over the limit/) ; // no limit counts as the maximum
  refused([limit(1), limit(1_000_000), price(1_000_000), bet()], /compute budget/);
});

test('anything that could spend from the house is refused', () => {
  const steal = SystemProgram.transfer({ fromPubkey: house.publicKey, toPubkey: player.publicKey, lamports: 1 });
  const stealTokens = createTransferCheckedInstruction(to, mint, from, house.publicKey, 1, 0, [], TOKEN_2022_PROGRAM_ID);
  const takeOver = createSetAuthorityInstruction(to, house.publicKey, AuthorityType.AccountOwner, player.publicKey, [], TOKEN_2022_PROGRAM_ID);
  for (const ix of [steal, stealTokens, takeOver]) {
    refused([...ours, ix], /instruction added/);
    refused([ix, ...ours], /instruction added/);
    refused([limit(400_000), price(0), playerGuard, ix], /instructions changed/);
  }
});

test('a changed, missing or repeated bet is refused', () => {
  refused([bet(1)], /instructions changed/);
  refused([limit(1), playerGuard], /instructions changed/);
  refused([...ours, bet()], /instruction added/);
});

test('a changed fee payer, blockhash or set of signers is refused', () => {
  refused(ours, /fee payer/, { feePayer: player.publicKey });
  refused(ours, /blockhash/, { hash: Keypair.generate().publicKey.toBase58() });
  const guardSignedByStranger = lighthouse(5);
  guardSignedByStranger.keys.push({ pubkey: stranger.publicKey, isSigner: true, isWritable: false });
  refused([...ours, guardSignedByStranger], /signers/, { signers: [player, stranger] });
});

test("a coin flip takes Phantom's guards, but its side and randomness request can't change", () => {
  const treasury = Keypair.generate().publicKey, seed = Buffer.alloc(32, 7);
  const ask = (s = seed, t = treasury) => requestInstruction(house.publicKey, t, s);
  const flip = [limit(400_000), price(0), bet(), memoInstruction(betMemo('heads')), ask()];
  const flipMessage = build(flip).serializeMessage();
  const result = (ixs) => checkSigned(flipMessage, signed(ixs));
  const withGuards = [lighthouse(9), ...flip, lighthouse(5), lighthouse(10)];
  assert.deepEqual(result(withGuards), { ok: true, fee: 0 });
  // Room for the guards: a transaction can't be larger than 1,232 bytes.
  assert.ok(signed(flip).serialize({ requireAllSignatures: false }).length < 900);

  const swap = (i, ix) => flip.map((x, k) => (k === i ? ix : x));
  const bad = {
    'other side': swap(3, memoInstruction(betMemo('tails'))),
    'smaller stake': swap(2, bet(1)),
    'a seed whose result is already known': swap(4, ask(Buffer.alloc(32, 8))),
    'fee sent elsewhere': swap(4, ask(seed, player.publicKey)),
    'no side': flip.filter((_, i) => i !== 3),
    'no request': [...flip.slice(0, 4), lighthouse(5)],
    'a second side': [...flip, memoInstruction(betMemo('tails'))],
    'a second request the house pays for': [...flip, ask(Buffer.alloc(32, 8))],
    'steps reordered': [flip[0], flip[1], flip[4], flip[2], flip[3]],
  };
  for (const [what, ixs] of Object.entries(bad)) assert.equal(result(ixs).ok, false, what);
});
