// Browser side: connects a Solana wallet, asks the server to prepare each bet,
// has the wallet sign it, and shows results. Game outcomes come from the server, except
// coin flips, which are decided by ORAO's oracles on-chain.
(() => {
  const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const CHIPS = [5, 10, 25, 100, 500];
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n).toLocaleString();
  let cfg, provider, me = null, chip = 25, busy = false, handId = null;

  /* ---------- helpers ---------- */
  let tt;
  function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => el.classList.remove('on'), 3200); }
  async function api(path, body) {
    const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({ error: 'Bad response from server' }));
    if (!r.ok) throw new Error(j.error || 'Request failed');
    return j;
  }
  const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
  function showTx(label, sigs) {
    $('#tx').innerHTML = sigs.filter(Boolean).length
      ? label + ' ' + sigs.filter(Boolean).map((s, i) => `<a href="${explorer(esc(s))}" target="_blank" rel="noopener">${i ? 'payout' : 'bet'} transaction</a>`).join(' · ')
      : '';
  }
  function setBalance(b) { $('#bal').textContent = b == null ? '–' : fmt(b); }
  function setBusy(b) {
    busy = b;
    // Deal stays locked while a blackjack hand is in progress.
    $$('.play').forEach((x) => (x.disabled = b || !me || (x.id === 'b-deal' && handId !== null)));
  }
  const b64ToBytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const bytesToB64 = (u) => { let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

  /** Prepares a bet on the server, has the wallet sign it, and submits it. */
  async function placeBet(payload, msgEl, base = '/api/bet') {
    if (!me) { toast('Connect a wallet first'); return null; }
    msgEl.textContent = 'Check your wallet to approve the bet…';
    const prep = await api(base + '/prepare', { wallet: me, ...payload });
    const tx = solanaWeb3.Transaction.from(b64ToBytes(prep.tx));
    const signed = await provider.signTransaction(tx);
    msgEl.textContent = 'Bet sent. Waiting for devnet to confirm…';
    return api(base + '/submit', { id: prep.id, tx: bytesToB64(signed.serialize({ requireAllSignatures: false })) });
  }
  async function guard(fn, msgEl) {
    if (busy) return;
    setBusy(true);
    try { await fn(); }
    catch (e) { msgEl.textContent = /reject|cancel|denied/i.test(e.message) ? 'Bet cancelled in your wallet.' : e.message; }
    finally { setBusy(false); loadFeed(); }
  }

  /* ---------- wallet ---------- */
  const findProvider = () => window.phantom?.solana || window.solflare || window.backpack?.solana || window.solana;
  async function connectWallet() {
    provider = findProvider();
    if (!provider) { toast('No Solana wallet found. Install Phantom or Solflare and switch it to devnet.'); return; }
    try {
      const r = await provider.connect();
      me = (r?.publicKey || provider.publicKey).toString();
    } catch { toast('Wallet connection cancelled'); return; }
    $('#addr').textContent = me.slice(0, 4) + '…' + me.slice(-4);
    $('#connect').textContent = 'Connected'; $('#connect').disabled = true; $('#faucet').hidden = false;
    $('#s-msg').textContent = 'Pull the lever.';
    setBusy(false);
    refresh(); loadSports(); loadFeed();
  }
  async function refresh() { if (me) setBalance((await api('/api/balance/' + me)).balance); }
  $('#connect').addEventListener('click', connectWallet);
  /** Shows a Cloudflare Turnstile check when the server asks for one; resolves with its token. */
  let turnstileLoaded;
  function humanCheck() {
    if (!cfg.turnstileSiteKey) return Promise.resolve(undefined);
    turnstileLoaded ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.onload = ok; s.onerror = () => no(new Error('Could not load the human check.'));
      document.head.append(s);
    });
    return turnstileLoaded.then(() => new Promise((ok, no) => {
      const box = $('#captcha'); box.hidden = false; box.innerHTML = '';
      turnstile.render(box, {
        sitekey: cfg.turnstileSiteKey,
        callback: (t) => { box.hidden = true; ok(t); },
        'error-callback': () => { box.hidden = true; no(new Error('The human check failed. Please try again.')); },
      });
    }));
  }
  $('#faucet').addEventListener('click', async () => {
    $('#faucet').disabled = true;
    try {
      const turnstileToken = await humanCheck();
      toast('Sending your tokens…');
      const r = await api('/api/faucet', { wallet: me, turnstileToken });
      setBalance(r.balance); toast(`${fmt(r.amount)} ${cfg.symbol} sent to your wallet`); showTx('Faucet:', [r.signature]);
    } catch (e) { toast(e.message); }
    finally { $('#faucet').disabled = false; }
  });

  /* ---------- tabs and chips ---------- */
  function show() {
    const tabs = [...(cfg?.sports ? ['sports'] : []), 'slots', 'blackjack', 'roulette', ...(cfg?.coinflip ? ['coinflip'] : [])];
    const g = tabs.includes(location.hash.slice(1)) ? location.hash.slice(1) : tabs[0];
    $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', b.dataset.g === g));
    $$('.game').forEach((s) => (s.hidden = s.id !== 'g-' + g));
  }
  $('.tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) location.hash = b.dataset.g; });
  addEventListener('hashchange', show);
  function paintChips() { $('#chips').innerHTML = CHIPS.filter((v) => v <= cfg.maxBet).map((v) => `<button class="chip" data-v="${v}" aria-pressed="${v === chip}" aria-label="Bet ${v}">${v}</button>`).join(''); }
  $('#chips').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (b) { chip = +b.dataset.v; paintChips(); } });

  /* ---------- slots ---------- */
  const ART = {
    cherry: '<path d="M30 8C26 20 20 26 18 32M30 8C34 20 40 26 42 32" stroke="#2f7d32" stroke-width="3" fill="none"/><path d="M30 8l10-3-4 7z" fill="#3c9a40"/><circle cx="18" cy="40" r="11" fill="#c8202f"/><circle cx="42" cy="40" r="11" fill="#c8202f"/><circle cx="14" cy="36" r="3" fill="#fff" opacity=".55"/><circle cx="38" cy="36" r="3" fill="#fff" opacity=".55"/>',
    lemon: '<ellipse cx="30" cy="32" rx="21" ry="15" fill="#f3d23b" stroke="#c9a514" stroke-width="2"/><path d="M9 32l-4 0M51 32l4 0" stroke="#c9a514" stroke-width="4"/><ellipse cx="23" cy="26" rx="8" ry="3" fill="#fff" opacity=".55"/>',
    bell: '<path d="M30 9c-11 0-15 10-15 22l-6 9h42l-6-9c0-12-4-22-15-22z" fill="#e8b931" stroke="#a87d12" stroke-width="2"/><path d="M22 18c-3 4-4 9-4 14" stroke="#fff" stroke-width="3" opacity=".5" fill="none"/><circle cx="30" cy="46" r="5" fill="#a87d12"/>',
    bar: '<rect x="5" y="17" width="50" height="26" rx="4" fill="#151515"/><rect x="5" y="17" width="50" height="5" fill="#444"/><text x="30" y="37" text-anchor="middle" font-size="17" font-weight="800" fill="#f6f1e3" font-family="Outfit,sans-serif">BAR</text>',
    seven: '<text x="30" y="50" text-anchor="middle" font-size="52" font-family="Georgia,serif" font-weight="700" fill="#c8202f" stroke="#7a0f18" stroke-width="1.5">7</text>',
  };
  const svg = (k) => `<svg viewBox="0 0 60 60" aria-label="${k}" role="img">${ART[k]}</svg>`;
  const reels = $$('.reel');
  $('#s-spin').addEventListener('click', () => guard(async () => {
    const msg = $('#s-msg');
    let iv;
    const spinUntil = () => { if (calm) return; reels.forEach((r) => r.classList.add('spin')); const ks = Object.keys(ART); iv = setInterval(() => reels.forEach((el) => (el.innerHTML = svg(ks[Math.floor(Math.random() * ks.length)]))), 70); };
    const r = await placeBet({ game: 'slots', amount: chip }, msg);
    if (!r) return;
    spinUntil();
    await new Promise((ok) => setTimeout(ok, calm ? 0 : 700));
    clearInterval(iv); reels.forEach((el, i) => { el.classList.remove('spin'); el.innerHTML = svg(r.reels[i]); });
    const net = r.payout - r.stake;
    msg.textContent = r.payout > r.stake ? `Winner: ${fmt(r.payout)} ${cfg.symbol}!` : r.payout === r.stake ? 'Two cherries: bet returned.' : 'No luck. Try again.';
    setBalance(r.balance); showTx('Slots:', [r.betSignature, r.payoutSignature]);
  }, $('#s-msg')));

  /* ---------- blackjack ---------- */
  const cardH = (c) => (c ? `<div class="card ${'♥♦'.includes(c.s) ? 'r' : ''}"><b>${esc(c.r)}</b><span>${esc(c.s)}</span></div>` : '<div class="card back" aria-label="Face-down card"></div>');
  function paintHand(h) {
    $('#p-cards').innerHTML = h.player.map(cardH).join(''); $('#d-cards').innerHTML = h.dealer.map(cardH).join('');
    $('#p-val').textContent = h.playerValue; $('#d-val').textContent = h.dealerValue;
    $('#b-msg').textContent = h.done ? h.msg + (h.payout > h.bet ? ` +${fmt(h.payout - h.bet)} ${cfg.symbol}` : '') : h.msg;
    $('#b-hit').disabled = $('#b-stand').disabled = h.done; $('#b-deal').disabled = !h.done;
    if (h.done) { handId = null; setBalance(h.balance); }
    $('#b-deal').disabled = !h.done || busy;
  }
  $('#b-deal').addEventListener('click', () => guard(async () => {
    const h = await placeBet({ game: 'blackjack', amount: chip }, $('#b-msg'));
    if (!h) return;
    handId = h.done ? null : h.id; showTx('Blackjack:', [h.betSignature, h.payoutSignature]); paintHand(h);
  }, $('#b-msg')));
  for (const action of ['hit', 'stand']) {
    $('#b-' + action).addEventListener('click', async () => {
      if (!handId) return;
      $('#b-hit').disabled = $('#b-stand').disabled = true;
      try { const h = await api('/api/blackjack/action', { id: handId, wallet: me, action }); paintHand(h); loadFeed(); if (h.payoutSignature) showTx('Blackjack payout:', [null, h.payoutSignature]); }
      catch (e) { $('#b-msg').textContent = e.message; }
    });
  }

  /* ---------- roulette ---------- */
  const REDS = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
  const col = (n) => (n === 0 ? 'c-g' : REDS.includes(n) ? 'c-r' : 'c-b');
  const OUT = [['d1', '1st 12', 'w'], ['d2', '2nd 12', 'w'], ['d3', '3rd 12', 'w'], ['low', '1–18', 'h'], ['even', 'Even', 'h'], ['red', 'Red', 'h c-r'], ['black', 'Black', 'h c-b'], ['odd', 'Odd', 'h'], ['high', '19–36', 'h']];
  let bets = {};
  const hist = [];
  const total = () => Object.values(bets).reduce((a, b) => a + b, 0);
  function paintTable() {
    const em = (k) => (bets[k] ? `<em>${bets[k]}</em>` : '');
    let h = `<button class="z c-g" data-k="n0">0${em('n0')}</button>`;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 12; c++) { const n = 3 * c + (3 - r); h += `<button class="${col(n)}" data-k="n${n}" style="grid-row:${r + 1};grid-column:${c + 2}">${n}${em('n' + n)}</button>`; }
    OUT.forEach(([k, t, c], i) => { h += `<button class="${c}" data-k="${k}" style="grid-row:${i < 3 ? 4 : 5};grid-column:${i < 3 ? 2 + 4 * i : 2 + 2 * (i - 3)}/span ${i < 3 ? 4 : 2}">${t}${em(k)}</button>`; });
    $('#layout').innerHTML = h;
    $('#r-total').textContent = total() ? `On the table: ${fmt(total())} ${cfg.symbol} (max ${fmt(cfg.maxBet)})` : '';
    $('#r-hist').innerHTML = hist.map((n) => `<span class="${col(n)}">${n}</span>`).join('');
  }
  $('#layout').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || busy) return;
    if (total() + chip > cfg.maxBet) { toast(`Table limit is ${fmt(cfg.maxBet)} ${cfg.symbol} per spin`); return; }
    bets[b.dataset.k] = (bets[b.dataset.k] || 0) + chip; paintTable();
  });
  $('#r-clear').addEventListener('click', () => { if (!busy) { bets = {}; paintTable(); } });
  $('#r-spin').addEventListener('click', () => guard(async () => {
    if (!total()) { $('#r-msg').textContent = 'Place a chip first.'; return; }
    const r = await placeBet({ game: 'roulette', bets }, $('#r-msg'));
    if (!r) return;
    const ball = $('#ball');
    if (!calm) for (let i = 0; i < 16; i++) { const k = Math.floor(Math.random() * 37); ball.textContent = k; ball.className = 'ball ' + col(k); await new Promise((ok) => setTimeout(ok, 60)); }
    ball.textContent = r.number; ball.className = 'ball ' + col(r.number);
    hist.unshift(r.number); hist.splice(12);
    $('#r-msg').textContent = `${r.number} ${r.number === 0 ? 'green' : REDS.includes(r.number) ? 'red' : 'black'}. ` + (r.payout ? `You collect ${fmt(r.payout)} ${cfg.symbol}.` : 'House takes it.');
    bets = {}; paintTable(); setBalance(r.balance); showTx('Roulette:', [r.betSignature, r.payoutSignature]);
  }, $('#r-msg')));

  /* ---------- coin flip ---------- */
  const NAME = { heads: 'Heads', tails: 'Tails' };
  const coin = $('#c-coin');
  let pick = 'heads';
  const showCoin = (s) => { coin.dataset.side = s; coin.textContent = NAME[s]; };
  $('#c-pick').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || busy) return;
    pick = b.dataset.side; showCoin(pick);
    $$('#c-pick button').forEach((x) => x.setAttribute('aria-pressed', x === b));
  });
  /** Waits for the oracles. A failed check is retried: the bet is on-chain and settles without us. */
  async function flipResult(f) {
    for (let i = 0; i < 60 && ['sending', 'waiting', 'paying'].includes(f.state); i++) {
      await new Promise((ok) => setTimeout(ok, 1500));
      f = await api('/api/coinflip/' + encodeURIComponent(f.id)).catch(() => f);
      if (f.state === 'paying') coin.classList.remove('spin');
    }
    return f;
  }
  $('#c-flip').addEventListener('click', () => guard(async () => {
    const msg = $('#c-msg');
    try {
      let f = await placeBet({ game: 'coinflip', amount: chip, side: pick }, msg);
      if (!f) return;
      coin.classList.add('spin');
      msg.textContent = 'Your bet is locked in. Waiting for the oracles…';
      f = await flipResult(f);
      if (f.result) showCoin(f.result);
      const won = f.result === f.side;
      if (f.state === 'cancelled') { msg.textContent = "Your bet didn't reach the network, so nothing was taken. Try again."; return; }
      if (f.refunded) msg.textContent = `The oracles didn't answer, so your ${fmt(f.stake)} ${cfg.symbol} is refunded.`;
      else if (!f.result) msg.textContent = 'The oracles are taking longer than usual. Your bet is safe: it pays out, or is refunded, on its own.';
      else msg.textContent = `${NAME[f.result]}. ` + (won ? `You win ${fmt(f.payout)} ${cfg.symbol}!` : 'House takes it.');
      if (f.state === 'failed') msg.textContent += ' The payout was delayed and has been logged for the operator.';
      $('#c-proof').innerHTML = `Check this flip: <a href="${explorer(esc(f.betSignature))}" target="_blank" rel="noopener">your bet and pick</a> · <a href="https://explorer.solana.com/address/${esc(f.request)}?cluster=devnet" target="_blank" rel="noopener">the oracles' random number</a>`;
      if (f.balance != null) setBalance(f.balance);
      showTx('Coin flip:', [f.betSignature, f.payoutSignature]);
    } finally { coin.classList.remove('spin'); }
  }, $('#c-msg')));

  /* ---------- sports pools ---------- */
  // Everything shown here (team and league names) comes from a third-party feed, so it
  // is always escaped before it reaches the page.
  let games = [], league = 'All', sportsBusy = false;
  const SIDE = { home: 'home', away: 'away', draw: 'Draw' };
  const leagueGroup = (g) => (g.sport === 'Soccer' ? 'Soccer' : g.league);
  const when = (t) => {
    const d = new Date(t), today = new Date().toDateString() === d.toDateString();
    return (today ? 'Today ' : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ') + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };
  function sideLabel(g, s) { return s === 'draw' ? 'Draw' : s === 'home' ? g.home : g.away; }
  function status(g) {
    if (g.state === 'done' || g.state === 'paying') return '<span>Final</span>';
    if (g.open) return `<span class="open">Open · locks at kickoff</span>`;
    if (g.status === 'live') return '<span class="live">In play · betting closed</span>';
    if (g.status === 'final') return '<span>Final · settling</span>';
    if (g.status === 'void') return '<span>Called off · refunding</span>';
    return '<span>Closed</span>';
  }
  function matchHtml(g) {
    const total = Object.values(g.totals).reduce((a, b) => a + b, 0);
    const mine = g.mine.reduce((a, b) => a + b.amount, 0), mySide = g.mine[0]?.side;
    const order = g.sides.includes('draw') ? ['home', 'draw', 'away'] : ['away', 'home'];
    const scoreOf = (s) => (s === 'home' ? g.homeScore : s === 'away' ? g.awayScore : null);
    const showScore = g.homeScore != null && g.awayScore != null && !g.open;
    const sides = order.map((s) => {
      const r = g.odds[s];
      const cls = ['side-btn', mySide === s ? 'mine' : '', g.result?.winner === s ? 'won' : ''].join(' ');
      const ret = showScore && s !== 'draw' ? `<span class="sc">${fmt(scoreOf(s))}</span>` : `<span class="ret">${r ? r.toFixed(2) + '×' : '–'}</span>`;
      return `<button class="${cls}" data-game="${esc(g.id)}" data-side="${s}" ${g.open && !sportsBusy && (!mySide || mySide === s) ? '' : 'disabled'} aria-label="Back ${esc(sideLabel(g, s))}">
        <span class="team">${esc(sideLabel(g, s))}</span>${ret}
        <small>${fmt(g.totals[s])} ${esc(cfg.symbol)} in pool${s === 'home' ? ' · home' : ''}</small></button>`;
    }).join('');
    let foot = total ? `${fmt(total)} ${esc(cfg.symbol)} pooled by ${g.bettors} ${g.bettors === 1 ? 'player' : 'players'}` : 'No bets yet. Be the first.';
    if (mine) foot += ` · <b>Your bet: ${fmt(mine)} on ${esc(sideLabel(g, mySide))}</b>`;
    if (g.result) {
      const res = g.result.kind === 'refund' ? `Refunded${g.result.note ? ' (' + esc(g.result.note) + ')' : g.result.winner ? ' (one-sided pool)' : ''}` : `${esc(sideLabel(g, g.result.winner))} won`;
      foot = res + ' · ' + foot;
    }
    if (g.myPayout) foot += g.myPayout.status === 'paid'
      ? ` · <b class="up">Paid ${fmt(g.myPayout.amount)}</b> <a href="${explorer(esc(g.myPayout.sig))}" target="_blank" rel="noopener">view</a>`
      : ` · <b>${fmt(g.myPayout.amount)} ${g.myPayout.status === 'failed' ? 'payout delayed, logged for the operator' : 'paying…'}</b>`;
    return `<article class="match"><header><span>${esc(g.league)} · ${when(g.start)}</span>${status(g)}</header><div class="sides">${sides}</div><p class="foot">${foot}</p></article>`;
  }
  function paintSports() {
    const groups = ['All', ...new Set(games.map(leagueGroup))];
    if (!groups.includes(league)) league = 'All';
    $('#sp-leagues').innerHTML = groups.length > 2 ? groups.map((l) => `<button data-l="${esc(l)}" aria-pressed="${l === league}">${esc(l)}</button>`).join('') : '';
    const list = games.filter((g) => league === 'All' || leagueGroup(g) === league);
    $('#sp-games').innerHTML = list.length ? list.map(matchHtml).join('') : `<p class="empty">No games on the board right now. New games are added through the day.</p>`;
  }
  async function loadSports() {
    if (!cfg?.sports) return;
    try { games = (await api('/api/sports' + (me ? '?wallet=' + encodeURIComponent(me) : ''))).games; paintSports(); }
    catch (e) { $('#sp-games').innerHTML = `<p class="empty">${esc(e.message)}</p>`; }
  }
  $('#sp-leagues').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { league = b.dataset.l; paintSports(); } });
  $('#sp-games').addEventListener('click', async (e) => {
    const b = e.target.closest('.side-btn');
    if (!b || sportsBusy) return;
    if (!me) { toast('Connect a wallet first'); return; }
    const g = games.find((x) => x.id === b.dataset.game);
    const amount = Math.min(chip, cfg.sports.maxBet);
    sportsBusy = true; paintSports();
    const msg = $('#sp-msg');
    try {
      const r = await placeBet({ game: g.id, side: b.dataset.side, amount }, msg, '/api/sports');
      if (r) {
        msg.textContent = `You put ${fmt(amount)} ${cfg.symbol} on ${sideLabel(g, b.dataset.side)}. Paid out automatically after the final whistle.`;
        setBalance(r.balance); showTx('Sports:', [r.signature]);
        games = games.map((x) => (x.id === r.game.id ? r.game : x));
      }
    } catch (err) { msg.textContent = /reject|cancel|denied/i.test(err.message) ? 'Bet cancelled in your wallet.' : err.message; }
    finally { sportsBusy = false; paintSports(); loadFeed(); }
  });
  setInterval(() => { if (cfg?.sports && !document.hidden && !$('#g-sports').hidden && !sportsBusy) loadSports(); }, 30_000);

  /* ---------- recent bets ---------- */
  // Everyone's bets. Nicknames and team names are other people's text, so they are escaped.
  const GAME = { sports: 'Sports', slots: 'Slots', blackjack: 'Blackjack', roulette: 'Roulette', coinflip: 'Coin flip' };
  const ago = (t) => {
    const s = Math.max(0, (Date.now() - t) / 1000);
    return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
  };
  const shortAddr = () => me.slice(0, 4) + '…' + me.slice(-4);
  function betHtml(b) {
    const live = b.payout === null, net = b.payout - b.stake;
    const right = live ? `<b class="live">Live</b>`
      : b.refunded ? '<b>Refunded</b>'
      : `<b class="${net > 0 ? 'up' : net < 0 ? 'dn' : ''}">${net > 0 ? '+' : ''}${fmt(net)}</b>`;
    return `<li class="${b.mine ? 'mine' : ''}"><span><span class="who" title="Wallet ${esc(b.wallet)}">${esc(b.nickname || b.wallet)}${b.mine ? ' (you)' : ''}</span>${esc(GAME[b.game] || b.game)}${b.pick ? ' · ' + esc(b.pick) : ''} · ${ago(b.at)}</span><span class="amt">${right}<small>bet ${fmt(b.stake)}</small></span></li>`;
  }
  let feedSeq = 0;
  async function loadFeed() {
    const seq = ++feedSeq, asked = me;
    let f;
    try { f = await api('/api/feed' + (me ? '?wallet=' + encodeURIComponent(me) : '')); } catch { return; } // keep the last list; the next poll retries
    // A newer request, or a bet whose result is still being revealed, makes this one stale.
    if (seq !== feedSeq || asked !== me || busy) return;
    const live = f.bets.filter((b) => b.payout === null).length;
    $('#live-count').textContent = live ? `${live} live` : '';
    $('#log').innerHTML = f.bets.length ? f.bets.map(betHtml).join('') : '<li><span>No bets yet.</span></li>';
    if (me) paintNick(f.nickname);
  }
  setInterval(() => { if (cfg && !document.hidden && !busy) loadFeed(); }, 5_000);
  document.addEventListener('visibilitychange', () => { if (cfg && !document.hidden && !busy) loadFeed(); });

  /* ---------- nickname ---------- */
  function paintNick(name) {
    $('#nick').hidden = false;
    $('#nick-name').textContent = name || shortAddr();
    $('#nick-edit').textContent = name ? 'Change' : 'Set nickname';
    $('#addr').textContent = name || shortAddr();
  }
  function editNick(on) { $('#nick-form').hidden = !on; $('#nick-view').hidden = on; $('#nick-msg').textContent = ''; if (on) $('#nick-input').focus(); }
  $('#nick-edit').addEventListener('click', () => editNick(true));
  $('#nick-cancel').addEventListener('click', () => editNick(false));
  $('#nick-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('#nick-msg'), save = $('#nick-form .go');
    save.disabled = true;
    try {
      if (!provider.signMessage) throw new Error("This wallet can't sign messages, which is how we check the wallet is yours.");
      const prep = await api('/api/nickname/prepare', { wallet: me, nickname: $('#nick-input').value });
      msg.textContent = 'Check your wallet and approve the message. It is free and moves nothing.';
      const signed = await provider.signMessage(new TextEncoder().encode(prep.message), 'utf8');
      const r = await api('/api/nickname/submit', { id: prep.id, signature: bytesToB64(signed.signature || signed) });
      editNick(false); paintNick(r.nickname); toast(`You're playing as ${r.nickname}`); loadFeed();
    } catch (err) { msg.textContent = /reject|cancel|denied/i.test(err.message) ? 'Nickname not changed: cancelled in your wallet.' : err.message; }
    finally { save.disabled = false; }
  });

  /* ---------- boot ---------- */
  (async () => {
    try { cfg = await api('/api/config'); }
    catch (e) { $('#s-msg').textContent = 'Server not ready: ' + e.message; return; }
    $('#mint-link').href = `https://explorer.solana.com/address/${encodeURIComponent(cfg.mint)}?cluster=devnet`;
    $$('.sym').forEach((e) => (e.textContent = cfg.symbol));
    const S = cfg.slots, T = S.reduce((a, s) => a + s.w, 0), ch = S[0].w / T;
    $('#rtp').textContent = 'Return to player ' + ((S.reduce((a, s) => a + (s.w / T) ** 3 * s.p, 0) + 3 * ch * ch * (1 - ch)) * 100).toFixed(1) + '%';
    $('#pay').innerHTML = S.slice().reverse().map((s) => `<li>${svg(s.k)}${svg(s.k)}${svg(s.k)}<b>${s.p}×</b></li>`).join('') + `<li>Any two ${svg('cherry')}<b>1×</b></li>`;
    reels.forEach((el) => (el.innerHTML = svg('seven')));
    if (cfg.sports) {
      $('#sp-sub').textContent = `Players bet against players. Winners split the losing side, minus a ${cfg.sports.feeBps / 100}% fee.` + (cfg.sports.demo ? ' Demo games.' : '');
      loadSports();
    } else { $('[data-g=sports]').remove(); $('#g-sports').remove(); }
    if (!cfg.coinflip) { $('[data-g=coinflip]').remove(); $('#g-coinflip').remove(); }
    paintChips(); paintTable(); show(); setBusy(false); loadFeed();
    const p = findProvider();
    if (p?.isConnected || p?.publicKey) connectWallet(); // already trusted: reconnect quietly
  })();
})();
