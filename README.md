# BitWager (Solana devnet)

Live at https://bitwager.fun once deployed. The house token is **Bitties (BITTIES)**.

A peer-to-peer sportsbook plus a small casino (slots, blackjack, European roulette, coin flip), whose currency is your own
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
- **A provably fair coin flip.** The result comes from independent oracles, not this server,
  and anyone can check it. See [Coin flip](#coin-flip).
- **Daily sports pools** for NFL, NBA, MLB, NHL and soccer. Players bet against each
  other, not the house. See [Sports pools](#sports-pools).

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
| `COINFLIP` | (on)                         | Set to `off` to hide the coin flip |
| `COINFLIP_DAILY_MAX` | `100`              | Coin flips per UTC day, all players. Each one costs the house about 0.001 SOL |
| `BETS_PER_MIN`  | `20`                           | Bets per minute per IP and per wallet     |
| `NICKNAMES_PER_DAY` | `5`                        | Nickname changes per day, per wallet and per IP |
| `BLOCKED_NICKNAMES` | (unset)                    | Comma-separated nicknames to hide and refuse. Those players show as their short wallet address |
| `TRUST_PROXY`   | (unset)                        | Set to `1` behind exactly one proxy, such as Render |
| `ALERT_WEBHOOK_URL` | (unset)                    | Discord webhook for pause and payout-failure alerts |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | (unset) | Cloudflare Turnstile check on the faucet |
| `DATA_DIR`      | `./data`                       | Where token.json and faucet claims live   |
| `TOKEN_MINT`    | (unset)                        | Mint address; when set, the name, ticker and decimals are read from the chain instead of `data/token.json` |
| `HOUSE_SECRET_KEY` | (unset)                     | Contents of `house.json`; when set, used instead of `.keys/house.json` |
| `SPORTS_PROVIDER` | `thesportsdb`                | `thesportsdb`, `demo` (made-up games) or `off` |
| `SPORTSDB_KEY`  | `123`                          | TheSportsDB key; the free one works       |
| `SPORTS_FEE_BPS` | `200`                         | House fee in hundredths of a percent of the losing side (200 = 2%) |
| `SPORTS_MAX_BET` | `1000`                        | Largest single sports bet                 |
| `SPORTS_MAX_PER_GAME` | `5000`                   | Most one wallet can stake on one game     |
| `SPORTS_POLL_MIN` | `10`                         | Minutes between schedule and score checks |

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
3. `POST /api/bet/submit` checks that the signed transaction still contains exactly
   the instructions the server built, adds the house signature, sends it, and waits for confirmation.
4. Only after the stake has landed does the server play the game, then pays any win
   from the house wallet. Each prepared bet can be submitted once and expires after 90 seconds.

Wallets may add to a transaction before signing. Phantom adds Lighthouse guard
instructions that protect the player. `lib/txcheck.js` accepts those and a small, capped
priority fee, and refuses every other change.

Free tokens need no signature: the house sends them to the connected address by itself.

Blackjack hands are kept on the server between hit and stand. The dealer's hole
card is never sent to the browser before the hand ends.

## Coin flip

Pick heads or tails. A win pays 2x and there is no house edge. The result comes from
[ORAO VRF](https://orao.network), a group of independent oracles on Solana, so neither the
player nor the house can know it in advance or change it.

1. The player signs one transaction that pays the stake, writes the chosen side on-chain, and
   asks ORAO for a random number under a new seed. All three happen, or none do, so the bet is
   locked in before the number exists.
2. Each oracle signs the seed. ORAO's program checks the signatures and, once a two-thirds
   majority has answered, stores them combined as the random number. A seed can be used only
   once: a player who requests it early to peek makes their own bet fail.
3. The coin is the lowest bit of the first byte of the number's SHA-256: 0 is heads, 1 is tails.
4. The server reads the number and pays wins. If the oracles don't answer within 10 minutes,
   the stake is refunded.
   On devnet the oracles took about 8 seconds when this was written.

Check any flip from the blockchain alone, without trusting the casino. It needs only the bet's
transaction signature, no keys:

```bash
npm run verify-flip -- <bet transaction signature>
```

What you still trust: that ORAO's oracles don't collude with a player or the house, and that
the house pays. The house wallet sends the winnings, not a smart contract. It can't hide a
missed payout, because the bet, the result and the payout are all public and `verify-flip`
reports it.

Open flips are saved in `data/flips.json` and finish after a restart.

## Recent bets and nicknames

Recent bets shows every player's bets, refreshed every 5 seconds. Live bets come first: sports
bets until the game settles, blackjack hands still being played, and coin flips waiting for the
oracles. Which side a player backed in a sports pool or coin flip is public here.

Players appear under a nickname if they set one, otherwise under a shortened wallet
address. Setting one means signing a text message, which proves the wallet is theirs and
can't move tokens. Names are 3 to 16 letters and numbers. Swear words, staff-sounding names
and names that look like one already taken are refused (`lib/nicknames.js`). To take down a
name that slips through, add it to `BLOCKED_NICKNAMES` and restart.

## Sports pools

Each game on the board has a pool per side: home and away, plus draw for soccer. Players
pick a side and stake Bitties until kickoff, when the pool locks. The house never takes
the other side of a bet. It only holds stakes in escrow and keeps a fee.

When the game is final, the winners get their stakes back plus the losing side's stakes,
shared in proportion to what each winner put in. The fee (2% by default) comes only out
of the losing side, so a winner always gets back at least what they staked. Example:
A puts 100 on home, B puts 200 on away, home wins. The fee is 4, so A gets 100 + 196 = 296.

Everyone is refunded in full, with no fee, when:

- the game is postponed, cancelled or abandoned, or no result arrives within 4 days
- nobody backed the winner, or everybody did
- an NFL, NBA, MLB or NHL game is reported as a tie

Games and final scores come from [TheSportsDB](https://www.thesportsdb.com). The free key
works, and the server checks for new games and results every 10 minutes. Leagues: NFL,
NBA, MLB, NHL, Premier League, Champions League and MLS (edit `LEAGUES` in
`lib/sports.js`). Set `SPORTS_PROVIDER=demo` to test with made-up games that start
within minutes and settle themselves.

Rules a player can't get around:

- A bet is checked again just before it is sent. If kickoff passed while the player was
  signing, nothing is sent.
- One side per wallet per game, and at most `SPORTS_MAX_PER_GAME` per wallet per game.
- A game whose kickoff moves later after bets are in stays locked from the original time.
- Pool stakes are set aside: casino games can only use the bankroll minus what the
  sportsbook holds for players.
- Each payout is saved as "sending" before it is sent. If the server stops in the middle,
  it isn't sent again on restart. It is written to `failed-payouts.jsonl` for you to check.

Results are only as good as the data feed. For anything beyond play tokens you would want
a second source, or an oracle, before paying out.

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
lib/txcheck.js          what a wallet may add to a bet before the house co-signs
lib/games.js            game rules and RNG (server side)
lib/pools.js            sports pool math: shares, fee, refunds
lib/sports.js           TheSportsDB and demo game feeds
lib/sportsbook.js       sports board, escrow, settlement and payouts
lib/vrf.js              ORAO VRF: requests, account decoding, signature checks
lib/coinflip.js         coin flips: saved state, settlement, refunds
scripts/verify-flip.js  checks a coin flip using only the blockchain
scripts/setup-house.js  creates and checks the house wallet
scripts/create-token.js creates the Token-2022 mint with metadata and mints the bankroll
scripts/harden.js       moves authorities and excess funds to the cold wallet
scripts/refill-hot.js   tops the hot wallet up from cold
scripts/update-metadata.js  renames the token or changes its metadata link
server.js               Express API and static files
public/                 the casino page and browser code
test/                   game, guard, coin flip and sportsbook tests (npm test)
```

Secrets live in `.keys/` (house wallet) and state in `data/` (token address,
faucet claims, sports pools in `sports.json`, coin flips in `flips.json`). Both are git-ignored. Back up `.keys/house.json`: it is the only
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
