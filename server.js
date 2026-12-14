// Casino server: serves the page, hands out play tokens, and settles bets on devnet.
//
// Bet flow (the player never needs devnet SOL; the house pays every fee):
//   1. POST /api/bet/prepare  server builds a token transfer player -> house, fee payer = house
//   2. the player's wallet signs it in the browser
//   3. POST /api/bet/submit   server checks it is the exact transaction it built, co-signs,
//                             sends it, waits for confirmation, plays the game, pays any win
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { PublicKey, Transaction } from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import { connect, loadHouse, loadToken, ata, toUnits, tokenBalance, payFromHouse, ROOT, DATA_DIR, TOKEN_PROGRAM } from './lib/solana.js';
import * as G from './lib/games.js';

const PORT = Number(process.env.PORT || 3000);
const FAUCET_AMOUNT = Number(process.env.FAUCET_AMOUNT || 1000);
const FAUCET_COOLDOWN_MS = 24 * 3600 * 1000;
const FAUCET_PER_IP = Number(process.env.FAUCET_PER_IP || 3);
const MIN_BET = 1, MAX_BET = Number(process.env.MAX_BET || 500);

const c = await connect();
const house = loadHouse();
const token = await loadToken();
const FAUCET_FILE = path.join(DATA_DIR, 'faucet.json');
const faucetLog = fs.existsSync(FAUCET_FILE) ? JSON.parse(fs.readFileSync(FAUCET_FILE, 'utf8')) : {};
const pending = new Map(); // bet id -> prepared transaction awaiting the player's signature
const hands = new Map();   // bet id -> live blackjack hand

const app = express();
// Behind a host's proxy (Render, Fly, etc.) the client IP comes from X-Forwarded-For.
if (process.env.TRUST_PROXY !== 'false') app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));
app.get('/healthz', (_q, r) => r.send('ok'));
app.use(express.static(path.join(ROOT, 'public')));
app.get('/vendor/web3.js', (_q, r) => r.sendFile(path.join(ROOT, 'node_modules/@solana/web3.js/lib/index.iife.min.js')));

class UserError extends Error {}
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (!(e instanceof UserError)) console.error(e);
  res.status(e instanceof UserError ? 400 : 500).json({ error: e instanceof UserError ? e.message : 'Something went wrong on the server. Try again.' });
});
function wallet(s) {
  try { const k = new PublicKey(s); if (!PublicKey.isOnCurve(k.toBytes())) throw 0; return k; }
  catch { throw new UserError('That is not a valid Solana wallet address.'); }
}
function amount(n) {
  if (!Number.isInteger(n) || n < MIN_BET || n > MAX_BET) throw new UserError(`Bets must be whole numbers from ${MIN_BET} to ${MAX_BET}.`);
  return n;
}
async function ensureBankroll(maxPayout) {
  if ((await tokenBalance(house.publicKey, token)) < maxPayout) throw new UserError('The house cannot cover that bet right now.');
}

app.get('/api/config', (_q, res) => res.json({
  name: token.name, symbol: token.symbol, mint: token.mint, decimals: token.decimals,
  house: house.publicKey.toBase58(), cluster: 'devnet', faucetAmount: FAUCET_AMOUNT, minBet: MIN_BET, maxBet: MAX_BET,
  slots: G.SYMBOLS,
}));

app.get('/api/balance/:wallet', wrap(async (req, res) => {
  res.json({ balance: await tokenBalance(wallet(req.params.wallet), token) });
}));

app.post('/api/faucet', wrap(async (req, res) => {
  const w = wallet(req.body.wallet), key = w.toBase58();
  // New wallets are free to make, so also limit by IP. Each claim costs the house
  // devnet SOL (the player's token account rent), which is what this protects.
  const ipKey = 'ip:' + req.ip, now = Date.now();
  const recent = (faucetLog[ipKey] || []).filter((t) => t > now - FAUCET_COOLDOWN_MS);
  const last = faucetLog[key] || 0, wait = last + FAUCET_COOLDOWN_MS - now;
  if (wait > 0) throw new UserError(`Faucet already used. Try again in ${Math.ceil(wait / 3600000)} h.`);
  if (recent.length >= FAUCET_PER_IP) throw new UserError('Too many faucet claims from your network today. Try again tomorrow.');
  faucetLog[key] = now; // claim before sending so double-clicks can't double-pay
  faucetLog[ipKey] = [...recent, now];
  try {
    const sig = await payFromHouse(w, FAUCET_AMOUNT, token, house);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FAUCET_FILE, JSON.stringify(faucetLog));
    res.json({ amount: FAUCET_AMOUNT, signature: sig, balance: await tokenBalance(w, token) });
  } catch (e) { delete faucetLog[key]; faucetLog[ipKey] = recent; throw e; }
}));

app.post('/api/bet/prepare', wrap(async (req, res) => {
  const player = wallet(req.body.wallet);
  const game = req.body.game;
  let stake, params = {};
  if (game === 'slots') { stake = amount(req.body.amount); await ensureBankroll(stake * G.SLOTS_MAX_MULTIPLIER); }
  else if (game === 'blackjack') { stake = amount(req.body.amount); await ensureBankroll(stake * G.BLACKJACK_MAX_MULTIPLIER); }
  else if (game === 'roulette') {
    const bets = req.body.bets && typeof req.body.bets === 'object' ? req.body.bets : {};
    const clean = {};
    for (const [k, v] of Object.entries(bets)) {
      if (!G.validRouletteKey(k) || !Number.isInteger(v) || v <= 0) throw new UserError('Invalid roulette bet.');
      clean[k] = v;
    }
    stake = amount(Object.values(clean).reduce((a, b) => a + b, 0));
    params.bets = clean;
    await ensureBankroll(G.rouletteMaxPayout(clean));
  } else throw new UserError('Unknown game.');
  if ((await tokenBalance(player, token)) < stake) throw new UserError(`Not enough ${token.symbol}. Use the faucet to get some.`);

  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: house.publicKey, blockhash, lastValidBlockHeight }).add(
    createTransferCheckedInstruction(
      ata(player, token.mintKey), token.mintKey, ata(house.publicKey, token.mintKey),
      player, toUnits(stake, token.decimals), token.decimals, [], TOKEN_PROGRAM,
    ),
  );
  const id = randomUUID();
  pending.set(id, { player, game, stake, params, message: tx.serializeMessage(), blockhash, lastValidBlockHeight, expires: Date.now() + 90_000 });
  res.json({ id, stake, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') });
}));

app.post('/api/bet/submit', wrap(async (req, res) => {
  const p = pending.get(req.body.id);
  if (!p || p.expires < Date.now()) throw new UserError('That bet expired. Place it again.');
  pending.delete(req.body.id); // one use only

  let tx;
  try { tx = Transaction.from(Buffer.from(String(req.body.tx), 'base64')); } catch { throw new UserError('Could not read the signed transaction.'); }
  if (!tx.serializeMessage().equals(p.message)) throw new UserError('The signed transaction does not match the bet. Place it again.');
  tx.partialSign(house);
  if (!tx.verifySignatures()) throw new UserError('Your wallet signature is missing or invalid.');

  const betSig = await c.sendRawTransaction(tx.serialize());
  const conf = await c.confirmTransaction({ signature: betSig, blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight }, 'confirmed');
  if (conf.value.err) throw new UserError('The bet transfer failed on-chain, so no bet was placed.');

  // The stake is now in the house account. Play the game.
  if (p.game === 'blackjack') {
    const hand = G.startBlackjack(p.stake);
    hand.player = p.player;
    hand.expires = Date.now() + 3600_000; // abandoned hands are forfeited after an hour
    hands.set(req.body.id, hand);
    return res.json({ id: req.body.id, betSignature: betSig, ...(await finishHand(req.body.id, hand)) });
  }
  const result = p.game === 'slots' ? G.spinSlots(p.stake) : G.spinRoulette(p.params.bets);
  const payoutSignature = result.payout > 0 ? await payFromHouse(p.player, result.payout, token, house) : null;
  res.json({ ...result, stake: p.stake, betSignature: betSig, payoutSignature, balance: await tokenBalance(p.player, token) });
}));

app.post('/api/blackjack/action', wrap(async (req, res) => {
  const hand = hands.get(req.body.id);
  if (!hand || hand.done) throw new UserError('That hand is over.');
  if (hand.player.toBase58() !== wallet(req.body.wallet).toBase58()) throw new UserError('That hand belongs to another wallet.');
  if (req.body.action === 'hit') G.hit(hand);
  else if (req.body.action === 'stand') G.stand(hand);
  else throw new UserError('Unknown action.');
  res.json(await finishHand(req.body.id, hand));
}));

async function finishHand(id, hand) {
  const out = G.publicHand(hand);
  if (hand.done) {
    hands.delete(id);
    out.payoutSignature = hand.payout > 0 ? await payFromHouse(hand.player, hand.payout, token, house) : null;
    out.balance = await tokenBalance(hand.player, token);
  }
  return out;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  for (const [k, v] of hands) if (v.expires < now) hands.delete(k);
}, 60_000).unref();

app.listen(PORT, () => {
  console.log(`${token.name} (${token.symbol}) casino on devnet: http://localhost:${PORT}`);
  console.log(`House wallet ${house.publicKey.toBase58()}`);
});
