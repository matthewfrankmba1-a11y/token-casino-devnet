// Browser side: connects a Solana wallet, asks the server to prepare each bet,
// has the wallet sign it, and shows results. Game outcomes come from the server.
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
  function log(game, net) {
    const d = new Date(), ul = $('#log');
    if (ul.querySelector('li span') && ul.children.length === 1 && !ul.dataset.used) ul.innerHTML = '';
    ul.dataset.used = 1;
    ul.insertAdjacentHTML('afterbegin', `<li><span>${esc(game)} · ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}</span><b class="${net > 0 ? 'up' : net < 0 ? 'dn' : ''}">${net > 0 ? '+' : ''}${fmt(net)}</b></li>`);
    while (ul.children.length > 40) ul.lastChild.remove();
  }
  function setBusy(b) {
    busy = b;
    // Deal stays locked while a blackjack hand is in progress.
    $$('.play').forEach((x) => (x.disabled = b || !me || (x.id === 'b-deal' && handId !== null)));
  }
  const b64ToBytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const bytesToB64 = (u) => { let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

  /** Prepares a bet on the server, has the wallet sign it, and submits it. */
  async function placeBet(payload, msgEl) {
    if (!me) { toast('Connect a wallet first'); return null; }
    msgEl.textContent = 'Check your wallet to approve the bet…';
    const prep = await api('/api/bet/prepare', { wallet: me, ...payload });
    const tx = solanaWeb3.Transaction.from(b64ToBytes(prep.tx));
    const signed = await provider.signTransaction(tx);
    msgEl.textContent = 'Bet sent. Waiting for devnet to confirm…';
    return api('/api/bet/submit', { id: prep.id, tx: bytesToB64(signed.serialize({ requireAllSignatures: false })) });
  }
  async function guard(fn, msgEl) {
    if (busy) return;
    setBusy(true);
    try { await fn(); }
    catch (e) { msgEl.textContent = /reject|cancel|denied/i.test(e.message) ? 'Bet cancelled in your wallet.' : e.message; }
    finally { setBusy(false); }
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
    refresh();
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
      let r = await api('/api/faucet/prepare', { wallet: me, turnstileToken });
      if (!r.done) {
        toast('Approve the claim in your wallet');
        const signed = await provider.signTransaction(solanaWeb3.Transaction.from(b64ToBytes(r.tx)));
        r = await api('/api/faucet/submit', { id: r.id, tx: bytesToB64(signed.serialize({ requireAllSignatures: false })) });
      }
      setBalance(r.balance); log('Faucet', r.amount); toast(`${fmt(r.amount)} ${cfg.symbol} sent to your wallet`); showTx('Faucet:', [r.signature]);
    } catch (e) { toast(/reject|cancel|denied/i.test(e.message) ? 'Claim cancelled in your wallet.' : e.message); }
    finally { $('#faucet').disabled = false; }
  });

  /* ---------- tabs and chips ---------- */
  function show() {
    const g = ['slots', 'blackjack', 'roulette'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'slots';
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
    setBalance(r.balance); log('Slots', net); showTx('Slots:', [r.betSignature, r.payoutSignature]);
  }, $('#s-msg')));

  /* ---------- blackjack ---------- */
  const cardH = (c) => (c ? `<div class="card ${'♥♦'.includes(c.s) ? 'r' : ''}"><b>${esc(c.r)}</b><span>${esc(c.s)}</span></div>` : '<div class="card back" aria-label="Face-down card"></div>');
  function paintHand(h) {
    $('#p-cards').innerHTML = h.player.map(cardH).join(''); $('#d-cards').innerHTML = h.dealer.map(cardH).join('');
    $('#p-val').textContent = h.playerValue; $('#d-val').textContent = h.dealerValue;
    $('#b-msg').textContent = h.done ? h.msg + (h.payout > h.bet ? ` +${fmt(h.payout - h.bet)} ${cfg.symbol}` : '') : h.msg;
    $('#b-hit').disabled = $('#b-stand').disabled = h.done; $('#b-deal').disabled = !h.done;
    if (h.done) { handId = null; setBalance(h.balance); log('Blackjack', h.payout - h.bet); }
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
      try { const h = await api('/api/blackjack/action', { id: handId, wallet: me, action }); paintHand(h); if (h.payoutSignature) showTx('Blackjack payout:', [null, h.payoutSignature]); }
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
    bets = {}; paintTable(); setBalance(r.balance); log('Roulette', r.payout - r.stake); showTx('Roulette:', [r.betSignature, r.payoutSignature]);
  }, $('#r-msg')));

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
    paintChips(); paintTable(); show(); setBusy(false);
    const p = findProvider();
    if (p?.isConnected || p?.publicKey) connectWallet(); // already trusted: reconnect quietly
  })();
})();
