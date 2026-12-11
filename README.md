# Token casino (Solana devnet)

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
npm run create-token -- --name "Lucky Gold" --symbol LKG --supply 10000000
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

## How a bet works

1. The browser calls `POST /api/bet/prepare`. The server checks the stake and that
   the house can cover the biggest possible win. It then builds a `TransferChecked`
   from the player to the house with the house as fee payer, and returns it unsigned.
2. The player's wallet signs the transaction.
3. `POST /api/bet/submit` checks that the signed message is byte-for-byte the one
   the server built, adds the house signature, sends it, and waits for confirmation.
4. Only after the stake has landed does the server play the game, then pays any win
   from the house wallet. Each prepared bet can be submitted once and expires after 90 seconds.

Blackjack hands are kept on the server between hit and stand. The dealer's hole
card is never sent to the browser before the hand ends.

## Layout

```
lib/solana.js           devnet connection and guard, wallet and token helpers
lib/games.js            game rules and RNG (server side)
scripts/setup-house.js  creates and checks the house wallet
scripts/create-token.js creates the Token-2022 mint with metadata and mints the bankroll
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
- The faucet limit is per wallet address, and wallets are free to create. That's fine
  on devnet, but it's not a real defence against abuse.
- Devnet is sometimes slow or reset, and public RPC endpoints are rate-limited.

## Why devnet only

If this token could be bought, sold or exchanged for anything of value, the
casino would be real-money gambling. That needs a gambling licence in every
jurisdiction where players are, identity, age and anti-money-laundering checks,
a certified RNG, and responsible-gambling tools. It's illegal to run without them
almost everywhere. A token that's sold to players may also count as a security or
payment instrument. Don't remove the devnet guard or move this to mainnet without
licensed operators and legal counsel.
