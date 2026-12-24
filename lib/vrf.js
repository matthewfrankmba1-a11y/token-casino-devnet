// Verifiable randomness from ORAO VRF (https://orao.network), read and requested without its SDK.
//
// How it works: a request creates an account at an address derived from a 32-byte seed.
// ORAO's oracles each sign that seed with Ed25519, the ORAO program checks the signatures,
// and once a two-thirds majority has answered it stores all the signatures XORed together
// (64 bytes) in the account. A signature can't be known without the oracle's key, and each seed
// can be requested only once, so nobody can look up a result before asking for it.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

/** Same address on devnet and mainnet. */
export const VRF_PROGRAM = new PublicKey('VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y');
const disc = (ns, name) => createHash('sha256').update(`${ns}:${name}`).digest().subarray(0, 8); // Anchor's type tags
const REQUEST_V2 = disc('global', 'request_v2');
const NETWORK_STATE = disc('account', 'NetworkState');
const RANDOMNESS_V2 = disc('account', 'RandomnessV2');
const RESPONSE_EVENT = disc('event', 'Response');

export const networkStateAddress = PublicKey.findProgramAddressSync([Buffer.from('orao-vrf-network-configuration')], VRF_PROGRAM)[0];
export const requestAddress = (seed) => PublicKey.findProgramAddressSync([Buffer.from('orao-vrf-randomness-request'), seed], VRF_PROGRAM)[0];
export const quorum = (count, total) => count >= Math.floor((total * 2) / 3 + 1);

const key = (data, at) => new PublicKey(data.subarray(at, at + 32));
function expect(data, tag, what) {
  if (data.length < 8 || !data.subarray(0, 8).equals(tag)) throw new Error(`Not an ORAO ${what} account`);
}

/** The oracle network's settings: { treasury, requestFee (lamports), authorities }. */
export function decodeNetworkState(data) {
  expect(data, NETWORK_STATE, 'network state');
  const n = data.readUInt32LE(80);
  return { treasury: key(data, 40), requestFee: Number(data.readBigUInt64LE(72)), authorities: Array.from({ length: n }, (_, i) => key(data, 84 + 32 * i)) };
}

/** A request: { client, seed, randomness }. `randomness` is null until the oracles have answered. */
export function decodeRequest(data) {
  expect(data, RANDOMNESS_V2, 'randomness');
  const state = data[8]; // 0 pending, 1 fulfilled
  if (state > 1) throw new Error('Unknown ORAO request state');
  if (state === 1 && data.length < 137) throw new Error('ORAO randomness account is cut short');
  return { client: key(data, 9), seed: Buffer.from(data.subarray(41, 73)), randomness: state === 1 ? Buffer.from(data.subarray(73, 137)) : null };
}

export function requestInstruction(payer, treasury, seed) {
  return new TransactionInstruction({
    programId: VRF_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: networkStateAddress, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: requestAddress(seed), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([REQUEST_V2, seed]),
  });
}
/** The seed inside a request instruction, or null if it isn't one. */
export function seedOfRequest(programId, data) {
  return programId.equals(VRF_PROGRAM) && data.length === 40 && REQUEST_V2.equals(data.subarray(0, 8)) ? Buffer.from(data.subarray(8)) : null;
}

/** Each oracle's signature, from the logs of the transactions that answered a request. */
export function responsesFromLogs(logs, seed) {
  const out = new Map();
  for (const line of logs) {
    const m = /^Program data: (\S+)$/.exec(line);
    const d = m && Buffer.from(m[1], 'base64');
    if (!d || d.length !== 136 || !RESPONSE_EVENT.equals(d.subarray(0, 8)) || !seed.equals(d.subarray(8, 40))) continue;
    out.set(key(d, 40).toBase58(), Buffer.from(d.subarray(72)));
  }
  return [...out].map(([oracle, signature]) => ({ oracle, signature }));
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
/**
 * Checks the randomness from scratch: every response is a valid signature of the seed by a
 * known oracle, there are enough of them, and together they make exactly this randomness.
 * Returns null, or what is wrong.
 */
export function checkRandomness(seed, randomness, responses, authorities) {
  const known = new Set(authorities.map(String));
  if (new Set(responses.map((r) => r.oracle)).size !== responses.length) return 'an oracle is counted twice';
  if (!quorum(responses.length, authorities.length)) return `only ${responses.length} of ${authorities.length} oracles answered`;
  const mix = Buffer.alloc(64);
  for (const { oracle, signature } of responses) {
    if (!known.has(oracle)) return `${oracle} is not an ORAO oracle`;
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI, new PublicKey(oracle).toBuffer()]), format: 'der', type: 'spki' });
    if (!verify(null, seed, pub, signature)) return `the signature from ${oracle} is not valid`;
    for (let i = 0; i < 64; i++) mix[i] ^= signature[i];
  }
  return mix.equals(randomness) ? null : 'the oracle signatures do not add up to the stored randomness';
}
