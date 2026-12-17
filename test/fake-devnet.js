// A tiny stand-in for the Solana devnet RPC, used by the smoke tests.
//
// It answers with devnet's genesis hash, so the server's devnet-only check passes, and it
// keeps token balances in memory. Transactions sent to it are decoded and their
// signatures verified, and the Token-2022 TransferChecked and create-ATA instructions
// move balances just as they would on chain. This lets CI run the whole
// faucet -> bet -> payout flow without devnet SOL, secrets or network access.
//
// Like a real validator it serves JSON-RPC over HTTP on one port and the websocket
// subscriptions that confirmTransaction uses on the next port up.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import bs58 from 'bs58';
import { Transaction } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TRANSFER_CHECKED = 12;

export class FakeDevnet {
  constructor() {
    this.sol = new Map();      // wallet -> lamports
    this.tokens = new Map();   // token account -> base units (BigInt)
    this.decimals = 0;
    this.slot = 1000;
    this.signatures = new Map(); // signature -> err (null when it succeeded)
    this.sent = [];              // every transaction that landed, for assertions
  }

  setSol(wallet, lamports) { this.sol.set(wallet.toBase58(), lamports); }
  setTokens(account, amount) { this.tokens.set(account.toBase58(), BigInt(amount)); }
  tokensOf(account) { return this.tokens.get(account.toBase58()); }

  async start() {
    // The websocket has to sit on the HTTP port + 1, so retry until both ports are free.
    for (let attempt = 0; attempt < 20; attempt++) {
      const server = http.createServer((req, res) => this.#onHttp(req, res));
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      const port = server.address().port;
      const ws = new WebSocketServer({ host: '127.0.0.1', port: port + 1 });
      const ready = await new Promise((ok) => { ws.once('listening', () => ok(true)); ws.once('error', () => ok(false)); });
      if (!ready) { server.close(); continue; }
      ws.on('connection', (sock) => sock.on('message', (m) => this.#onWs(sock, m)));
      Object.assign(this, { server, ws, url: `http://127.0.0.1:${port}` });
      return this.url;
    }
    throw new Error('could not find two free ports for the fake devnet');
  }

  async stop() {
    for (const c of this.ws?.clients || []) c.terminate();
    await Promise.all([new Promise((ok) => this.ws?.close(ok)), new Promise((ok) => this.server?.close(ok))]);
  }

  #ctx() { return { context: { slot: this.slot, apiVersion: '2.0.0' } }; }

  #onHttp(req, res) {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let reqs;
      try { reqs = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const one = (r) => {
        try { return { jsonrpc: '2.0', id: r.id, result: this.#call(r.method, r.params || []) }; }
        catch (e) { return { jsonrpc: '2.0', id: r.id, error: { code: e.code ?? -32000, message: e.message } }; }
      };
      const out = Array.isArray(reqs) ? reqs.map(one) : one(reqs);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  }

  #onWs(sock, raw) {
    const r = JSON.parse(String(raw));
    const reply = (result) => sock.send(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
    if (r.method === 'signatureSubscribe') {
      const sub = Math.floor(Math.random() * 1e9);
      reply(sub);
      const sig = r.params[0];
      if (this.signatures.has(sig)) {
        setTimeout(() => sock.send(JSON.stringify({
          jsonrpc: '2.0', method: 'signatureNotification',
          params: { subscription: sub, result: { ...this.#ctx(), value: { err: this.signatures.get(sig) } } },
        })), 5);
      }
    } else if (/Unsubscribe$/.test(r.method)) reply(true);
    else if (/Subscribe$/.test(r.method)) reply(Math.floor(Math.random() * 1e9));
    else sock.send(JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'Method not found' } }));
  }

  #call(method, params) {
    this.slot++;
    switch (method) {
      case 'getGenesisHash': return DEVNET_GENESIS;
      case 'getHealth': return 'ok';
      case 'getSlot': case 'getBlockHeight': return this.slot;
      case 'getLatestBlockhash':
        return { ...this.#ctx(), value: { blockhash: bs58.encode(randomBytes(32)), lastValidBlockHeight: this.slot + 150 } };
      case 'getBalance': return { ...this.#ctx(), value: this.sol.get(params[0]) ?? 0 };
      case 'getAccountInfo': {
        const a = params[0];
        if (this.tokens.has(a)) return { ...this.#ctx(), value: { data: ['', 'base64'], executable: false, lamports: 2_100_000, owner: TOKEN_2022_PROGRAM_ID.toBase58(), rentEpoch: 0, space: 0 } };
        if (this.sol.has(a)) return { ...this.#ctx(), value: { data: ['', 'base64'], executable: false, lamports: this.sol.get(a), owner: '11111111111111111111111111111111', rentEpoch: 0, space: 0 } };
        return { ...this.#ctx(), value: null };
      }
      case 'getTokenAccountBalance': {
        const units = this.tokens.get(params[0]);
        if (units === undefined) throw Object.assign(new Error('Invalid param: could not find account'), { code: -32602 });
        const ui = (Number(units) / 10 ** this.decimals).toString();
        return { ...this.#ctx(), value: { amount: units.toString(), decimals: this.decimals, uiAmount: Number(ui), uiAmountString: ui } };
      }
      case 'sendTransaction': return this.#send(params[0], params[1] || {});
      case 'getSignatureStatuses':
        return { ...this.#ctx(), value: params[0].map((s) => (this.signatures.has(s) ? { slot: this.slot, confirmations: null, err: this.signatures.get(s), confirmationStatus: 'confirmed' } : null)) };
      default: throw Object.assign(new Error(`fake devnet does not support ${method}`), { code: -32601 });
    }
  }

  /** Verifies and applies a transaction all at once, or not at all (like preflight). */
  #send(encoded, opts) {
    const raw = opts.encoding === 'base64' ? Buffer.from(encoded, 'base64') : Buffer.from(bs58.decode(encoded));
    const tx = Transaction.from(raw);
    if (!tx.verifySignatures()) throw Object.assign(new Error('Transaction signature verification failure'), { code: -32003 });
    const next = new Map(this.tokens);
    for (const ix of tx.instructions) {
      const keys = ix.keys.map((k) => k.pubkey.toBase58());
      if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
        // create / createIdempotent: [payer, ata, owner, mint, system, token program]
        if (!next.has(keys[1])) next.set(keys[1], 0n);
      } else if (ix.programId.equals(TOKEN_2022_PROGRAM_ID)) {
        if (ix.data[0] !== TRANSFER_CHECKED) continue; // e.g. SetAuthority: no balance change
        const [src, , dst] = keys;
        if (!ix.keys[3].isSigner) throw this.#simFail('owner did not sign');
        const amount = ix.data.readBigUInt64LE(1);
        if (!next.has(src) || !next.has(dst)) throw this.#simFail('invalid account data for instruction');
        if (next.get(src) < amount) throw this.#simFail('insufficient funds');
        next.set(src, next.get(src) - amount);
        next.set(dst, next.get(dst) + amount);
      }
    }
    this.tokens = next;
    const sig = bs58.encode(tx.signatures[0].signature);
    this.signatures.set(sig, null);
    this.sent.push(tx);
    return sig;
  }

  #simFail(why) {
    return Object.assign(new Error(`Transaction simulation failed: ${why}`), { code: -32002 });
  }
}
