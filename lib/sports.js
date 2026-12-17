// Game schedules and final scores for the sportsbook.
//
// Two providers:
//   thesportsdb  real games from TheSportsDB (free key "123" works; set SPORTSDB_KEY for a paid one)
//   demo         made-up games that start and finish within minutes, for local testing
//
// Every provider returns games in one shape:
//   { id, league, sport, home, away, start (ms), status, homeScore, awayScore }
// where status is 'scheduled', 'live', 'final' or 'void' (postponed, cancelled, abandoned).
import { randomInt } from 'node:crypto';

export const LEAGUES = [
  { id: '4391', name: 'NFL', sport: 'American Football' },
  { id: '4387', name: 'NBA', sport: 'Basketball' },
  { id: '4424', name: 'MLB', sport: 'Baseball' },
  { id: '4380', name: 'NHL', sport: 'Ice Hockey' },
  { id: '4328', name: 'Premier League', sport: 'Soccer' },
  { id: '4480', name: 'Champions League', sport: 'Soccer' },
  { id: '4346', name: 'MLS', sport: 'Soccer' },
];

const FINAL = new Set(['match finished', 'ft', 'aet', 'aot', 'ap', 'pen', 'ft_pen', 'final', 'after over time', 'after extra time', 'after penalties', 'finished']);
const VOID = new Set(['postponed', 'pst', 'cancelled', 'canceled', 'canc', 'abandoned', 'abd', 'awarded', 'awd', 'interrupted', 'int', 'suspended', 'susp']);
const NOT_STARTED = new Set(['', 'ns', 'not started', 'tbd', 'time to be defined', 'scheduled']);

const score = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** TheSportsDB event -> our shape. Exported for tests. */
export function normalizeSportsDb(e, now = Date.now()) {
  // strTimestamp is UTC without a zone ("2026-12-17T01:15:00"); older rows only have date + time.
  const stamp = e.strTimestamp || (e.dateEvent && `${e.dateEvent}T${e.strTime || '00:00:00'}`);
  let start = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(stamp || '') ? stamp : `${stamp}Z`);
  if (!Number.isFinite(start)) start = NaN;
  const raw = String(e.strStatus || '').trim().toLowerCase();
  const homeScore = score(e.intHomeScore), awayScore = score(e.intAwayScore);
  let status;
  if (String(e.strPostponed || '').toLowerCase() === 'yes' || VOID.has(raw)) status = 'void';
  else if (FINAL.has(raw) && homeScore !== null && awayScore !== null) status = 'final';
  else if (NOT_STARTED.has(raw)) status = now < start ? 'scheduled' : 'live';
  else status = 'live';
  const league = LEAGUES.find((l) => l.id === String(e.idLeague));
  return {
    id: `tsdb:${e.idEvent}`,
    league: league?.name || e.strLeague || 'Other',
    sport: league?.sport || e.strSport || 'Other',
    home: String(e.strHomeTeam || 'Home').slice(0, 60),
    away: String(e.strAwayTeam || 'Away').slice(0, 60),
    start, status, homeScore, awayScore,
  };
}

export class SportsDbProvider {
  constructor({ key = '123', leagues = LEAGUES, fetchImpl = fetch, gapMs = 4000, retryMs = 30_000 } = {}) {
    this.base = `https://www.thesportsdb.com/api/v1/json/${encodeURIComponent(key)}`;
    this.leagues = leagues; this.fetch = fetchImpl;
    this.gapMs = gapMs; this.retryMs = retryMs; this.last = 0;
  }
  async get(pathAndQuery, retried = false) {
    // The free key is rate-limited (HTTP 429 when pushed): space requests out, and wait
    // and try once more when it says slow down.
    const wait = this.last + this.gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    const r = await this.fetch(`${this.base}/${pathAndQuery}`, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 429 && !retried) { await new Promise((ok) => setTimeout(ok, this.retryMs)); return this.get(pathAndQuery, true); }
    if (!r.ok) throw new Error(`TheSportsDB ${r.status} for ${pathAndQuery.split('?')[0]}`);
    const body = await r.json().catch(() => ({}));
    return Array.isArray(body.events) ? body.events : [];
  }
  /** Games on the given UTC days, across every league. A league that fails is skipped. */
  async schedule(days) {
    const out = [];
    for (const d of days) for (const l of this.leagues) {
      try { out.push(...(await this.get(`eventsday.php?d=${d}&l=${l.id}`)).map((e) => normalizeSportsDb(e))); }
      catch (e) { console.warn('[sports]', e.message); }
    }
    return out.filter((g) => Number.isFinite(g.start));
  }
  async lookup(id) {
    const raw = String(id).replace(/^tsdb:/, '');
    if (!/^\d+$/.test(raw)) return null;
    const [e] = await this.get(`lookupevent.php?id=${raw}`);
    return e ? normalizeSportsDb(e) : null;
  }
}

/**
 * Made-up games for testing the whole flow without a data feed. A new game opens every
 * few minutes, takes bets until it starts, then finishes `lengthMs` later with a random score.
 */
export class DemoProvider {
  constructor({ everyMs = 5 * 60_000, leadMs = 4 * 60_000, lengthMs = 2 * 60_000 } = {}) {
    Object.assign(this, { everyMs, leadMs, lengthMs });
    this.teams = {
      NBA: ['Harbor Hawks', 'Desert Suns', 'River Kings', 'Metro Lights'],
      NFL: ['Iron Bears', 'Coast Gulls', 'Prairie Dogs', 'Bay Rockets'],
      'Premier League': ['Northbridge FC', 'Eastwick United', 'Kingsport City', 'Ashford Rovers'],
      NHL: ['Glacier Wolves', 'Lake Comets', 'Pine Lumberjacks', 'Bridge Blades'],
      MLB: ['Valley Miners', 'Canyon Owls', 'Harbor Pilots', 'Summit Goats'],
    };
    this.results = new Map();
  }
  slot(t) { return Math.floor(t / this.everyMs); }
  game(n, now = Date.now()) {
    const leagues = Object.keys(this.teams);
    const name = leagues[n % leagues.length];
    const l = LEAGUES.find((x) => x.name === name);
    const t = this.teams[name], i = n % t.length;
    const start = n * this.everyMs + this.leadMs;
    const g = { id: `demo:${n}`, league: name, sport: l.sport, home: t[i], away: t[(i + 1) % t.length], start, status: 'scheduled', homeScore: null, awayScore: null };
    if (now >= start + this.lengthMs) {
      if (!this.results.has(n)) this.results.set(n, [randomInt(0, l.sport === 'Basketball' ? 130 : 6), randomInt(0, l.sport === 'Basketball' ? 130 : 6)]);
      const [h, a] = this.results.get(n);
      Object.assign(g, { status: 'final', homeScore: h, awayScore: a });
    } else if (now >= start) g.status = 'live';
    return g;
  }
  async schedule() {
    const now = Date.now(), s = this.slot(now);
    return [0, 1, 2, 3].map((k) => this.game(s + k, now));
  }
  async lookup(id) {
    const n = Number(String(id).replace(/^demo:/, ''));
    return Number.isSafeInteger(n) ? this.game(n) : null;
  }
}

/** Winning side for a final game, or null when it can't be decided (ends level outside soccer). */
export function winnerOf(g) {
  if (g.status !== 'final') return null;
  if (g.homeScore > g.awayScore) return 'home';
  if (g.awayScore > g.homeScore) return 'away';
  return g.sport === 'Soccer' ? 'draw' : null;
}
