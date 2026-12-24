# Security: how the house wallet is protected

The goal is that no one can run the house wallet empty: not players, not bots, and not
someone who steals the server's key. No single defence is perfect, so the protections
are layered. Each one caps the damage if another fails.

## Worst cases, with the default settings

| If an attacker...                              | The most they can take                                        |
|------------------------------------------------|----------------------------------------------------------------|
| steals the hot key from the server             | the hot float: 500,000 tokens and about 2 SOL. They can't mint tokens or change the token, because those powers are in the cold wallet. |
| abuses the faucet with endless wallets and IPs | 200 claims a day, then the faucet stops (about 0.42 devnet SOL of rent a day) |
| wins at an impossible rate                     | 100,000 tokens of net payouts a day, then betting stops        |
| bets on sports to drain the house              | nothing: pool winners are paid only from the losing side's stakes, so settlement always pays out at most what was staked |
| floods bets to burn fees                       | 20,000 bets a day (about 0.3 SOL of fees, or 1.3 SOL if every bet carries the highest priority fee allowed), then betting stops |
| floods coin flips to burn SOL                  | 100 flips a day, then flips stop (about 0.1 SOL a day, which doesn't come back) |
| does all of the above at once                  | everything that costs SOL pauses at 0.5 SOL, so the wallet never reaches zero |

## The layers

**1. Hot and cold wallets.** `npm run harden` moves the mint authority, both metadata
authorities, and everything above the float into a cold wallet. Only the hot key goes to
the server. Refill the hot wallet from your own computer with `npm run refill-hot`.
Keep `cold.json` offline, never on Render, in git, or in chat.

**2. SOL floor (`MIN_HOUSE_SOL`).** Before any action that costs SOL, the server checks
the hot wallet's balance and refuses if the action would take it below the floor. The
check counts spending still in flight, so a burst of requests can't overshoot.

**3. Daily caps, saved to disk.** Faucet claims (`FAUCET_DAILY_MAX`), bets
(`BETS_DAILY_MAX`), coin flips (`COINFLIP_DAILY_MAX`) and net payouts (`DAILY_LOSS_LIMIT`) per UTC day. Restarting the
server does not reset them.

**4. Worst-case reservations.** Each bet reserves its largest possible win before it's
accepted. A bet is refused unless today's losses, plus every bet in flight winning its
maximum, stay within the daily limit. The house must also hold enough tokens to cover all
of those wins at once.

**5. Rent is capped, not locked.** The faucet pays about 0.0021 devnet SOL of rent for a new
player's token account. A player can empty and close the account to keep that rent, so the
daily faucet cap and the SOL floor are what bound it. The house used to take close authority
over the account to prevent this. That needed the player to sign an authority change, which
is what wallet-draining sites ask for, so it was removed. Payouts never create accounts.

**6. The house signs only what it built.** The server builds every transaction, and
co-signs only if the player's signed copy still holds exactly those instructions, with the
same fee payer, signers and blockhash. Wallets such as Phantom add their own safety checks,
so `lib/txcheck.js` allows two additions that can't move tokens, SOL or authority: read-only
Lighthouse assertions, and compute budget settings with a priority fee of at most 50,000
lamports. Anything else is refused. Each one can be used
once and expires after 90 seconds. Preflight simulation is on, so a transaction that
would fail is rejected before the house pays its fee.

**7. Rate limits.** 120 API calls a minute per IP, 20 bets a minute per IP and per
wallet, 1 faucet claim a day per wallet, and 3 per IP. `TRUST_PROXY` is off by default,
so forged `X-Forwarded-For` headers are ignored. The Render blueprint sets it to `1`,
because Render's proxy is the one that sets that header. If you put Cloudflare's proxy
(orange cloud) in front of Render, the client IP changes. Keep DNS-only (grey cloud),
or adjust `TRUST_PROXY`.

**8. Optional human check.** Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (free
from Cloudflare) to require a Turnstile check before each faucet claim. That makes
bots hit the daily cap much more slowly.

**9. Alerts.** Set `ALERT_WEBHOOK_URL` to a Discord webhook. The server posts when the
SOL floor, a daily cap, or a failed payout is hit, at most once an hour per reason.

**10. Nicknames can't be used to impersonate or inject.** Setting one needs a message signed by
that wallet, with a single-use request that expires after 90 seconds. Names are plain ASCII,
unique by how they look (`B0b` and `Bob` clash), and staff-sounding names are reserved. The page
escapes them like any other outside text.

## What's tested

`npm test` covers the caps, reservations, restart persistence and SOL floor. These were
tried against the live devnet token and refused:

- minting with the hot key (refused by the chain after hardening)
- tampered, unsigned and replayed transactions
- five simultaneous faucet claims from one wallet (one accepted)
- forged IP headers, malformed bets and API floods
- bets past the daily payout limit, and any action below the SOL floor
- sports bets after kickoff, on both sides of one game, and over the per-game cap; a
  payout interrupted by a crash is logged, not paid twice; payouts plus fee always
  equal the pool (500 random pools)

## Operating checklist

- [ ] `npm run harden` after creating the token; move `.keys/cold.json` offline
- [ ] Only the hot key in `HOUSE_SECRET_KEY` on Render
- [ ] `ALERT_WEBHOOK_URL` set so you hear about pauses
- [ ] Turnstile keys set before you share the link widely
- [ ] Check `failed-payouts.jsonl` in the data disk if an alert mentions one
