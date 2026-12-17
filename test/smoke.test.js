// Smoke tests: start the real server against a fake devnet RPC and walk through what a
// player does in the browser: load the page, claim from the faucet, play each casino game,
// and back a side in the sportsbook. Every bet is a real signed Token-2022 transfer; the
// fake RPC checks the signatures and moves the balances.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { Keypair, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { ata } from '../lib/solana.js';
import { FakeDevnet } from './fake-devnet.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BANKROLL = 10_000_000;
const FAUCET = 1000;

const house = Keypair.generate();
const mint = Keypair.generate().publicKey;
const player = Keypair.generate();
const me = player.publicKey.toBase58();
const chain = new FakeDevnet();
let server, base, logs = '';

const freePort = () => new Promise((ok, no) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }).on('error', no);
});

async function get(p) {
  const r = await fetch(base + p);
  const type = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, body: type.includes('json') ? await r.json() : await r.text() };
}
async function post(p, body) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
/** What the wallet does in the browser: sign the transaction the server built. */
function sign(b64) {
  const tx = Transaction.from(Buffer.from(b64, 'base64'));
  tx.partialSign(player);
  return tx.serialize({ requireAllSignatures: false }).toString('base64');
}
async function balance() { return (await get('/api/balance/' + me)).body.balance; }
/** prepare -> sign -> submit, as public/app.js does it. */
async function play(prefix, payload) {
  const prep = await post(`${prefix}/prepare`, { wallet: me, ...payload });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const done = await post(`${prefix}/submit`, { id: prep.body.id, tx: sign(prep.body.tx) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body;
}

test.before(async () => {
  chain.setSol(house.publicKey, 10 * LAMPORTS_PER_SOL);
  chain.setTokens(ata(house.publicKey, mint), BANKROLL);
  const rpc = await chain.start();

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-smoke-'));
  fs.writeFileSync(path.join(dataDir, 'token.json'), JSON.stringify({ name: 'Bitties', symbol: 'BITTIES', mint: mint.toBase58(), decimals: 0 }));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;

  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), RPC_URL: rpc, DATA_DIR: dataDir,
      HOUSE_SECRET_KEY: JSON.stringify(Array.from(house.secretKey)),
      SPORTS_PROVIDER: 'demo', TURNSTILE_SECRET_KEY: '', TURNSTILE_SITE_KEY: '', ALERT_WEBHOOK_URL: '', TOKEN_MINT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { logs += d; });
  server.stderr.on('data', (d) => { logs += d; });
  await new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error('server did not start within 20 s:\n' + logs)), 20_000);
    server.on('exit', (code) => { clearTimeout(timer); no(new Error(`server exited with ${code}:\n${logs}`)); });
    server.stdout.on('data', () => { if (logs.includes('casino on devnet')) { clearTimeout(timer); ok(); } });
  });
});

test.after(async () => {
  server?.kill();
  await chain.stop();
});

test('server starts and answers its health check', async () => {
  const r = await get('/healthz');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'ok');
});

test('main page and its assets load', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.body, /<title>BitWager<\/title>/);
  assert.match(page.body, /name="viewport"/, 'page has a viewport tag for phones');
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  for (const asset of ['/app.js', '/theme.js', '/vendor/web3.js', '/token-logo.svg', '/token-logo.png', '/token-metadata.json']) {
    const r = await fetch(base + asset);
    assert.equal(r.status, 200, asset);
    assert.ok((await r.arrayBuffer()).byteLength > 0, `${asset} is empty`);
  }
  assert.equal((await fetch(base + '/no-such-page')).status, 404);
});

test('config reports the devnet token and the sportsbook', async () => {
  const r = await get('/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.body.cluster, 'devnet');
  assert.equal(r.body.symbol, 'BITTIES');
  assert.equal(r.body.mint, mint.toBase58());
  assert.equal(r.body.house, house.publicKey.toBase58());
  assert.ok(r.body.sports, 'sportsbook is on');
});

test('sportsbook board returns games', async () => {
  // The first schedule load runs in the background at startup: give it a moment.
  let r;
  for (let i = 0; i < 50; i++) {
    r = await get('/api/sports');
    if (r.status !== 200 || r.body.games.length) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.equal(r.status, 200);
  assert.ok(r.body.games.length > 0, 'board has games');
  assert.ok(r.body.games.some((g) => g.open), 'at least one game is open for bets');
});

test('bad input is refused cleanly', async () => {
  assert.equal((await get('/api/balance/not-a-wallet')).status, 400);
  assert.equal((await post('/api/bet/prepare', { wallet: me, game: 'slots', amount: 10 })).status, 400, 'no tokens yet');
  assert.equal((await post('/api/bet/prepare', { wallet: me, game: 'dice', amount: 10 })).status, 400);
});

test('faucet gives a new wallet its free tokens', async () => {
  assert.equal(await balance(), 0);
  const r = await play('/api/faucet', {});
  assert.equal(r.amount, FAUCET);
  assert.equal(r.balance, FAUCET);
  assert.equal(await balance(), FAUCET);
  const again = await post('/api/faucet/prepare', { wallet: me });
  assert.equal(again.status, 400, 'one claim per day');
});

test('a slots spin takes the stake and pays any win on chain', async () => {
  const before = await balance();
  const r = await play('/api/bet', { game: 'slots', amount: 10 });
  assert.ok(r.betSignature);
  assert.equal(r.balance, before - 10 + r.payout);
  assert.equal(Boolean(r.payoutSignature), r.payout > 0);
  assert.equal(await balance(), r.balance);
});

test('a roulette spin settles every chip', async () => {
  const before = await balance();
  const r = await play('/api/bet', { game: 'roulette', bets: { red: 5, black: 5 } });
  assert.equal(r.balance, before - 10 + r.payout);
  assert.ok([0, 10].includes(r.payout), `payout ${r.payout}`);
});

test('a blackjack hand can be played to the end', async () => {
  const before = await balance();
  let hand = await play('/api/bet', { game: 'blackjack', amount: 20 });
  for (let i = 0; !hand.done && i < 10; i++) {
    const r = await post('/api/blackjack/action', { id: hand.id, wallet: me, action: 'stand' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    hand = { ...hand, ...r.body };
  }
  assert.equal(hand.done, true);
  assert.equal(await balance(), before - 20 + hand.payout);
});

test('an unsigned or altered bet is rejected and costs the player nothing', async () => {
  const before = await balance();
  const sent = chain.sent.length;

  const unsigned = await post('/api/bet/prepare', { wallet: me, game: 'slots', amount: 10 });
  const r1 = await post('/api/bet/submit', { id: unsigned.body.id, tx: unsigned.body.tx });
  assert.equal(r1.status, 400);
  assert.match(r1.body.error, /signature/);

  // The player signs, then raises the stake to 1 after signing.
  const altered = await post('/api/bet/prepare', { wallet: me, game: 'slots', amount: 10 });
  const tx = Transaction.from(Buffer.from(sign(altered.body.tx), 'base64'));
  tx.instructions[0].data.writeBigUInt64LE(1n, 1);
  const r2 = await post('/api/bet/submit', { id: altered.body.id, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') });
  assert.equal(r2.status, 400);
  assert.match(r2.body.error, /does not match/);

  assert.equal(chain.sent.length, sent, 'nothing reached the chain');
  assert.equal(await balance(), before);
});

test('a sportsbook bet puts the stake in escrow and shows on the board', async () => {
  const before = await balance();
  const game = (await get('/api/sports')).body.games.find((g) => g.open);
  const r = await play('/api/sports', { game: game.id, side: 'home', amount: 25 });
  assert.ok(r.signature);
  assert.equal(r.balance, before - 25);
  assert.deepEqual(r.game.mine.map((b) => [b.side, b.amount]), [['home', 25]]);
  const board = (await get('/api/sports?wallet=' + me)).body.games.find((g) => g.id === game.id);
  assert.equal(board.totals.home, 25);
  assert.equal(board.mine[0].amount, 25);
});

test('every token stays accounted for', async () => {
  const houseTokens = Number(chain.tokensOf(ata(house.publicKey, mint)));
  assert.equal(houseTokens + (await balance()), BANKROLL);
});
