// Tops the hot wallet back up from the cold wallet. Run on your own computer with the
// cold key in .keys/cold.json (or COLD_KEY_FILE); never on the server.
//
//   npm run refill-hot -- --tokens 500000 --sol 2     (targets, not amounts to add)
import path from 'node:path';
import { parseArgs } from 'node:util';
import { SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import { connect, loadHouse, loadToken, loadKeypair, ata, toUnits, tokenBalance, sendSigned, KEY_DIR, TOKEN_PROGRAM } from '../lib/solana.js';

const { values: o } = parseArgs({ options: { tokens: { type: 'string', default: '500000' }, sol: { type: 'string', default: '2' } } });
const c = await connect();
const hot = loadHouse();
const cold = loadKeypair(process.env.COLD_KEY_FILE || path.join(KEY_DIR, 'cold.json'));
const token = await loadToken();

const tx = new Transaction();
const needTokens = Number(o.tokens) - (await tokenBalance(hot.publicKey, token));
if (needTokens > 0) tx.add(createTransferCheckedInstruction(ata(cold.publicKey, token.mintKey), token.mintKey, ata(hot.publicKey, token.mintKey), cold.publicKey, toUnits(needTokens, token.decimals), token.decimals, [], TOKEN_PROGRAM));
const needLamports = Math.round(Number(o.sol) * LAMPORTS_PER_SOL) - (await c.getBalance(hot.publicKey, 'confirmed'));
if (needLamports > 0) tx.add(SystemProgram.transfer({ fromPubkey: cold.publicKey, toPubkey: hot.publicKey, lamports: needLamports }));
if (!tx.instructions.length) { console.log('Hot wallet is already at or above the targets.'); process.exit(0); }
console.log(`Sending ${Math.max(0, needTokens).toLocaleString()} ${token.symbol} and ${(Math.max(0, needLamports) / LAMPORTS_PER_SOL).toFixed(4)} SOL to the hot wallet`);
console.log(await sendSigned(c, tx, cold.publicKey, [cold]));
