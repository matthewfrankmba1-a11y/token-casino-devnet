// Decides whether a transaction the player's wallet signed is one the house may co-sign.
//
// Wallets are allowed to add to a transaction before signing it. Phantom appends Lighthouse
// "guard" instructions, which make the transaction fail if it does something the player
// wasn't shown, and may set compute budget and priority fee instructions:
//   https://docs.phantom.com/developer-powertools/lighthouse
//   https://docs.phantom.com/developer-powertools/solana-priority-fees
// So the signed copy can't be required to match byte-for-byte. Instead, every instruction
// the server built must still be there, unchanged and in order, and the only additions
// accepted are ones that can't move tokens, SOL or authority. The one cost an addition can
// have is the priority fee, which the house pays as fee payer, so that is capped.
import { ComputeBudgetProgram, Message, PublicKey, Transaction } from '@solana/web3.js';

export const LIGHTHOUSE_PROGRAM = new PublicKey('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
export const MAX_PRIORITY_FEE = 50_000; // lamports
const MAX_COMPUTE_UNITS = 1_400_000;    // the network's own limit per transaction

// Lighthouse instructions 2 to 17 only read accounts and compare them. 0 and 1 (MemoryWrite
// and MemoryClose) create and close accounts, which could spend the fee payer's SOL.
const isGuard = (ix) => ix.programId.equals(LIGHTHOUSE_PROGRAM) && ix.data.length > 0 && ix.data[0] >= 2 && ix.data[0] <= 17;
const isBudget = (ix) => ix.programId.equals(ComputeBudgetProgram.programId);

const sameInstruction = (a, b) => a.programId.equals(b.programId) && a.data.equals(b.data)
  && a.keys.length === b.keys.length && a.keys.every((k, i) => k.pubkey.equals(b.keys[i].pubkey));

/** The priority fee, in lamports, that a list of compute budget instructions adds up to; null if any isn't recognised. */
function priorityFee(list) {
  let units = BigInt(MAX_COMPUTE_UNITS), price = 0n;
  const seen = new Set();
  for (const { data, keys } of list) {
    const kind = data[0];
    if (keys.length || seen.has(kind)) return null;
    seen.add(kind);
    if (kind === 2 && data.length === 5) units = BigInt(Math.min(data.readUInt32LE(1), MAX_COMPUTE_UNITS));
    else if (kind === 3 && data.length === 9) price = data.readBigUInt64LE(1);
    else if (kind !== 4 || data.length !== 5) return null; // 4 limits how much account data is loaded
  }
  return (units * price + 999_999n) / 1_000_000n;
}

/**
 * Compares the wallet's transaction with the message the server built.
 * Returns { ok: true, fee } with the priority fee in lamports, or { ok: false, why }.
 */
export function checkSigned(builtMessage, tx) {
  const message = Message.from(builtMessage), built = Transaction.populate(message);
  const no = (why) => ({ ok: false, why });
  if (!tx.feePayer?.equals(built.feePayer)) return no('fee payer changed');
  if (tx.recentBlockhash !== built.recentBlockhash) return no('blockhash changed');
  const list = (keys) => keys.map((k) => k.toBase58()).sort().join();
  const signers = message.accountKeys.slice(0, message.header.numRequiredSignatures);
  if (list(tx.signatures.map((s) => s.publicKey)) !== list(signers)) return no('signers changed');

  const ours = built.instructions.filter((ix) => !isBudget(ix));
  const theirs = tx.instructions.filter((ix) => !isBudget(ix) && !isGuard(ix));
  if (theirs.length > ours.length) return no(`instruction added for program ${theirs.find((ix) => !ours.some((o) => sameInstruction(o, ix)))?.programId.toBase58() ?? 'already in use'}`);
  if (theirs.length < ours.length || !ours.every((ix, i) => sameInstruction(ix, theirs[i]))) return no('instructions changed');

  const fee = priorityFee(tx.instructions.filter(isBudget));
  if (fee === null) return no('unrecognised compute budget instruction');
  if (fee > BigInt(MAX_PRIORITY_FEE)) return no(`priority fee of ${fee} lamports is over the limit`);
  return { ok: true, fee: Number(fee) };
}
