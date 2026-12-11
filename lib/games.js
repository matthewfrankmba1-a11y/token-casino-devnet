// Game rules. Outcomes are decided here, on the server, with Node's CSPRNG,
// so a player can't change them from the browser.
import { randomInt } from 'node:crypto';

/* ---------- slots ---------- */
export const SYMBOLS = [
  { k: 'cherry', w: 8, p: 5 },
  { k: 'lemon', w: 6, p: 10 },
  { k: 'bell', w: 4, p: 20 },
  { k: 'bar', w: 3, p: 40 },
  { k: 'seven', w: 1, p: 100 },
];
const TOTAL_W = SYMBOLS.reduce((a, s) => a + s.w, 0);
function pickSymbol() {
  let r = randomInt(TOTAL_W);
  for (const s of SYMBOLS) { if (r < s.w) return s; r -= s.w; }
}
/** Returns { reels, payout } where payout includes the returned stake. */
export function spinSlots(bet) {
  const res = [pickSymbol(), pickSymbol(), pickSymbol()];
  let payout = 0;
  if (res[0].k === res[1].k && res[1].k === res[2].k) payout = bet * res[0].p;
  else if (res.filter((s) => s.k === 'cherry').length === 2) payout = bet;
  return { reels: res.map((s) => s.k), payout };
}
export const SLOTS_MAX_MULTIPLIER = 100;

/* ---------- roulette (European, single zero) ---------- */
export const REDS = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
const OUTSIDE = {
  red: (n) => REDS.includes(n), black: (n) => !REDS.includes(n),
  odd: (n) => n % 2 === 1, even: (n) => n % 2 === 0,
  low: (n) => n <= 18, high: (n) => n >= 19,
  d1: (n) => n <= 12, d2: (n) => n > 12 && n <= 24, d3: (n) => n > 24,
};
export function validRouletteKey(k) {
  if (Object.hasOwn(OUTSIDE, k)) return true;
  const m = /^n(\d{1,2})$/.exec(k);
  return !!m && +m[1] <= 36;
}
const multiplier = (k) => (k[0] === 'n' ? 36 : k[0] === 'd' ? 3 : 2);
export function rouletteMaxPayout(bets) {
  return Object.entries(bets).reduce((a, [k, v]) => a + v * multiplier(k), 0);
}
export function spinRoulette(bets) {
  const n = randomInt(37);
  let payout = 0;
  for (const [k, a] of Object.entries(bets)) {
    const hit = k[0] === 'n' ? +k.slice(1) === n : n > 0 && OUTSIDE[k](n);
    if (hit) payout += a * multiplier(k);
  }
  return { number: n, payout };
}

/* ---------- blackjack (six decks, dealer stands on all 17s, 3:2) ---------- */
function freshShoe() {
  const shoe = [];
  for (let d = 0; d < 6; d++) for (const s of '♠♥♦♣') for (const r of ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']) shoe.push({ r, s });
  for (let i = shoe.length - 1; i > 0; i--) { const j = randomInt(i + 1); [shoe[i], shoe[j]] = [shoe[j], shoe[i]]; }
  return shoe;
}
export function handValue(h) {
  let t = 0, a = 0;
  for (const c of h) { if (c.r === 'A') { a++; t += 11; } else t += isNaN(c.r) ? 10 : +c.r; }
  while (t > 21 && a) { t -= 10; a--; }
  return t;
}
export function startBlackjack(bet) {
  const shoe = freshShoe();
  const hand = { shoe, bet, p: [shoe.pop(), shoe.pop()], d: [shoe.pop(), shoe.pop()], done: false };
  if (handValue(hand.p) === 21 || handValue(hand.d) === 21) settleBlackjack(hand);
  return hand;
}
export function hit(hand) {
  hand.p.push(hand.shoe.pop());
  const v = handValue(hand.p);
  if (v > 21) settleBlackjack(hand);
  else if (v === 21) stand(hand);
}
export function stand(hand) {
  while (handValue(hand.d) < 17) hand.d.push(hand.shoe.pop());
  settleBlackjack(hand);
}
function settleBlackjack(h) {
  const pv = handValue(h.p), dv = handValue(h.d);
  const pbj = pv === 21 && h.p.length === 2, dbj = dv === 21 && h.d.length === 2;
  let payout = 0, msg;
  if (pbj && dbj) { payout = h.bet; msg = 'Both blackjack: push.'; }
  else if (pbj) { payout = h.bet * 2.5; msg = 'Blackjack! Paid 3 to 2.'; }
  else if (dbj) msg = 'Dealer blackjack.';
  else if (pv > 21) msg = 'Bust.';
  else if (dv > 21) { payout = h.bet * 2; msg = 'Dealer busts. You win!'; }
  else if (pv > dv) { payout = h.bet * 2; msg = 'You win!'; }
  else if (pv === dv) { payout = h.bet; msg = 'Push.'; }
  else msg = 'Dealer wins.';
  Object.assign(h, { done: true, payout: Math.floor(payout), msg });
}
/** What the player may see: the dealer's hole card stays hidden until the hand ends. */
export function publicHand(h) {
  return {
    player: h.p, playerValue: handValue(h.p),
    dealer: h.done ? h.d : [h.d[0], null],
    dealerValue: h.done ? handValue(h.d) : handValue([h.d[0]]),
    done: h.done, payout: h.payout ?? 0, msg: h.msg ?? 'Hit or stand?', bet: h.bet,
  };
}
export const BLACKJACK_MAX_MULTIPLIER = 2.5;
