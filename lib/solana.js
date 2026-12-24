// Shared Solana helpers. Everything here is locked to devnet on purpose:
// tokens on devnet have no market value, which keeps this a play-money casino.
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getMint,
  getTokenMetadata,
} from '@solana/spl-token';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const KEY_DIR = path.join(ROOT, '.keys');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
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

/** The house wallet: from the HOUSE_SECRET_KEY variable (hosting) or .keys/house.json (local). */
export function loadHouse() {
  if (process.env.HOUSE_SECRET_KEY) {
    try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.HOUSE_SECRET_KEY))); }
    catch { throw new Error('HOUSE_SECRET_KEY must be the contents of house.json (a JSON array of 64 numbers).'); }
  }
  if (!fs.existsSync(HOUSE_KEY)) throw new Error('No house wallet yet. Run: npm run setup');
  return loadKeypair(HOUSE_KEY);
}

/**
 * The casino token: from the TOKEN_MINT variable (name, ticker and decimals are read
 * from the chain) or from data/token.json written by create-token.
 */
export async function loadToken() {
  if (process.env.TOKEN_MINT) {
    const c = await connect();
    const mintKey = new PublicKey(process.env.TOKEN_MINT);
    const [mint, meta] = await Promise.all([
      getMint(c, mintKey, 'confirmed', TOKEN_PROGRAM),
      getTokenMetadata(c, mintKey, 'confirmed', TOKEN_PROGRAM),
    ]);
    if (!meta) throw new Error(`Token ${mintKey.toBase58()} has no on-chain metadata.`);
    return { name: meta.name, symbol: meta.symbol, mint: mintKey.toBase58(), decimals: mint.decimals, mintKey };
  }
  if (!fs.existsSync(TOKEN_FILE)) throw new Error('No token yet. Run: npm run create-token, or set TOKEN_MINT.');
  const t = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  return { ...t, mintKey: new PublicKey(t.mint) };
}

export const ata = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM);

export const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
/** Writes a short public note into a transaction. */
export const memoInstruction = (text) => new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, 'utf8') });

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

/**
 * Sends `amount` whole tokens from the house to `to`. Only creates the recipient's token
 * account when `createAccount` is true, as the faucet does; payouts pass false, because a bet proves the
 * account already exists and the house should never pay its rent a second time.
 */
export async function payFromHouse(to, amount, token, house, { createAccount = false, memo = null } = {}) {
  const c = await connect();
  const tx = new Transaction();
  if (createAccount) tx.add(createAssociatedTokenAccountIdempotentInstruction(house.publicKey, ata(to, token.mintKey), to, token.mintKey, TOKEN_PROGRAM));
  tx.add(createTransferCheckedInstruction(
    ata(house.publicKey, token.mintKey), token.mintKey, ata(to, token.mintKey),
    house.publicKey, toUnits(amount, token.decimals), token.decimals, [], TOKEN_PROGRAM,
  ));
  if (memo) tx.add(memoInstruction(memo));
  return sendSigned(c, tx, house.publicKey, [house]);
}

/** Signs with `signers`, sends, waits for confirmation and throws if the transaction failed. */
export async function sendSigned(c, tx, feePayer, signers) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = feePayer;
  tx.sign(...signers);
  const sig = await c.sendRawTransaction(tx.serialize());
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed')
    .catch((e) => { e.unconfirmed = true; throw e; }); // sent, so it may still land
  if (r.value.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(r.value.err)}`);
  return sig;
}
