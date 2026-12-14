// Creates the casino token on devnet as a Token-2022 mint with on-chain name and
// ticker, then mints the house bankroll.
//   npm run create-token -- --name "Bitties" --symbol BITTIES --supply 10000000
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import {
  ExtensionType, getMintLen, LENGTH_SIZE, TYPE_SIZE,
  createInitializeMetadataPointerInstruction, createInitializeMintInstruction,
  createAssociatedTokenAccountIdempotentInstruction, createMintToCheckedInstruction,
} from '@solana/spl-token';
import { createInitializeInstruction, pack } from '@solana/spl-token-metadata';
import { connect, loadHouse, ata, toUnits, sendSigned, TOKEN_PROGRAM, TOKEN_FILE, DATA_DIR } from '../lib/solana.js';

const { values: o } = parseArgs({
  options: {
    name: { type: 'string', default: 'Bitties' },
    symbol: { type: 'string', default: 'BITTIES' },
    uri: { type: 'string', default: '' },
    decimals: { type: 'string', default: '0' },
    supply: { type: 'string', default: '10000000' },
    force: { type: 'boolean', default: false },
  },
});
if (fs.existsSync(TOKEN_FILE) && !o.force) {
  console.log(`A token already exists (${TOKEN_FILE}). Pass --force to create a new one.`);
  process.exit(1);
}
const decimals = Number(o.decimals);
if (!/^[A-Za-z0-9]{2,10}$/.test(o.symbol)) throw new Error('Symbol must be 2-10 letters or digits');
if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) throw new Error('Decimals must be 0-9');

const c = await connect();
const house = loadHouse();
const mint = Keypair.generate();
const meta = { mint: mint.publicKey, name: o.name, symbol: o.symbol.toUpperCase(), uri: o.uri, additionalMetadata: [] };

// The mint account is created at the size of the mint plus the metadata-pointer
// extension; it must hold enough rent for the metadata the initialize call appends.
const mintLen = getMintLen([ExtensionType.MetadataPointer]);
const metaLen = TYPE_SIZE + LENGTH_SIZE + pack(meta).length;
const lamports = await c.getMinimumBalanceForRentExemption(mintLen + metaLen);

const createTx = new Transaction().add(
  SystemProgram.createAccount({ fromPubkey: house.publicKey, newAccountPubkey: mint.publicKey, space: mintLen, lamports, programId: TOKEN_PROGRAM }),
  createInitializeMetadataPointerInstruction(mint.publicKey, house.publicKey, mint.publicKey, TOKEN_PROGRAM),
  createInitializeMintInstruction(mint.publicKey, decimals, house.publicKey, null, TOKEN_PROGRAM),
  createInitializeInstruction({
    programId: TOKEN_PROGRAM, metadata: mint.publicKey, updateAuthority: house.publicKey,
    mint: mint.publicKey, mintAuthority: house.publicKey, name: meta.name, symbol: meta.symbol, uri: meta.uri,
  }),
);
const sig1 = await sendSigned(c, createTx, house.publicKey, [house, mint]);
console.log(`Created mint ${mint.publicKey.toBase58()} (${sig1})`);

const houseAta = ata(house.publicKey, mint.publicKey);
const mintTx = new Transaction().add(
  createAssociatedTokenAccountIdempotentInstruction(house.publicKey, houseAta, house.publicKey, mint.publicKey, TOKEN_PROGRAM),
  createMintToCheckedInstruction(mint.publicKey, houseAta, house.publicKey, toUnits(o.supply, decimals), decimals, [], TOKEN_PROGRAM),
);
const sig2 = await sendSigned(c, mintTx, house.publicKey, [house]);
console.log(`Minted ${Number(o.supply).toLocaleString()} ${meta.symbol} to the house (${sig2})`);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(TOKEN_FILE, JSON.stringify({ name: meta.name, symbol: meta.symbol, mint: mint.publicKey.toBase58(), decimals, createdAt: new Date().toISOString() }, null, 2));
console.log(`\nSaved to ${TOKEN_FILE}`);
console.log(`Explorer: https://explorer.solana.com/address/${mint.publicKey.toBase58()}?cluster=devnet`);
console.log('Next: npm start');
