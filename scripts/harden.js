// Splits the house into a hot wallet (on the server) and a cold wallet (kept offline).
//
// After this runs, the hot wallet can only spend its float. The cold wallet holds:
//   - the mint authority (so a stolen hot key can't print tokens)
//   - the token-metadata and metadata-pointer authorities (so it can't rename the token)
//   - every token and every SOL above the float
// Safe to run again: it only changes what is still held by the hot wallet.
//
//   npm run harden -- --token-float 500000 --sol-float 2
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Keypair, SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  getMint, getTokenMetadata, getMetadataPointerState, AuthorityType,
  createSetAuthorityInstruction, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
} from '@solana/spl-token';
import { createUpdateAuthorityInstruction } from '@solana/spl-token-metadata';
import path from 'node:path';
import { connect, loadHouse, loadToken, loadKeypair, saveKeypair, ata, toUnits, tokenBalance, sendSigned, KEY_DIR, TOKEN_PROGRAM } from '../lib/solana.js';

const { values: o } = parseArgs({ options: { 'token-float': { type: 'string', default: '500000' }, 'sol-float': { type: 'string', default: '2' } } });
const tokenFloat = Number(o['token-float']), solFloat = Number(o['sol-float']);
const COLD_KEY = path.join(KEY_DIR, 'cold.json');

const c = await connect();
const hot = loadHouse();
const token = await loadToken();
let cold;
if (fs.existsSync(COLD_KEY)) cold = loadKeypair(COLD_KEY);
else { cold = Keypair.generate(); saveKeypair(COLD_KEY, cold); console.log(`Created cold wallet ${cold.publicKey.toBase58()} in ${COLD_KEY}`); }
console.log(`Hot  ${hot.publicKey.toBase58()}\nCold ${cold.publicKey.toBase58()}\n`);

const mint = await getMint(c, token.mintKey, 'confirmed', TOKEN_PROGRAM);
const meta = await getTokenMetadata(c, token.mintKey, 'confirmed', TOKEN_PROGRAM);
const pointer = getMetadataPointerState(mint);
const tx = new Transaction();
const isHot = (k) => k && k.equals(hot.publicKey);

if (isHot(mint.mintAuthority)) { tx.add(createSetAuthorityInstruction(token.mintKey, hot.publicKey, AuthorityType.MintTokens, cold.publicKey, [], TOKEN_PROGRAM)); console.log('- mint authority -> cold'); }
if (isHot(pointer?.authority)) { tx.add(createSetAuthorityInstruction(token.mintKey, hot.publicKey, AuthorityType.MetadataPointer, cold.publicKey, [], TOKEN_PROGRAM)); console.log('- metadata pointer authority -> cold'); }
if (isHot(meta?.updateAuthority)) { tx.add(createUpdateAuthorityInstruction({ programId: TOKEN_PROGRAM, metadata: token.mintKey, oldAuthority: hot.publicKey, newAuthority: cold.publicKey })); console.log('- metadata update authority -> cold'); }

const hotTokens = await tokenBalance(hot.publicKey, token);
if (hotTokens > tokenFloat) {
  const move = hotTokens - tokenFloat;
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(hot.publicKey, ata(cold.publicKey, token.mintKey), cold.publicKey, token.mintKey, TOKEN_PROGRAM),
    createTransferCheckedInstruction(ata(hot.publicKey, token.mintKey), token.mintKey, ata(cold.publicKey, token.mintKey), hot.publicKey, toUnits(move, token.decimals), token.decimals, [], TOKEN_PROGRAM),
  );
  console.log(`- ${move.toLocaleString()} ${token.symbol} -> cold (hot keeps ${tokenFloat.toLocaleString()})`);
}
if (tx.instructions.length) console.log(`  ${await sendSigned(c, tx, hot.publicKey, [hot])}`);

// SOL last, after the fees above are paid.
const lamports = await c.getBalance(hot.publicKey, 'confirmed');
const keep = Math.round(solFloat * LAMPORTS_PER_SOL);
if (lamports - keep > 10_000) {
  const t2 = new Transaction().add(SystemProgram.transfer({ fromPubkey: hot.publicKey, toPubkey: cold.publicKey, lamports: lamports - keep - 5_000 }));
  console.log(`- ${((lamports - keep - 5_000) / LAMPORTS_PER_SOL).toFixed(4)} SOL -> cold (hot keeps ${solFloat})\n  ${await sendSigned(c, t2, hot.publicKey, [hot])}`);
}
if (!tx.instructions.length && lamports - keep <= 10_000) console.log('Already hardened: nothing to move.');

console.log(`\nHot wallet now: ${(await tokenBalance(hot.publicKey, token)).toLocaleString()} ${token.symbol}, ${((await c.getBalance(hot.publicKey, 'confirmed')) / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
console.log(`Cold wallet now: ${(await tokenBalance(cold.publicKey, token)).toLocaleString()} ${token.symbol}, ${((await c.getBalance(cold.publicKey, 'confirmed')) / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
console.log(`\nMove ${COLD_KEY} somewhere offline and keep it off the server. Only the hot key goes to Render.`);
