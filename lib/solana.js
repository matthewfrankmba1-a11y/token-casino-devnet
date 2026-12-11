// Shared Solana helpers. Everything here is locked to devnet on purpose:
// tokens on devnet have no market value, which keeps this a play-money casino.
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
} from '@solana/spl-token';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const KEY_DIR = path.join(ROOT, '.keys');
export const DATA_DIR = path.join(ROOT, 'data');
export const HOUSE_KEY = path.join(KEY_DIR, 'house.json');
export const TOKEN_FILE = path.join(DATA_DIR, 'token.json');
export const TOKEN_PROGRAM = TOKEN_2022_PROGRAM_ID;

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const RPC_URL = process.env.RPC_URL || 'https://api.devnet.solana.com';

let conn;
/** Returns a devnet connection, refusing to run against any other cluster. */
export async function connect() {
  if (conn) return conn;
  const c = new Connection(RPC_URL, 'confirmed');
  const genesis = await c.getGenesisHash();
  if (genesis !== DEVNET_GENESIS) {
    throw new Error(`RPC_URL points at a cluster other than devnet (genesis ${genesis}). This project only runs on devnet.`);
  }
  conn = c;
  return c;
}

export function loadKeypair(file) {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

export function saveKeypair(file, kp) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
}

export function loadHouse() {
  if (!fs.existsSync(HOUSE_KEY)) throw new Error('No house wallet yet. Run: npm run setup');
  return loadKeypair(HOUSE_KEY);
}

export function loadToken() {
  if (!fs.existsSync(TOKEN_FILE)) throw new Error('No token yet. Run: npm run create-token');
  const t = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  return { ...t, mintKey: new PublicKey(t.mint) };
}

export const ata = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM);

/** Whole tokens -> base units, as BigInt. */
export const toUnits = (amount, decimals) => BigInt(amount) * 10n ** BigInt(decimals);

export async function tokenBalance(owner, token) {
  const c = await connect();
  try {
    const r = await c.getTokenAccountBalance(ata(owner, token.mintKey));
    return Number(r.value.uiAmountString);
  } catch {
    return 0; // account does not exist yet
  }
}

/** Sends `amount` whole tokens from the house to `to`, creating their token account if needed. */
export async function payFromHouse(to, amount, token, house) {
  const c = await connect();
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(house.publicKey, ata(to, token.mintKey), to, token.mintKey, TOKEN_PROGRAM),
    createTransferCheckedInstruction(
      ata(house.publicKey, token.mintKey), token.mintKey, ata(to, token.mintKey),
      house.publicKey, toUnits(amount, token.decimals), token.decimals, [], TOKEN_PROGRAM,
    ),
  );
  return sendSigned(c, tx, house.publicKey, [house]);
}

/** Signs with `signers`, sends, waits for confirmation and throws if the transaction failed. */
export async function sendSigned(c, tx, feePayer, signers) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = feePayer;
  tx.sign(...signers);
  const sig = await c.sendRawTransaction(tx.serialize());
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(r.value.err)}`);
  return sig;
}
