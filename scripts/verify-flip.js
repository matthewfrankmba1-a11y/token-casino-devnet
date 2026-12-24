// Checks a coin flip from scratch, using only the blockchain: not this casino's server or keys.
//   npm run verify-flip -- <bet transaction signature>
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { connect, MEMO_PROGRAM, TOKEN_PROGRAM } from '../lib/solana.js';
import { sideFromMemo, sideOf, FLIP_MULTIPLIER } from '../lib/coinflip.js';
import { networkStateAddress, decodeNetworkState, requestAddress, decodeRequest, seedOfRequest, responsesFromLogs, checkRandomness } from '../lib/vrf.js';

const stop = (why) => { console.error('NOT VERIFIED: ' + why); process.exit(1); };
const betSig = process.argv[2];
if (!betSig) stop('give the bet transaction signature, e.g. npm run verify-flip -- 5xY…');

const c = await connect();
const opts = { commitment: 'confirmed', maxSupportedTransactionVersion: 0 };
const bet = await c.getTransaction(betSig, opts);
if (!bet) stop('that transaction was not found on devnet');
if (bet.meta.err) stop('that transaction failed, so no bet was made');

// 1. The bet: stake, side and randomness request, all in one transaction the player signed.
const { accountKeys, instructions, header } = bet.transaction.message;
const ixs = instructions.map((ix) => ({ program: accountKeys[ix.programIdIndex], accounts: ix.accounts, data: Buffer.from(bs58.decode(ix.data)) }));
const only = (found, what) => (found.length === 1 ? found[0] : stop(`expected one ${what} in the bet, found ${found.length}`));
const side = sideFromMemo(only(ixs.filter((ix) => ix.program.equals(MEMO_PROGRAM)), 'note').data.toString('utf8')) ?? stop('the note does not name a side');
const seed = only(ixs.map((ix) => seedOfRequest(ix.program, ix.data)).filter(Boolean), 'randomness request');
const transfer = only(ixs.filter((ix) => ix.program.equals(TOKEN_PROGRAM) && ix.data[0] === 12), 'stake transfer');
const [playerAta, mint, houseAta, player] = transfer.accounts.map((i) => accountKeys[i].toBase58());
if (transfer.accounts[3] >= header.numRequiredSignatures) stop('the player did not sign the bet');
const stake = transfer.data.readBigUInt64LE(1), unit = 10n ** BigInt(transfer.data[9]);

// 2. The randomness: signed by ORAO's oracles, for exactly this bet's seed.
const address = requestAddress(seed);
const account = await c.getAccountInfo(address, 'confirmed') ?? stop('the randomness request was not found');
const { randomness } = decodeRequest(account.data);
if (!randomness) stop('the oracles have not answered yet; try again in a minute');
const { authorities } = decodeNetworkState((await c.getAccountInfo(networkStateAddress, 'confirmed')).data);
const history = await c.getSignaturesForAddress(address, {}, 'confirmed');
const logs = [];
for (const h of history) if (!h.err) logs.push(...((await c.getTransaction(h.signature, opts))?.meta?.logMessages ?? []));
const responses = responsesFromLogs(logs, seed);
const wrong = checkRandomness(seed, randomness, responses, authorities);
if (wrong) stop(wrong);

// 3. The payout: a win must have moved exactly twice the stake from the house to the player.
const result = sideOf(randomness), won = result === side;
const owed = won ? stake * BigInt(FLIP_MULTIPLIER) : 0n;
let paid = 0n, refund = false;
const payouts = [];
for (const h of await c.getSignaturesForAddress(new PublicKey(playerAta), { until: betSig, limit: 1000 }, 'confirmed')) {
  if (h.err || !h.memo?.includes(betSig)) continue;
  const t = await c.getTransaction(h.signature, opts);
  const keys = t.transaction.message.accountKeys;
  for (const ix of t.transaction.message.instructions) {
    const d = Buffer.from(bs58.decode(ix.data)), a = ix.accounts.map((i) => keys[i].toBase58());
    if (keys[ix.programIdIndex].equals(TOKEN_PROGRAM) && d[0] === 12 && a[0] === houseAta && a[1] === mint && a[2] === playerAta) {
      paid += d.readBigUInt64LE(1); payouts.push(h.signature); refund ||= h.memo.includes(' refund for ');
    }
  }
}

console.log(`Player      ${player}
Bet         ${stake / unit} on ${side}, locked in at slot ${bet.slot}
Randomness  ${randomness.toString('hex')}
Oracles     ${responses.length} of ${authorities.length} signed it, all signatures valid
Result      ${result}: the player ${won ? 'won' : 'lost'}
Payout      ${paid / unit}${refund ? ' as a refund, because the oracles were late' : ''}${payouts.map((s) => `\n            ${s}`).join('')}`);
if (refund && paid === stake) { console.log('REFUNDED: the oracles had not answered in time, so the stake was returned.'); process.exit(0); }
if (paid !== owed) stop(`the result is genuine, but the payout should be ${owed / unit}`);
console.log('VERIFIED: the result came from the oracles and was paid correctly.');
