// Changes the token's on-chain name, ticker or metadata link. Signed by the cold wallet,
// which holds the update authority after `npm run harden`. Run on your own computer.
//
//   npm run update-metadata -- --name "Bitties" --symbol BITTIES --uri https://bitwager.fun/token-metadata.json
import path from 'node:path';
import { parseArgs } from 'node:util';
import { SystemProgram, Transaction } from '@solana/web3.js';
import { getTokenMetadata } from '@solana/spl-token';
import { createUpdateFieldInstruction, pack } from '@solana/spl-token-metadata';
import { connect, loadToken, loadKeypair, sendSigned, KEY_DIR, TOKEN_PROGRAM } from '../lib/solana.js';

const { values: o } = parseArgs({ options: { name: { type: 'string' }, symbol: { type: 'string' }, uri: { type: 'string' } } });
if (o.symbol && !/^[A-Za-z0-9]{2,10}$/.test(o.symbol)) throw new Error('Symbol must be 2-10 letters or digits');
if (o.uri && !/^https:\/\//.test(o.uri)) throw new Error('The metadata link must start with https://');

const c = await connect();
const cold = loadKeypair(process.env.COLD_KEY_FILE || path.join(KEY_DIR, 'cold.json'));
const token = await loadToken();
const meta = await getTokenMetadata(c, token.mintKey, 'confirmed', TOKEN_PROGRAM);
if (!meta.updateAuthority?.equals(cold.publicKey)) throw new Error(`The update authority is ${meta.updateAuthority?.toBase58()}, not this cold wallet.`);

const next = { ...meta, name: o.name ?? meta.name, symbol: (o.symbol ?? meta.symbol).toUpperCase(), uri: o.uri ?? meta.uri };
const tx = new Transaction();
// A longer record needs more rent in the mint account; pay the difference first.
const info = await c.getAccountInfo(token.mintKey, 'confirmed');
const newSize = info.data.length + (pack(next).length - pack(meta).length);
const need = (await c.getMinimumBalanceForRentExemption(newSize)) - info.lamports;
if (need > 0) tx.add(SystemProgram.transfer({ fromPubkey: cold.publicKey, toPubkey: token.mintKey, lamports: need }));
for (const field of ['name', 'symbol', 'uri']) {
  if (next[field] !== meta[field]) {
    tx.add(createUpdateFieldInstruction({ programId: TOKEN_PROGRAM, metadata: token.mintKey, updateAuthority: cold.publicKey, field, value: next[field] }));
    console.log(`${field}: "${meta[field]}" -> "${next[field]}"`);
  }
}
if (tx.instructions.length === (need > 0 ? 1 : 0)) { console.log('Nothing to change.'); process.exit(0); }
console.log(await sendSigned(c, tx, cold.publicKey, [cold]));
