# BitWager (Solana devnet)

Live at https://bitwager.fun once deployed. The house token is **Bitties (BITTIES)**.

A small casino (slots, blackjack, European roulette) whose currency is your own
SPL token on **Solana devnet**. Devnet is Solana's public test network: its
tokens and SOL are free and have no market value, so this is a play-money casino
that still uses real wallets and real on-chain transactions.

The code refuses to run on any other cluster. It checks the RPC's genesis hash
at startup. See [Why devnet only](#why-devnet-only).

## What you get

- **Your token**, created as a Token-2022 mint with its name and ticker stored on-chain.
- **A house wallet** that holds the bankroll, pays all network fees, and pays out wins.
- **Wallet login** with Phantom, Solflare or Backpack set to devnet.
- **A faucet**: each wallet can claim free tokens once every 24 hours.
- **Real on-chain bets.** Each bet is a token transfer that the player signs. Outcomes are
  decided on the server with Node's CSPRNG, and wins are paid back on-chain.
  Players never need devnet SOL, because the house is the fee payer.

## Quick start

You need Node 20 or later.

```bash
npm install
```

Create the house wallet:

```bash
npm run setup
```

Solana's RPC airdrop is closed, so the house wallet needs free devnet SOL from
https://faucet.solana.com (choose Devnet). Paste the address `npm run setup`
printed and request 1 to 2 SOL. Then run setup again to confirm the balance:

```bash
npm run setup
```

Create your token. Pick your own name, ticker and bankroll:

```bash
npm run create-token -- --name "Bitties" --symbol BITTIES --uri https://bitwager.fun/token-metadata.json --supply 10000000
```

Split the house into a hot wallet for the server and a cold wallet you keep offline
(see [SECURITY.md](SECURITY.md)):

```bash
npm run harden
```

Start the casino:

```bash
npm start
```

Open http://localhost:3000. In your wallet, switch the network to Devnet
(in Phantom: Settings → Developer settings → Testnet mode → Solana Devnet).
Then connect, press **Get free tokens**, and play.

### Settings

| Variable        | Default                        | Meaning                                   |
|-----------------|--------------------------------|-------------------------------------------|
| `RPC_URL`       | `https://api.devnet.solana.com` | Devnet RPC endpoint (must be devnet)     |
| `PORT`          | `3000`                         | Web server port                           |
| `FAUCET_AMOUNT` | `1000`                         | Tokens per faucet claim                   |
| `MAX_BET`       | `500`                          | Largest stake per bet or roulette spin    |
| `FAUCET_PER_IP` | `3`                            | Faucet claims per IP address per 24 hours |
| `FAUCET_DAILY_MAX` | `200`                       | Faucet claims per UTC day, all players    |
| `BETS_DAILY_MAX` | `20000`                       | Bets per UTC day, all players             |
| `DAILY_LOSS_LIMIT` | `100000`                    | Most tokens the house can lose net in a UTC day |
| `MIN_HOUSE_SOL` | `0.5`                          | Faucet and betting pause before the hot wallet drops below this |
| `BETS_PER_MIN`  | `20`                           | Bets per minute per IP and per wallet     |
| `TRUST_PROXY`   | (unset)                        | Set to `1` behind exactly one proxy, such as Render |
| `ALERT_WEBHOOK_URL` | (unset)                    | Discord webhook for pause and payout-failure alerts |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | (unset) | Cloudflare Turnstile check on the faucet |
| `DATA_DIR`      | `./data`                       | Where token.json and faucet claims live   |
| `TOKEN_MINT`    | (unset)                        | Mint address; when set, the name, ticker and decimals are read from the chain instead of `data/token.json` |
| `HOUSE_SECRET_KEY` | (unset)                     | Contents of `house.json`; when set, used instead of `.keys/house.json` |

## Deploy to Render with your own domain

1. In the Render dashboard choose **New → Blueprint** and pick this repo. It reads `render.yaml`.
2. When asked, set the two secrets:
   - `TOKEN_MINT`: the `mint` value from `data/token.json`
   - `HOUSE_SECRET_KEY`: the whole contents of `.keys/house.json` (the hot key), including the square brackets. Never `cold.json`.
3. Deploy, then open the `onrender.com` address Render gives you and check that the casino loads.
4. In the service's **Settings → Custom Domains**, add `bitwager.fun` and `www.bitwager.fun`.
5. At your domain registrar, add the DNS records Render shows you:
   - `A` record for `@` (that is, `bitwager.fun`) pointing to Render's IP address, shown on the same screen
   - `CNAME` record for `www` pointing to `your-service.onrender.com`
6. Wait for Render to show the domain as verified. It issues the HTTPS certificate automatically, usually within minutes, but DNS can take up to a day.

The hot wallet pays the fees for every bet and faucet claim. When it runs low, the
casino pauses itself (and alerts you if `ALERT_WEBHOOK_URL` is set). Refill it from the
cold wallet on your own computer with `npm run refill-hot`.

## How a bet works

1. The browser calls `POST /api/bet/prepare`. The server checks the stake, the rate and
   daily limits, the SOL floor, and that the house can cover the biggest possible win. It then builds a `TransferChecked`
   from the player to the house with the house as fee payer, and returns it unsigned.
2. The player's wallet signs the transaction.
3. `POST /api/bet/submit` checks that the signed message is byte-for-byte the one
   the server built, adds the house signature, sends it, and waits for confirmation.
4. Only after the stake has landed does the server play the game, then pays any win
   from the house wallet. Each prepared bet can be submitted once and expires after 90 seconds.

Blackjack hands are kept on the server between hit and stand. The dealer's hole
card is never sent to the browser before the hand ends.

## Changing the token's name or logo

The token's name, ticker and metadata link live on-chain and are changed with the cold
wallet:

```bash
npm run update-metadata -- --name "Bitties" --symbol BITTIES --uri https://bitwager.fun/token-metadata.json
```

The link points at `public/token-metadata.json`, which names the logo
(`public/token-logo.png`). Wallets such as Phantom read it to show the token's logo and
description, so it only works once the site is live at that address.

## Layout

```
lib/solana.js           devnet connection and guard, wallet and token helpers
lib/games.js            game rules and RNG (server side)
scripts/setup-house.js  creates and checks the house wallet
scripts/create-token.js creates the Token-2022 mint with metadata and mints the bankroll
scripts/harden.js       moves authorities and excess funds to the cold wallet
scripts/refill-hot.js   tops the hot wallet up from cold
scripts/update-metadata.js  renames the token or changes its metadata link
server.js               Express API and static files
public/                 the casino page and browser code
test/                   game-rule tests (npm test)
```

Secrets live in `.keys/` (house wallet) and state in `data/` (token address,
faucet claims). Both are git-ignored. Back up `.keys/house.json`: it is the only
key that controls the token and its bankroll.

## Limits

- Pending bets and live blackjack hands are kept in memory. Restarting the server
  forfeits unfinished hands. Run one server process only.
- Wallets and IP addresses are cheap to rotate, so the faucet's real limit is its daily
  cap. Turn on Turnstile to keep bots from using it up.
- Devnet is sometimes slow or reset, and public RPC endpoints are rate-limited.

## Why devnet only

If this token could be bought, sold or exchanged for anything of value, the
casino would be real-money gambling. That needs a gambling licence in every
jurisdiction where players are, identity, age and anti-money-laundering checks,
a certified RNG, and responsible-gambling tools. It's illegal to run without them
almost everywhere. A token that's sold to players may also count as a security or
payment instrument. Don't remove the devnet guard or move this to mainnet without
licensed operators and legal counsel.
