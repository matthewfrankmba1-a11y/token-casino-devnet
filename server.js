// Casino server: serves the page, hands out play tokens, and settles bets on devnet.
//
// Free tokens (POST /api/faucet) are sent by the house alone. Every bet is built here, signed
// by the player's wallet, then checked (lib/txcheck.js) and co-signed by the house:
//   POST /api/bet/prepare    -> wallet signs -> POST /api/bet/submit
//   POST /api/sports/prepare -> wallet signs -> POST /api/sports/submit
//
// Coin flips use the bet endpoints, but their result comes from ORAO VRF, not from this
// server (lib/coinflip.js). The page polls GET /api/coinflip/:id until it's in.
//
// The sportsbook is peer to peer: stakes sit in escrow in the house account and are paid
// out to the winning side when the game ends (lib/sportsbook.js). The house only keeps a fee.
//
// What bounds the hot wallet's losses (see SECURITY.md for the numbers):
//   - SOL floor: anything that costs SOL pauses before the balance reaches MIN_HOUSE_SOL
//   - daily caps on faucet claims, bets and net token payouts, saved across restarts
//   - in-flight bets reserve their worst-case payout, so concurrent bets can't overcommit
//   - per-IP and per-wallet rate limits; optional Cloudflare Turnstile on the faucet
//   - payouts never create accounts, so the house never pays rent twice
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import express from 'express';
import bs58 from 'bs58';
import { ComputeBudgetProgram, PublicKey, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  createTransferCheckedInstruction,
} from '@solana/spl-token';
import { connect, loadHouse, loadToken, ata, toUnits, tokenBalance, payFromHouse, memoInstruction, ROOT, DATA_DIR, TOKEN_PROGRAM } from './lib/solana.js';
import { RateLimiter, DailyLedger, SolFloor } from './lib/guard.js';
import { checkSigned } from './lib/txcheck.js';
import * as G from './lib/games.js';
import { CoinFlips, SIDES, FLIP_MULTIPLIER, betMemo } from './lib/coinflip.js';
import { networkStateAddress, decodeNetworkState, requestAddress, decodeRequest, requestInstruction } from './lib/vrf.js';
import { Sportsbook } from './lib/sportsbook.js';
import { SportsDbProvider, DemoProvider } from './lib/sports.js';
import { Feed } from './lib/feed.js';
import { Nicknames, nicknameMessage, signedBy } from './lib/nicknames.js';

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : Number(process.env[k]));
const PORT = env('PORT', 3000);
const FAUCET_AMOUNT = env('FAUCET_AMOUNT', 1000);
const FAUCET_PER_IP = env('FAUCET_PER_IP', 3);
const FAUCET_DAILY_MAX = env('FAUCET_DAILY_MAX', 200);
const MIN_BET = 1, MAX_BET = env('MAX_BET', 500);
const BETS_DAILY_MAX = env('BETS_DAILY_MAX', 20000);
const DAILY_LOSS_LIMIT = env('DAILY_LOSS_LIMIT', 100000);
const MIN_HOUSE_SOL = env('MIN_HOUSE_SOL', 0.5);
const BETS_PER_MIN = env('BETS_PER_MIN', 20);
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY || '';
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '';
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || '';
const SPORTS_PROVIDER = process.env.SPORTS_PROVIDER || 'thesportsdb'; // or 'demo', or 'off'
const SPORTS_FEE_BPS = env('SPORTS_FEE_BPS', 200);         // 2% of the losing side
const SPORTS_MAX_BET = env('SPORTS_MAX_BET', 1000);
const SPORTS_MAX_PER_GAME = env('SPORTS_MAX_PER_GAME', 5000); // per wallet
const SPORTS_POLL_MIN = env('SPORTS_POLL_MIN', SPORTS_PROVIDER === 'demo' ? 0.5 : 10);
const COINFLIP = process.env.COINFLIP !== 'off';
const COINFLIP_DAILY_MAX = env('COINFLIP_DAILY_MAX', 100);
const NICKNAMES_PER_DAY = env('NICKNAMES_PER_DAY', 5);   // changes, per wallet and per IP
const BLOCKED_NICKNAMES = (process.env.BLOCKED_NICKNAMES || '').split(',');
const DAY = 24 * 3600 * 1000;

// Worst-case SOL each action costs the house: 5,000 lamports per signature, plus the
// rent for a new Token-2022 token account.
const FEE_PER_SIG = 5_000;
const TOKEN_ACCOUNT_RENT = 2_100_000;
const FAUCET_COST = FEE_PER_SIG + TOKEN_ACCOUNT_RENT;
const BET_COST = 2 * FEE_PER_SIG + FEE_PER_SIG; // bet (2 signatures) + payout (1)
// A coin flip also pays ORAO's fee (read from the chain) and the rent of the request account.
// On devnet in December 2026 that was 0.0026 SOL up front. ORAO returns most of the rent when it
// answers, so a flip ends up costing about 0.001 SOL. This allows for more, to be safe.
const FLIP_RENT = 4_000_000;

const c = await connect();
const house = loadHouse();
const token = await loadToken();
const houseAta = ata(house.publicKey, token.mintKey);

const FAUCET_FILE = path.join(DATA_DIR, 'faucet.json');
const faucetLog = (() => { try { return JSON.parse(fs.readFileSync(FAUCET_FILE, 'utf8')); } catch { return {}; } })();
const saveFaucetLog = () => {
  const cut = Date.now() - DAY;
  for (const [k, t] of Object.entries(faucetLog)) if (t < cut) delete faucetLog[k];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FAUCET_FILE + '.tmp', JSON.stringify(faucetLog));
  fs.renameSync(FAUCET_FILE + '.tmp', FAUCET_FILE);
};
const ledger = new DailyLedger(path.join(DATA_DIR, 'ledger.json'), { faucetClaims: FAUCET_DAILY_MAX, bets: BETS_DAILY_MAX, houseLoss: DAILY_LOSS_LIMIT, flips: COINFLIP_DAILY_MAX });
const solFloor = new SolFloor(() => c.getBalance(house.publicKey, 'confirmed'), MIN_HOUSE_SOL * LAMPORTS_PER_SOL);

const apiLimit = new RateLimiter(120, 60_000);         // any API call, per IP
const betLimitIp = new RateLimiter(BETS_PER_MIN, 60_000);
const betLimitWallet = new RateLimiter(BETS_PER_MIN, 60_000);
const faucetLimitIp = new RateLimiter(FAUCET_PER_IP, DAY);
const nickLimitIp = new RateLimiter(NICKNAMES_PER_DAY, DAY);
const nickLimitWallet = new RateLimiter(NICKNAMES_PER_DAY, DAY);
const feed = new Feed(path.join(DATA_DIR, 'feed.json'));
const nicknames = new Nicknames(path.join(DATA_DIR, 'nicknames.json'), BLOCKED_NICKNAMES);
const pending = new Map(); // id -> transaction awaiting the player's signature
const hands = new Map();   // id -> live blackjack hand
const MAX_PENDING = 2000;

/* ---------- alerts ---------- */
const alerted = new Map();
function alert(reason) {
  console.warn('[alert]', reason);
  if (!ALERT_WEBHOOK_URL || Date.now() - (alerted.get(reason) || 0) < 3600_000) return;
  alerted.set(reason, Date.now());
  fetch(ALERT_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `Casino (${token.symbol}): ${reason}` }) }).catch(() => {});
}

/* ---------- sportsbook ---------- */
const sportsbook = SPORTS_PROVIDER === 'off' ? null : new Sportsbook({
  file: path.join(DATA_DIR, 'sports.json'),
  failedLog: path.join(DATA_DIR, 'failed-payouts.jsonl'),
  provider: SPORTS_PROVIDER === 'demo' ? new DemoProvider({ everyMs: env('SPORTS_DEMO_EVERY_SEC', 300) * 1000, leadMs: env('SPORTS_DEMO_LEAD_SEC', 240) * 1000, lengthMs: env('SPORTS_DEMO_LENGTH_SEC', 120) * 1000 }) : new SportsDbProvider({ key: process.env.SPORTSDB_KEY || '123' }),
  feeBps: SPORTS_FEE_BPS, maxPerWallet: SPORTS_MAX_PER_GAME, alert,
  pay: async (w, n) => { solFloor.spend(FEE_PER_SIG); return payFromHouse(new PublicKey(w), n, token, house, { createAccount: false }); },
});
let sportsUpdated = null, refreshing = false;
async function refreshSports() {
  if (!sportsbook || refreshing) return;
  refreshing = true;
  try { await sportsbook.refresh(); sportsUpdated = Date.now(); }
  catch (e) { console.warn('[sports] refresh failed:', e.message); }
  finally { refreshing = false; }
}
/** House tokens free for casino games: everything except what the sportsbook holds for players. */
const casinoFloat = async () => (await tokenBalance(house.publicKey, token)) - (sportsbook ? sportsbook.escrow() : 0);

/* ---------- coin flip ---------- */
let vrf = null, vrfAt = 0;
/** ORAO's treasury and fee, refreshed every ten minutes. */
async function vrfState() {
  if (!vrf || Date.now() - vrfAt > 600_000) {
    const info = await c.getAccountInfo(networkStateAddress, 'confirmed');
    if (!info) throw new Error('ORAO VRF was not found on this cluster');
    vrf = decodeNetworkState(info.data); vrfAt = Date.now();
  }
  return vrf;
}
const coinflips = !COINFLIP ? null : new CoinFlips({
  file: path.join(DATA_DIR, 'flips.json'),
  failedLog: path.join(DATA_DIR, 'failed-payouts.jsonl'),
  house: house.publicKey.toBase58(), alert,
  read: async (seeds) => {
    const out = [];
    for (let i = 0; i < seeds.length; i += 100) {
      const infos = await c.getMultipleAccountsInfo(seeds.slice(i, i + 100).map((s) => requestAddress(Buffer.from(s, 'hex'))), 'confirmed');
      for (const a of infos) { const r = a && decodeRequest(a.data); out.push(r && { client: r.client.toBase58(), randomness: r.randomness }); }
    }
    return out;
  },
  blockHeight: () => c.getBlockHeight('finalized'),
  pay: async (f) => {
    solFloor.spend(FEE_PER_SIG);
    return payFromHouse(new PublicKey(f.player), f.payout, token, house, { createAccount: false, memo: `BitWager coin flip v1 ${f.refunded ? 'refund' : 'win'} for ${f.betSig}` });
  },
  onSettle: (f) => ledger.settleBet(f.stake, f.stake * FLIP_MULTIPLIER, f.payout),
  onCancel: (f) => { ledger.cancelBet(f.stake, f.stake * FLIP_MULTIPLIER); ledger.refundFlip(); },
});
if (coinflips) {
  // Reservations aren't saved, so flips still open from before a restart take theirs again.
  for (const f of coinflips.open()) ledger.exposure += f.stake * FLIP_MULTIPLIER - f.stake;
  setInterval(() => coinflips.tick().catch((e) => console.warn('[coinflip] check failed, will retry:', e.message)), 1500).unref();
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
// Only trust X-Forwarded-For when a proxy you control sets it (Render does). Otherwise
// anyone can forge it and dodge the per-IP limits.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.use((_q, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-src https://challenges.cloudflare.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});
app.get('/healthz', (_q, r) => r.send('ok'));
app.use(express.static(path.join(ROOT, 'public')));
app.get('/vendor/web3.js', (_q, r) => r.sendFile(path.join(ROOT, 'node_modules/@solana/web3.js/lib/index.iife.min.js')));
app.use('/api', express.json({ limit: '8kb' }), (req, res, next) => {
  if (!apiLimit.allow(req.ip)) return res.status(429).json({ error: 'Too many requests. Slow down a little.' });
  next();
});

class UserError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (!(e instanceof UserError)) console.error(e);
  res.status(e instanceof UserError ? e.status : 500).json({ error: e instanceof UserError ? e.message : 'Something went wrong on the server. Try again.' });
});
const fail = (reason, status = 400) => { if (reason) throw new UserError(reason, status); };
function wallet(s) {
  try { const k = new PublicKey(String(s)); if (!PublicKey.isOnCurve(k.toBytes())) throw 0; return k; }
  catch { throw new UserError('That is not a valid Solana wallet address.'); }
}
function amount(n) {
  if (!Number.isSafeInteger(n) || n < MIN_BET || n > MAX_BET) throw new UserError(`Bets must be whole numbers from ${MIN_BET} to ${MAX_BET}.`);
  return n;
}
async function guardSol(cost) {
  const why = await solFloor.check(cost);
  if (why) { alert(`house SOL is at or near the ${MIN_HOUSE_SOL} SOL floor; faucet and betting are paused. Top up ${house.publicKey.toBase58()}.`); fail(why, 503); }
}
async function verifyTurnstile(tokenStr, ip) {
  if (!TURNSTILE_SECRET) return;
  if (!tokenStr) fail('Please complete the check first.');
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: String(tokenStr), remoteip: ip }),
  }).then((x) => x.json()).catch(() => ({ success: false }));
  if (!r.success) fail('The human check failed. Please try again.');
}
function remember(entry) {
  if (pending.size >= MAX_PENDING) fail('The casino is busy. Try again in a minute.', 503);
  const id = randomUUID();
  pending.set(id, { ...entry, expires: Date.now() + 90_000 });
  return id;
}
// Setting the priority fee to zero here means a wallet has no reason to add its own, which
// the house would pay. The unit limit leaves room for the wallet's guard instructions.
const COMPUTE_BUDGET = [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 }),
];
async function buildForPlayer(instructions) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: house.publicKey, blockhash, lastValidBlockHeight }).add(...COMPUTE_BUDGET, ...instructions);
  return { blockhash, lastValidBlockHeight, message: tx.serializeMessage(), b64: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') };
}
/** Checks the signed transaction still does only what we built, co-signs it, sends it and waits. */
async function cosignAndSend(p, b64, beforeSend = () => {}) {
  let tx;
  try { tx = Transaction.from(Buffer.from(String(b64), 'base64')); } catch { fail('Could not read the signed transaction.'); }
  const check = checkSigned(p.message, tx);
  if (!check.ok) { console.warn('[cosign] refused:', check.why); fail('Your wallet changed this transaction in a way we can\'t accept, so nothing was sent. Please try again.'); }
  tx.partialSign(house);
  if (!tx.verifySignatures()) fail('Your wallet signature is missing or invalid.');
  solFloor.spend(p.cost + check.fee);
  beforeSend(bs58.encode(tx.signature));
  // Preflight simulation stays on: a transaction that would fail is rejected before it
  // lands, so the house doesn't pay its fee.
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: 'confirmed' })
    .catch((e) => fail('The transaction was rejected: ' + String(e.message).split('\n')[0].slice(0, 160)));
  const conf = await c.confirmTransaction({ signature: sig, blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight }, 'confirmed');
  if (conf.value.err) fail('The transaction failed on-chain.');
  return sig;
}
const takePending = (id, kind) => {
  const p = pending.get(String(id));
  if (!p || p.kind !== kind || p.expires < Date.now()) fail('That request expired. Please try again.');
  pending.delete(String(id)); // one use only, removed before any await so it can't race
  return p;
};

app.get('/api/config', (_q, res) => res.json({
  name: token.name, symbol: token.symbol, mint: token.mint, decimals: token.decimals,
  house: house.publicKey.toBase58(), cluster: 'devnet', faucetAmount: FAUCET_AMOUNT, minBet: MIN_BET, maxBet: MAX_BET,
  slots: G.SYMBOLS, turnstileSiteKey: TURNSTILE_SITE_KEY || null,
  coinflip: !!coinflips,
  sports: sportsbook ? { feeBps: SPORTS_FEE_BPS, maxBet: SPORTS_MAX_BET, maxPerGame: SPORTS_MAX_PER_GAME, demo: SPORTS_PROVIDER === 'demo' } : null,
}));

app.get('/api/balance/:wallet', wrap(async (req, res) => {
  res.json({ balance: await tokenBalance(wallet(req.params.wallet), token) });
}));

/* ---------- recent bets and nicknames ---------- */
const shortWallet = (w) => w.slice(0, 4) + '…' + w.slice(-4);
app.get('/api/feed', wrap(async (req, res) => {
  const me = req.query.wallet ? wallet(req.query.wallet).toBase58() : null;
  res.json({
    nickname: me && nicknames.get(me),
    bets: feed.list(sportsbook ? sportsbook.games.values() : [], coinflips ? coinflips.flips.values() : []).map(({ id, wallet: w, ...b }) => ({
      ...b, nickname: nicknames.get(w), wallet: shortWallet(w), mine: w === me,
    })),
  });
}));

// Naming a wallet needs a signed text message from it, so nobody can name someone else's.
app.post('/api/nickname/prepare', wrap(async (req, res) => {
  const w = wallet(req.body.wallet), key = w.toBase58(), name = String(req.body.nickname ?? '').trim();
  fail(nicknames.problem(key, name));
  const id = remember({ kind: 'nickname', wallet: w, name });
  const message = nicknameMessage(name, key, id);
  pending.get(id).message = message;
  res.json({ id, message });
}));

app.post('/api/nickname/submit', wrap(async (req, res) => {
  const p = takePending(req.body.id, 'nickname'), key = p.wallet.toBase58();
  if (!signedBy(p.wallet.toBytes(), p.message, req.body.signature)) fail("Your wallet's signature didn't match. Please try again.");
  if (!nickLimitWallet.allow(key) || !nickLimitIp.allow(req.ip)) fail('Too many nickname changes today. Try again tomorrow.', 429);
  fail(nicknames.set(key, p.name)); // checked again: someone may have taken it while this player was signing
  res.json({ nickname: p.name });
}));

/* ---------- faucet ---------- */
// The house pays for and signs a claim by itself, so there is nothing for the wallet to
// approve. The player only shares their address.
app.post('/api/faucet', wrap(async (req, res) => {
  const w = wallet(req.body.wallet), key = w.toBase58();
  const wait = (faucetLog[key] || 0) + DAY - Date.now();
  if (wait > 0) fail(`Faucet already used. Try again in ${Math.ceil(wait / 3600000)} h.`);
  // Mark the claim before the first await, so two requests at once can't both pass.
  faucetLog[key] = Date.now();
  let counted = false, ipCounted = false;
  try {
    await verifyTurnstile(req.body.turnstileToken, req.ip);
    await guardSol(FAUCET_COST);
    if (!faucetLimitIp.allow(req.ip)) fail('Too many faucet claims from your network today. Try again tomorrow.');
    ipCounted = true;
    const capped = ledger.takeFaucet();
    if (capped) { alert('daily faucet cap reached'); fail(capped, 503); }
    counted = true;
    saveFaucetLog();
    solFloor.spend(FAUCET_COST);
    const sig = await payFromHouse(w, FAUCET_AMOUNT, token, house, { createAccount: true });
    res.json({ amount: FAUCET_AMOUNT, signature: sig, balance: await tokenBalance(w, token) });
  } catch (e) {
    // The tokens may still arrive, so the claim stays used.
    if (e.unconfirmed) { console.error(e); fail('Your tokens were sent, but devnet is slow to confirm. Check your balance in a minute.', 504); }
    // Nothing was sent, so give the claim back.
    delete faucetLog[key]; saveFaucetLog();
    if (ipCounted) faucetLimitIp.undo(req.ip);
    if (counted) ledger.refundFaucet();
    throw e;
  }
}));

/* ---------- bets ---------- */
app.post('/api/bet/prepare', wrap(async (req, res) => {
  const player = wallet(req.body.wallet);
  const game = req.body.game;
  let stake, maxPayout, params = {};
  if (game === 'slots') { stake = amount(req.body.amount); maxPayout = stake * G.SLOTS_MAX_MULTIPLIER; }
  else if (game === 'blackjack') { stake = amount(req.body.amount); maxPayout = Math.floor(stake * G.BLACKJACK_MAX_MULTIPLIER); }
  else if (game === 'roulette') {
    const bets = req.body.bets && typeof req.body.bets === 'object' && !Array.isArray(req.body.bets) ? req.body.bets : {};
    const clean = {};
    const entries = Object.entries(bets);
    if (entries.length === 0 || entries.length > 50) fail('Invalid roulette bet.');
    for (const [k, v] of entries) {
      if (!G.validRouletteKey(k) || !Number.isSafeInteger(v) || v <= 0) fail('Invalid roulette bet.');
      clean[k] = v;
    }
    stake = amount(Object.values(clean).reduce((a, b) => a + b, 0));
    params.bets = clean;
    maxPayout = G.rouletteMaxPayout(clean);
  } else if (game === 'coinflip' && coinflips) {
    stake = amount(req.body.amount); maxPayout = stake * FLIP_MULTIPLIER;
    if (!SIDES.includes(req.body.side)) fail('Pick heads or tails.');
    params.side = req.body.side;
  } else fail('Unknown game.');

  if (!betLimitIp.allow(req.ip) || !betLimitWallet.allow(player.toBase58())) fail('You are betting too fast. Wait a moment.', 429);
  let cost = BET_COST;
  if (game === 'coinflip') {
    params.vrf = await vrfState().catch((e) => { console.warn('[coinflip]', e.message); fail('The randomness service can\'t be reached right now. Try again in a minute.', 503); });
    cost += params.vrf.requestFee + FLIP_RENT;
  }
  await guardSol(cost);
  if ((await tokenBalance(player, token)) < stake) fail(`Not enough ${token.symbol}. Use the faucet to get some.`);
  // The house must hold enough for this bet's best case on top of every bet in flight.
  if ((await casinoFloat()) < maxPayout + ledger.exposure) fail('The house cannot cover that bet right now.', 503);
  const capped = ledger.takeBet(stake, maxPayout);
  if (capped) { alert('a daily bet or payout limit was reached; betting is paused until tomorrow (UTC)'); fail(capped, 503); }

  let flipTaken = false;
  try {
    const instructions = [
      createTransferCheckedInstruction(ata(player, token.mintKey), token.mintKey, houseAta, player, toUnits(stake, token.decimals), token.decimals, [], TOKEN_PROGRAM),
    ];
    if (game === 'coinflip') {
      const why = ledger.takeFlip();
      if (why) { alert('daily coin flip cap reached'); fail(why, 503); }
      flipTaken = true;
      params.seed = randomBytes(32);
      instructions.push(memoInstruction(betMemo(params.side)), requestInstruction(house.publicKey, params.vrf.treasury, params.seed));
    }
    const built = await buildForPlayer(instructions);
    const id = remember({ kind: 'bet', player, game, stake, maxPayout, params, cost, ...built });
    res.json({ id, stake, tx: built.b64 });
  } catch (e) { ledger.cancelBet(stake, maxPayout); if (flipTaken) ledger.refundFlip(); throw e; }
}));

app.post('/api/bet/submit', wrap(async (req, res) => {
  const p = takePending(req.body.id, 'bet');
  if (p.game === 'coinflip') return submitFlip(String(req.body.id), p, req.body.tx, res);
  let betSig;
  try { betSig = await cosignAndSend(p, req.body.tx); }
  catch (e) { ledger.cancelBet(p.stake, p.maxPayout); throw e; }

  // The stake is now in the house account. Play the game.
  feed.start(String(req.body.id), p.player.toBase58(), p.game, p.stake);
  if (p.game === 'blackjack') {
    const hand = G.startBlackjack(p.stake);
    Object.assign(hand, { player: p.player, maxPayout: p.maxPayout, expires: Date.now() + 3600_000 });
    hands.set(req.body.id, hand);
    return res.json({ id: req.body.id, betSignature: betSig, ...(await finishHand(req.body.id, hand)) });
  }
  const result = p.game === 'slots' ? G.spinSlots(p.stake) : G.spinRoulette(p.params.bets);
  feed.finish(String(req.body.id), result.payout);
  const payoutSignature = await settle(p.player, p.stake, p.maxPayout, result.payout);
  res.json({ ...result, stake: p.stake, betSignature: betSig, payoutSignature, balance: await tokenBalance(p.player, token) });
}));

/**
 * Sends a coin flip. The flip is saved just before sending and from then on belongs to
 * coinflips.tick(), which settles it, or releases it if the bet never landed. So an error
 * after that point (a timeout, say) can't lose a stake that landed after all.
 */
const viewFlip = (f) => ({ ...coinflips.view(f), request: requestAddress(Buffer.from(f.seed, 'hex')).toBase58() });
async function submitFlip(id, p, b64, res) {
  let saved = false;
  try {
    await cosignAndSend(p, b64, (betSig) => {
      coinflips.add({ id, player: p.player.toBase58(), side: p.params.side, stake: p.stake, seed: p.params.seed.toString('hex'), betSig, lastValidBlockHeight: p.lastValidBlockHeight });
      saved = true;
    });
  } catch (e) {
    if (!saved) { ledger.cancelBet(p.stake, p.maxPayout); ledger.refundFlip(); }
    if (!saved || e instanceof UserError) throw e;
    // No clear answer from the network: let the page follow the flip and see what became of it.
    console.warn('[coinflip] unconfirmed, checking the chain:', e.message);
  }
  res.json(viewFlip(coinflips.flips.get(id)));
}

app.get('/api/coinflip/:id', wrap(async (req, res) => {
  const f = coinflips?.flips.get(req.params.id);
  if (!f) fail('That flip was not found.', 404);
  const over = !['sending', 'waiting', 'paying'].includes(f.state);
  res.json({ ...viewFlip(f), ...(over ? { balance: await tokenBalance(new PublicKey(f.player), token) } : {}) });
}));

app.post('/api/blackjack/action', wrap(async (req, res) => {
  const hand = hands.get(String(req.body.id));
  if (!hand || hand.done) fail('That hand is over.');
  if (hand.player.toBase58() !== wallet(req.body.wallet).toBase58()) fail('That hand belongs to another wallet.');
  if (req.body.action === 'hit') G.hit(hand);
  else if (req.body.action === 'stand') G.stand(hand);
  else fail('Unknown action.');
  res.json(await finishHand(String(req.body.id), hand));
}));

/* ---------- sportsbook ---------- */
app.get('/api/sports', wrap(async (req, res) => {
  if (!sportsbook) fail('The sportsbook is off.', 404);
  const w = req.query.wallet ? wallet(req.query.wallet).toBase58() : null;
  res.json({ updated: sportsUpdated, feeBps: SPORTS_FEE_BPS, games: sportsbook.board(w) });
}));

app.post('/api/sports/prepare', wrap(async (req, res) => {
  if (!sportsbook) fail('The sportsbook is off.', 404);
  const player = wallet(req.body.wallet), key = player.toBase58();
  const stake = req.body.amount;
  if (!Number.isSafeInteger(stake) || stake < MIN_BET || stake > SPORTS_MAX_BET) fail(`Bets must be whole numbers from ${MIN_BET} to ${SPORTS_MAX_BET}.`);
  const gameId = String(req.body.game || '').slice(0, 64), side = String(req.body.side || '');
  if (!betLimitIp.allow(req.ip) || !betLimitWallet.allow(key)) fail('You are betting too fast. Wait a moment.', 429);
  await guardSol(BET_COST);
  if ((await tokenBalance(player, token)) < stake) fail(`Not enough ${token.symbol}. Use the faucet to get some.`);
  // Counts toward the daily bet cap. Stake and "max payout" are equal because the house
  // never pays a sports win from its own money, so this adds no exposure.
  const capped = ledger.takeBet(stake, stake);
  if (capped) fail(capped, 503);
  const id = randomUUID();
  const why = sportsbook.hold(id, gameId, key, side, stake);
  if (why) { ledger.cancelBet(stake, stake); fail(why); }
  try {
    const built = await buildForPlayer([
      createTransferCheckedInstruction(ata(player, token.mintKey), token.mintKey, houseAta, player, toUnits(stake, token.decimals), token.decimals, [], TOKEN_PROGRAM),
    ]);
    if (pending.size >= MAX_PENDING) fail('The casino is busy. Try again in a minute.', 503);
    pending.set(id, { kind: 'sports', player: key, stake, cost: BET_COST, expires: Date.now() + 90_000, ...built });
    res.json({ id, stake, tx: built.b64 });
  } catch (e) { sportsbook.release(id); ledger.cancelBet(stake, stake); throw e; }
}));

app.post('/api/sports/submit', wrap(async (req, res) => {
  const id = String(req.body.id);
  const p = takePending(id, 'sports');
  const h = sportsbook.holds.get(id);
  const g = h && sportsbook.games.get(h.gameId);
  // Kickoff may have passed while the player was signing: then nothing is sent.
  if (!g || !sportsbook.isOpen(g)) { sportsbook.release(id); ledger.cancelBet(p.stake, p.stake); fail('Betting on that game closed while you were signing. Nothing was sent.'); }
  let sig;
  try { sig = await cosignAndSend(p, req.body.tx); }
  catch (e) { sportsbook.release(id); ledger.cancelBet(p.stake, p.stake); throw e; }
  ledger.settleBet(p.stake, p.stake, p.stake); // no house win or loss on a pool bet
  const game = sportsbook.commit(id, sig);
  res.json({ signature: sig, game: sportsbook.view(game, p.player), balance: await tokenBalance(new PublicKey(p.player), token) });
}));

async function finishHand(id, hand) {
  const out = G.publicHand(hand);
  if (hand.done) {
    hands.delete(id); // removed before paying, so a second request can't pay twice
    feed.finish(id, hand.payout);
    out.payoutSignature = await settle(hand.player, hand.bet, hand.maxPayout, hand.payout);
    out.balance = await tokenBalance(hand.player, token);
  }
  return out;
}

/** Books the result and pays any win. A payout never creates an account. */
async function settle(player, stake, maxPayout, payout) {
  if (payout > maxPayout) throw new Error(`payout ${payout} above reserved ${maxPayout}`); // can't happen; refuse if it does
  ledger.settleBet(stake, maxPayout, payout);
  if (payout <= 0) return null;
  try { return await payFromHouse(player, payout, token, house, { createAccount: false }); }
  catch (e) {
    const rec = { at: new Date().toISOString(), player: player.toBase58(), payout, error: String(e.message).slice(0, 200) };
    fs.appendFileSync(path.join(DATA_DIR, 'failed-payouts.jsonl'), JSON.stringify(rec) + '\n');
    alert(`a payout of ${payout} ${token.symbol} to ${rec.player} failed and was logged in failed-payouts.jsonl`);
    throw new UserError('Your win was recorded but the payout failed. It has been logged for the operator.', 502);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) {
    pending.delete(k);
    if (v.kind === 'bet') { ledger.cancelBet(v.stake, v.maxPayout); if (v.game === 'coinflip') ledger.refundFlip(); }
    if (v.kind === 'sports') { sportsbook.release(k); ledger.cancelBet(v.stake, v.stake); }
  }
  for (const [k, v] of hands) if (v.expires < now) {
    // Abandoned hand: the stake stays with the house and the reservation is released.
    hands.delete(k); ledger.settleBet(v.bet, v.maxPayout, 0); feed.finish(k, 0);
  }
  for (const l of [apiLimit, betLimitIp, betLimitWallet, faucetLimitIp, nickLimitIp, nickLimitWallet]) l.prune(now);
}, 30_000).unref();

if (sportsbook) {
  refreshSports();
  setInterval(refreshSports, SPORTS_POLL_MIN * 60_000).unref();
}

app.listen(PORT, () => {
  console.log(`${token.name} (${token.symbol}) casino on devnet: http://localhost:${PORT}`);
  console.log(`Hot wallet ${house.publicKey.toBase58()}`);
});
