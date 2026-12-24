// Public nicknames, one per wallet, saved to disk.
//
// A player proves they own the wallet by signing a plain text message (not a transaction),
// so nobody can name someone else's wallet. Names are plain ASCII, which rules out
// lookalike letters from other alphabets and anything that could act as markup.
import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from 'obscenity';

const SHAPE = /^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*$/;
const profanity = new RegExpMatcher({ ...englishDataset.build(), ...englishRecommendedTransformers });
// Compared after fold(), so "0fficial" and "Admin_1" are caught too.
const HATE = /hitler|nazi|kkk/;
const STAFF = /admin|bitwager|official|support|moderator|bitties/;
const RESERVED = new Set(['house', 'mod', 'mods', 'staff', 'owner', 'dealer', 'system', 'team', 'you', 'me', 'player', 'anonymous', 'betty'].map(fold));

/** Reduces a name to what it looks like: "B1g_W1n" and "biglwin" style variants collide. */
export function fold(name) {
  return name.toLowerCase().replace(/[_-]/g, '')
    .replace(/[1!|]/g, 'i').replace(/l/g, 'i').replace(/0/g, 'o').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't');
}
const matches = (re, folded) => new RegExp(re.source.replace(/l/g, 'i')).test(folded);

/** Why a name can't be used by anyone, or null. */
export function nameProblem(name) {
  if (typeof name !== 'string' || name.length < 3 || name.length > 16) return 'Nicknames are 3 to 16 characters long.';
  if (!SHAPE.test(name)) return 'Use letters and numbers, with single dashes or underscores between them.';
  const f = fold(name);
  if (RESERVED.has(f) || matches(STAFF, f)) return 'That nickname is reserved. Pick another one.';
  if (matches(HATE, f) || [name, name.replace(/[_-]/g, '')].some((n) => profanity.hasMatch(n))) return "That nickname isn't allowed. Pick another one.";
  return null;
}

/** The text the wallet shows. The id is single use, so an old signature can't be replayed. */
export const nicknameMessage = (name, wallet, id) => [
  `Set my BitWager nickname to: ${name}`,
  '',
  'This only proves the wallet is yours. It is not a transaction and cannot move any tokens.',
  '',
  `Wallet: ${wallet}`,
  `Request: ${id}`,
].join('\n');

const ED25519_DER = Buffer.from('302a300506032b6570032100', 'hex'); // header for a raw 32-byte key
export function signedBy(publicKeyBytes, message, signatureB64) {
  const sig = Buffer.from(String(signatureB64), 'base64');
  if (sig.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_DER, Buffer.from(publicKeyBytes)]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(message), key, sig);
  } catch { return false; }
}

export class Nicknames {
  /** @param blocked names the operator has taken down: hidden at once and refused from then on */
  constructor(file, blocked = []) {
    this.file = file;
    this.blocked = new Set(blocked.map((n) => fold(n.trim())).filter(Boolean));
    this.byWallet = new Map();
    this.owner = new Map(); // folded name -> wallet
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) {
      // Betting shouldn't stop over nicknames, but keep the damaged file so they can be recovered.
      if (e.code !== 'ENOENT') { console.error(`Could not read ${file}, moved to ${file}.bad:`, e.message); fs.renameSync(file, file + '.bad'); }
    }
    for (const [w, n] of Object.entries(saved)) { this.byWallet.set(w, n); this.owner.set(fold(n), w); }
  }
  get(wallet) {
    const n = this.byWallet.get(wallet);
    return n && !this.blocked.has(fold(n)) ? n : null;
  }
  /** Why this wallet can't have this name, or null. */
  problem(wallet, name) {
    const why = nameProblem(name);
    if (why) return why;
    const f = fold(name);
    if (this.blocked.has(f)) return "That nickname isn't allowed. Pick another one.";
    if (this.owner.has(f) && this.owner.get(f) !== wallet) return 'That nickname, or one that looks like it, is taken.';
    return null;
  }
  set(wallet, name) {
    const why = this.problem(wallet, name);
    if (why) return why;
    const old = this.byWallet.get(wallet);
    if (old) this.owner.delete(fold(old));
    this.byWallet.set(wallet, name);
    this.owner.set(fold(name), wallet);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(Object.fromEntries(this.byWallet)));
    fs.renameSync(this.file + '.tmp', this.file);
    return null;
  }
}
