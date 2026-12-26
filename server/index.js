const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 3030;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Test knobs and limits that may need tuning without a deploy of new code
const envNumber = (name, fallback) => (Number.isFinite(Number(process.env[name])) && process.env[name] !== '' ? Number(process.env[name]) : fallback);

// A malformed message or a bug in one handler must not take every room down with the process. The
// handlers check their own input; this is only the last line, so the cause shows up in Render's log.
process.on('uncaughtException', (err) => console.error('uncaughtException:', (err && err.stack) || err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', (err && err.stack) || err));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

const app = express();
// Render sits behind one proxy: req.ip is then the client's address for the rate limits. If a CDN or
// another proxy is ever put in front, TRUST_PROXY says how many hops to trust ('false' trusts none).
function trustProxySetting() {
  const v = (process.env.TRUST_PROXY || '').trim();
  if (!v) return 1;
  if (/^\d+$/.test(v)) return Number(v);
  if (v === 'false') return false;
  return v;
}
app.set('trust proxy', trustProxySetting());
app.disable('x-powered-by');
app.use(cors());

// Baseline browser protections for the site; it loads nothing from elsewhere except Google Fonts
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    // The camera only on the page that streams, where it can go over the picture
    'Permissions-Policy': req.path === '/transmitir' ?'camera=(self), microphone=(), geolocation=()' : 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self' wss: https://rtc.live.cloudflare.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ')
  });
  next();
});

// Small per-IP limiter for the routes that write or allocate. In memory: resets on restart, which is fine.
function rateLimit(max, windowMs) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    if (n > max) return res.status(429).json({ error: 'muitas requisicoes, tente de novo em instantes' });
    next();
  };
}

// A count per window: per socket for the chatty events, and for everyone together on what gets written to
// the database (the free plan holds names, bans and usage too, so anonymous rows must never fill it)
function allowance(max, windowMs) {
  let start = 0, n = 0;
  return () => {
    const now = Date.now();
    if (now - start > windowMs) { start = now; n = 0; }
    return ++n <= max;
  };
}

// Express 4 doesn't catch a rejected async handler: this hands the error to the handler at the end
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Room ids come from links people paste; anything else is refused before it touches the room map
const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// The Socket.IO room of a FrogShare room. Each socket is also in a Socket.IO room named after its own id,
// which is how private messages reach it; a FrogShare room id could take that same shape, so the two
// never share a name.
const R = (roomId) => 'room:' + roomId;
// SDP bodies for the SFU routes run to several KB
app.use(express.json({ limit: '64kb' }));
const server = http.createServer(app);
// Offers and answers are a few KB; nothing a client sends needs more than this
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e5 });

const rooms = new Map();
// A guard for the process's memory: links people make up can create rooms, one per id
const MAX_ROOMS = envNumber('MAX_ROOMS', 20000);

// ======== Room page with its own link preview ========
// Discord and WhatsApp show the page's og: tags when a link is pasted. With the streamer's name, the
// game and whether they're live, "Igor está ao vivo, jogando Deadlock" says more than a generic card.
// /s/<id> is the short form of /room.html?room=<id>, the link the app now hands out.
const ROOM_HTML = fs.readFileSync(path.join(__dirname, 'public', 'room.html'), 'utf8');
const escHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function roomPreview(roomId) {
  const room = roomId && rooms.get(roomId);
  if (!room) return null;
  const live = hostsList(room).filter(h => !h.paused);
  const owner = room.hostName || hostsList(room)[0]?.name;
  if (!owner && !live.length) return null;
  const names = live.length ? live.map(h => h.name) : [owner];
  const who = names.length > 1 ? names.slice(0, -1).join(', ') + ' e ' + names[names.length - 1] : names[0];
  const game = live.find(h => h.game)?.game;
  const watching = room.viewers.size;
  if (!live.length) {
    return { title: `Sala de ${who} no FrogShare`, description: 'A transmissão aparece aqui assim que começar. Dá para assistir no navegador, sem instalar nada.' };
  }
  const parts = [game ? `Jogando ${game}.` : '', watching ? `${watching} assistindo.` : '', 'Clique para assistir no navegador, sem instalar nada.'];
  return { title: `${who} ${names.length > 1 ? 'estão' : 'está'} ao vivo no FrogShare`, description: parts.filter(Boolean).join(' ') };
}

function roomPage(req, res) {
  const roomId = typeof req.params.id === 'string' ? req.params.id : typeof req.query.room === 'string' ? req.query.room : '';
  const preview = ROOM_ID_RE.test(roomId) ? roomPreview(roomId) : null;
  let html = ROOM_HTML;
  if (preview) {
    const title = escHtml(preview.title), description = escHtml(preview.description);
    // Functions, not replacement strings: a name or game with "$&" or "$`" must show as typed, never
    // expand into pieces of the page
    html = html
      .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
      .replace(/(<meta property="og:title" content=")[^"]*(")/, (m, open, close) => open + title + close)
      .replace(/(<meta property="og:description" content=")[^"]*(")/, (m, open, close) => open + description + close)
      .replace(/(<meta name="description" content=")[^"]*(")/, (m, open, close) => open + description + close);
  }
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(html);
}
app.get(['/room.html', '/s/:id'], roomPage);

// Streaming from the browser lives at /transmitir. The old address (/transmitir.html), a trailing slash or
// other capitals move there for good, keeping the query: a group invite carries ?grupo=
app.get(['/transmitir', '/transmitir.html'], (req, res) => {
  if (req.path === '/transmitir') return res.sendFile(path.join(__dirname, 'public', 'transmitir.html'));
  const q = req.originalUrl.indexOf('?');
  res.redirect(301, '/transmitir' + (q >= 0 ? req.originalUrl.slice(q) : ''));
});

app.use(express.static(path.join(__dirname, 'public')));

// Clean up stale rooms every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (hostSockets(room).length === 0 && room.viewers.size === 0 && now - room.createdAt > 600000) {
      rooms.delete(id);
    }
  }
}, 600000).unref();

app.get('/health', (req, res) => res.send('ok'));

// ======== App version ========
// Hosts on old builds encode on the CPU once per viewer and stutter badly, and nothing told
// anyone. The app checks this on start; viewers are told when the room's host is behind.
const LATEST_APP = {
  version: '1.8.12',
  // Below this, viewers are asked to have the host update. Before 1.6.6 the screen was captured the old
  // way (DXGI): ~32 fps at most, ~12% of a heavy game's FPS, and the mouse cursor drawn into the stream
  // (Chromium composites it whatever getDisplayMedia asks; measured 2026-10-19). 1.6.6+ uses Windows
  // Graphics Capture, which never draws it.
  minimum: '1.6.6',
  // The Windows installer attached to this version's GitHub release (the repo is public)
  url: 'https://github.com/IgorFigueiredo28/frogshare/releases/download/v1.8.12/FrogShare.Setup.1.8.12.exe',
  // Exactly that file: the in-app updater refuses anything that doesn't match
  size: 112222372,
  sha512: 'LMZheCeu/bu62z+gBNCmttcMusaGpI0CjL6qG11LxWJV6zNXy2AJTxWfXIEZR/V9OwuxOjpF6wMtU77pmKhlHg==',
  // Apple Silicon .dmg, built for this version by .github/workflows/mac-dmg.yml and attached to its release
  // (set it once that run is green). The site hides its download button while this is null.
  macUrl: 'https://github.com/IgorFigueiredo28/frogshare/releases/download/v1.8.12/FrogShare-1.8.12-arm64.dmg'
};

function versionOlder(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

app.get('/api/app-version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(LATEST_APP);
});

// ======== Who is calling ========
// The site and the app send a key of their own when they join a room (random, per page or app run). HTTP
// calls that spend the operator's Cloudflare quota (TURN, the media server, relay usage) carry the same
// key in X-Client-Key, which tells this server which socket, and so which room and role, is asking.
const CLIENT_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const keyHash = (key) => crypto.createHash('sha256').update(String(key || '')).digest('base64url');
const principalSockets = new Map(); // hash of a client key -> id of the socket that joined with it

function memberFromRequest(req) {
  const key = req.get('x-client-key') || '';
  if (!CLIENT_KEY_RE.test(key)) return null;
  const principal = keyHash(key);
  const s = io.sockets.sockets.get(principalSockets.get(principal) || '');
  if (!s || s.data.principal !== principal) return null;
  const roomId = s.data.roomId;
  const room = roomId ? rooms.get(roomId) : null;
  if (!room) return null;
  const host = room.host === s.id, cohost = room.cohosts.has(s.id), viewer = room.viewers.has(s.id);
  if (!host && !cohost && !viewer) return null;
  return { socket: s, room, roomId, principal, streamer: host || cohost };
}

// STUN alone can't traverse symmetric NAT / mobile CGNAT; TURN relays those peers
const STUN_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
];
// TURN credentials go only to sockets in a live room, one short-lived set per room: a set that leaks
// works for a few hours at most, and once the monthly cap is reached the last ones run out within this
const TURN_TTL_S = 4 * 3600;
const turnCache = new Map(); // roomId -> { servers, expires }
setInterval(() => {
  const now = Date.now();
  for (const [id, c] of turnCache) if (c.expires < now) turnCache.delete(id);
}, 600000).unref();

async function getTurnServers(roomId) {
  const cached = turnCache.get(roomId);
  if (cached && Date.now() < cached.expires) return cached.servers;

  // Values pasted into a dashboard often carry stray whitespace
  const env = (name) => (process.env[name] || '').trim();
  const CF_TURN_KEY_ID = env('CF_TURN_KEY_ID');
  const CF_TURN_API_TOKEN = env('CF_TURN_API_TOKEN');
  const TURN_URLS = env('TURN_URLS');
  const TURN_USERNAME = env('TURN_USERNAME');
  const TURN_CREDENTIAL = env('TURN_CREDENTIAL');
  let servers = [];

  if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
    const resp = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_S })
      }
    );
    if (!resp.ok) throw new Error(`Cloudflare respondeu ${resp.status}`);
    const data = await resp.json();
    const list = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
    // Browsers time out on port-53 TURN URLs, which delays ICE gathering
    servers = list
      .map(s => ({ ...s, urls: [].concat(s.urls).filter(u => !/:53(\?|$)/.test(u)) }))
      .filter(s => s.urls.length > 0);
  } else if (TURN_URLS && TURN_USERNAME && TURN_CREDENTIAL) {
    // Static credentials can't expire on their own: the cap stops handing them out, nothing more
    servers = [{ urls: TURN_URLS.split(',').map(u => u.trim()), username: TURN_USERNAME, credential: TURN_CREDENTIAL }];
  }

  if (servers.length > 0) turnCache.set(roomId, { servers, expires: Date.now() + 3600 * 1000 });
  return servers;
}

// ======== TURN relay budget ========
// Cloudflare bills relayed traffic beyond 1,000 GB/month, so stop handing out TURN before that.
// Hosts report the bytes they pushed through a relay; the running total lives in Supabase
// because this process restarts whenever Render redeploys or sleeps.
const TURN_CAP_BYTES = (Number(process.env.TURN_MONTHLY_CAP_GB) || 900) * 1e9;
const relayUsage = { month: '', base: 0, session: 0, loaded: false, lastSave: 0 };
const currentMonth = () => new Date().toISOString().slice(0, 7);

function relayTotal() {
  if (relayUsage.month !== currentMonth()) {
    relayUsage.month = currentMonth();
    relayUsage.base = 0;
    relayUsage.session = 0;
  }
  return relayUsage.base + relayUsage.session;
}

function supabaseHeaders() {
  return { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' };
}

// Every row of a query, a page at a time: PostgREST returns at most its max-rows setting per request,
// so a single request with a big limit silently left the newest rows out (names and bans after a restart)
async function supabaseRows(query, maxRows = 200000) {
  const out = [];
  for (let offset = 0; offset < maxRows;) {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/error_logs?${query}&limit=1000&offset=${offset}`, { headers: supabaseHeaders() });
    if (!resp.ok) throw new Error(`supabase ${resp.status}`);
    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows);
    offset += rows.length;
  }
  return out;
}

// One row the server writes for itself (usage totals, blocks, names, bans, room owners)
async function storeRow(row) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/error_logs`, {
    method: 'POST',
    headers: { ...supabaseHeaders(), Prefer: 'return=minimal' },
    body: JSON.stringify({ level: 'info', ...row })
  });
  if (!resp.ok) throw new Error(`supabase ${resp.status}`);
}

async function loadRelayUsage() {
  if (relayUsage.loaded || !SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const resp = await fetch(
      `${SUPABASE_URL}/rest/v1/error_logs?source=eq.turn-usage&order=created_at.desc&limit=1&select=context`,
      { headers: supabaseHeaders() }
    );
    if (!resp.ok) return;
    const rows = await resp.json();
    const ctx = rows[0]?.context;
    relayTotal();
    if (ctx?.month === relayUsage.month) relayUsage.base = Number(ctx.totalBytes) || 0;
    relayUsage.loaded = true;
  } catch {}
}

async function saveRelayUsage() {
  // Saving before the stored total is loaded would overwrite it with a smaller number
  if (!relayUsage.loaded || Date.now() - relayUsage.lastSave < 60000) return;
  const previousSave = relayUsage.lastSave;
  relayUsage.lastSave = Date.now();
  try {
    await storeRow({ source: 'turn-usage', message: 'relay', context: { month: relayUsage.month, totalBytes: relayTotal() } });
  } catch {
    // Let the next report retry instead of waiting out the throttle with a stale stored total
    relayUsage.lastSave = previousSave;
  }
}

// ======== Official usage (Cloudflare Analytics) ========
// The host-reported total is an estimate and can't see traffic we didn't originate. When an
// analytics token is configured, Cloudflare's own egress numbers (what billing uses) drive the cap.
const CF_GRAPHQL_URL = process.env.CF_GRAPHQL_URL || 'https://api.cloudflare.com/client/v4/graphql';
const ANALYTICS_REFRESH_MS = envNumber('CF_ANALYTICS_REFRESH_MS', 5 * 60 * 1000);
// last: the newest figure Cloudflare gave this month. A failed query keeps it (usage only grows within a
// month) instead of falling back to the estimate, which anyone streaming could inflate.
const official = { turnBytes: null, sfuBytes: null, sfuDataset: null, at: 0, error: null, candidates: null, last: null, lastSaved: 0 };

function analyticsCredentials() {
  const accountId = (process.env.CF_ACCOUNT_ID || '').trim();
  const token = (process.env.CF_ANALYTICS_TOKEN || '').trim();
  return /^[a-f0-9]{32}$/i.test(accountId) && token ? { accountId, token } : null;
}

async function cfGraphql(token, query) {
  const resp = await fetch(CF_GRAPHQL_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query })
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json) throw new Error(`Cloudflare Analytics respondeu ${resp.status}`);
  if (json.errors?.length) throw new Error(json.errors[0].message || 'erro GraphQL');
  return json.data;
}

async function monthEgress(creds, dataset) {
  const now = new Date();
  const from = now.toISOString().slice(0, 8) + '01';
  const to = now.toISOString().slice(0, 10);
  const data = await cfGraphql(creds.token, `{
    viewer { accounts(filter: { accountTag: "${creds.accountId}" }) {
      usage: ${dataset}(limit: 10000, filter: { date_geq: "${from}", date_leq: "${to}" }) { sum { egressBytes } }
    } }
  }`);
  const rows = data?.viewer?.accounts?.[0]?.usage || [];
  return rows.reduce((sum, r) => sum + (Number(r.sum?.egressBytes) || 0), 0);
}

// The SFU usage dataset isn't in the public docs, so find it in the schema next to the TURN one
async function discoverSfuDataset(creds) {
  for (const typeName of ['account', 'Account']) {
    try {
      const data = await cfGraphql(creds.token, `{ __type(name: "${typeName}") { fields { name } } }`);
      const names = (data?.__type?.fields || []).map(f => f.name).filter(n => /^calls/i.test(n));
      if (names.length) {
        official.candidates = names;
        return names.find(n => /usage/i.test(n) && !/turn/i.test(n)) || null;
      }
    } catch {}
  }
  return null;
}

let sfuDatasetWarned = false;
async function refreshOfficialUsage() {
  const creds = analyticsCredentials();
  if (!creds || Date.now() - official.at < ANALYTICS_REFRESH_MS) return;
  official.at = Date.now();
  try {
    const turnBytes = await monthEgress(creds, 'callsTurnUsageAdaptiveGroups');
    if (!official.sfuDataset) official.sfuDataset = await discoverSfuDataset(creds);
    const sfuBytes = official.sfuDataset ? await monthEgress(creds, official.sfuDataset) : null;
    if (sfuBytes == null && !sfuDatasetWarned) {
      sfuDatasetWarned = true;
      console.error('Cloudflare Analytics: no SFU usage dataset found; the media server stays off until it is');
    }
    Object.assign(official, { turnBytes, sfuBytes, error: null, last: { month: currentMonth(), turnBytes, sfuBytes, at: Date.now() } });
    saveOfficialUsage();
  } catch (err) {
    official.error = err.message;
  }
}

// The last figure survives restarts too, so a restart during an analytics outage doesn't hand the cap
// to the estimate either
async function saveOfficialUsage() {
  if (!SUPABASE_URL || !SUPABASE_KEY || !official.last || Date.now() - official.lastSaved < 30 * 60 * 1000) return;
  official.lastSaved = Date.now();
  try {
    await storeRow({ source: 'cf-usage', message: 'usage', context: official.last });
  } catch {
    official.lastSaved = 0;
  }
}

async function loadOfficialUsage() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/error_logs?source=eq.cf-usage&order=created_at.desc&limit=1&select=context`, { headers: supabaseHeaders() });
    if (!resp.ok) return;
    const ctx = (await resp.json())[0]?.context;
    if (ctx?.month === currentMonth() && Number.isFinite(ctx.turnBytes) && !official.last) {
      official.last = { month: ctx.month, turnBytes: ctx.turnBytes, sfuBytes: Number.isFinite(ctx.sfuBytes) ? ctx.sfuBytes : null, at: ctx.at || 0 };
    }
  } catch {}
}

// Billing-relevant usage this month. With an analytics token, Cloudflare's figure decides: the newest one,
// or after a failed query the last one this month. Hosts' reports decide only where there is no token.
// sfuKnown: whether the media server's share is in the figure (without its dataset it's TURN alone).
async function usedBytesThisMonth() {
  await loadRelayUsage();
  // Cloudflare's analytics query takes seconds. Once there's a figure, refresh it in the background:
  // viewers joining through the SFU must not wait on billing numbers.
  if (official.at) refreshOfficialUsage().catch(() => {});
  else await refreshOfficialUsage();
  const estimate = relayTotal();
  if (!analyticsCredentials()) return { bytes: estimate, source: 'estimativa', sfuKnown: true };
  const fig = !official.error && official.turnBytes != null
    ? { turnBytes: official.turnBytes, sfuBytes: official.sfuBytes }
    : official.last && official.last.month === currentMonth() ? official.last : null;
  if (!fig) return { bytes: estimate, source: 'estimativa', sfuKnown: false };
  return { bytes: fig.turnBytes + (fig.sfuBytes || 0), source: 'cloudflare', sfuKnown: fig.sfuBytes != null };
}

app.get('/api/usage', asyncRoute(async (req, res) => {
  const used = await usedBytesThisMonth();
  const gb = (b) => (b == null ? null : +(b / 1e9).toFixed(3));
  res.set('Cache-Control', 'no-store');
  res.json({
    usedGb: gb(used.bytes),
    capGb: TURN_CAP_BYTES / 1e9,
    source: used.source,
    estimateGb: gb(relayTotal()),
    estimateLoaded: relayUsage.loaded,
    official: {
      configured: !!analyticsCredentials(),
      turnGb: gb(official.turnBytes),
      sfuGb: gb(official.sfuBytes),
      sfuDataset: official.sfuDataset,
      candidates: official.candidates,
      error: official.error,
      lastAt: official.last?.at || null
    }
  });
}));

// ======== Monitoring (Grafana) ========
// Every 5 minutes while this server is awake: what's live right now, in counts only (no rooms, no names),
// and Cloudflare's usage figure. Grafana reads it from the database (see monitoring/README.md); polling
// this server instead would wake it on Render's free plan and spend the month's free hours.
const SERVER_STATS_MS = Number(process.env.SERVER_STATS_MS) || 5 * 60 * 1000;
// Version labels in the snapshot: the ones the app really uses, never free text from a client
const versionLabel = (v) => (typeof v === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v) ? v : 'outra');

function liveSnapshot() {
  const out = { rooms: 0, streams: 0, viewers: 0, sfu: 0, web: 0, groups: 0, versions: {} };
  for (const room of rooms.values()) {
    const hostLive = !!room.host && !room.hostPaused;
    const cohostsLive = [...(room.cohosts || new Map()).values()].filter(c => !c.paused);
    const live = (hostLive ? 1 : 0) + cohostsLive.length;
    if (!live) continue;
    out.rooms++;
    out.streams += live;
    out.viewers += room.viewers.size;
    if (cohostsLive.length) out.groups++;
    out.sfu += (hostLive && room.sfu ? 1 : 0) + cohostsLive.filter(c => c.sfu).length;
    if (!hostLive) continue;
    if (room.hostWeb) out.web++;
    const version = room.hostWeb ? 'navegador' : room.hostVersion ? versionLabel(room.hostVersion) : 'antiga';
    out.versions[version] = (out.versions[version] || 0) + 1;
  }
  return out;
}

async function storeServerStats() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  await loadRelayUsage().catch(() => {});
  await refreshOfficialUsage().catch(() => {});
  const gb = (b) => (b == null ? null : +(b / 1e9).toFixed(3));
  const officialBytes = official.turnBytes == null || official.error ? null : official.turnBytes + (official.sfuBytes || 0);
  const context = {
    ...liveSnapshot(),
    cloudflare: {
      usedGb: gb(officialBytes), capGb: TURN_CAP_BYTES / 1e9, turnGb: gb(official.turnBytes), sfuGb: gb(official.sfuBytes),
      estimateGb: relayUsage.loaded ? gb(relayTotal()) : null
    }
  };
  try {
    await storeRow({ source: 'server-stats', message: 'live', context });
  } catch {}
}
setInterval(() => { storeServerStats().catch(() => {}); }, SERVER_STATS_MS).unref();

// Bytes a streamer pushed through a relay (TURN, or copies the media server sent for it), counted towards
// the cap where there's no analytics token. Only a socket streaming in a live room may report, and never
// more than its room could have carried since its last report: generously per viewer, but bounded.
const RELAY_BYTES_PER_VIEWER_S = 1.5e6;
app.post('/api/relay-usage', rateLimit(12, 60000), asyncRoute(async (req, res) => {
  const bytes = typeof req.body?.bytes === 'number' ? req.body.bytes : NaN;
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes > 5e9) {
    return res.status(400).json({ error: 'invalid bytes' });
  }
  const member = memberFromRequest(req);
  // Apps before 1.8.1 report without a key: accepted, not counted
  if (!member || !member.streamer) return res.json({ ok: true, counted: false });
  const s = member.socket;
  const now = Date.now();
  const since = s.data.relayReportedAt || s.data.joinedAt || now;
  const counted = Math.min(bytes, Math.max(0, (now - since) / 1000) * RELAY_BYTES_PER_VIEWER_S * (member.room.viewers.size + 1));
  s.data.relayReportedAt = now;
  await loadRelayUsage();
  relayTotal();
  relayUsage.session += counted;
  saveRelayUsage();
  res.json({ ok: true, counted: counted > 0 });
}));

// Which TURN variables are present, without revealing their values
function turnConfigState() {
  const has = (name) => !!(process.env[name] || '').trim();
  if (has('CF_TURN_KEY_ID') || has('CF_TURN_API_TOKEN')) {
    if (!has('CF_TURN_KEY_ID')) return 'falta CF_TURN_KEY_ID';
    if (!has('CF_TURN_API_TOKEN')) return 'falta CF_TURN_API_TOKEN';
    return 'cloudflare';
  }
  if (has('TURN_URLS')) return 'static';
  return 'nao configurado';
}

app.get('/api/ice-servers', rateLimit(60, 60000), asyncRoute(async (req, res) => {
  let turn = [];
  let turnStatus = turnConfigState();
  const used = await usedBytesThisMonth();
  const usedBytes = used.bytes;
  const member = memberFromRequest(req);
  if (!member) {
    // STUN only: TURN is for people in a room, asked with the key they joined with
    turnStatus = 'entre numa sala para usar o relay';
  } else if (!member.socket.data.allowIce()) {
    turnStatus = 'muitos pedidos';
  } else if (usedBytes >= TURN_CAP_BYTES) {
    turnStatus = 'limite mensal de relay atingido';
  } else {
    try {
      turn = await getTurnServers(member.roomId);
      if (turn.length > 0) turnStatus = 'ok';
    } catch (err) {
      console.error('TURN credentials failed:', err.message);
      turnStatus = err.message;
    }
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    iceServers: [...STUN_SERVERS, ...turn],
    hasTurn: turn.length > 0,
    turnStatus,
    relayUsedGb: +(usedBytes / 1e9).toFixed(2),
    relayCapGb: TURN_CAP_BYTES / 1e9,
    usageSource: used.source
  });
}));

// ======== SFU (Cloudflare Realtime) ========
// With 3+ viewers the host publishes once to the SFU instead of encoding and uploading a copy
// per viewer. The app secret never leaves this server; clients go through these routes.
// SFU egress shares the TURN free tier, so it is gated by the same monthly cap.
// Every session made through here is recorded against the room and the client that made it: only that
// client may add tracks to it or renegotiate it, only a streamer of the room may publish, a viewer may pull
// only what a streamer of its own room announced, and a viewer the owner removes loses its pulls.
const SFU_BASE = 'https://rtc.live.cloudflare.com/v1/apps';
const SFU_ID_RE = /^[a-f0-9]{16,64}$/i;
const sfuSessions = new Map(); // sessionId -> { roomId, principal, kind: null | 'publish' | 'pull', mids: Set, at }
setInterval(() => {
  const old = Date.now() - 12 * 3600 * 1000;
  for (const [id, rec] of sfuSessions) if (rec.at < old) sfuSessions.delete(id);
}, 600000).unref();

function sfuCredentials() {
  const appId = (process.env.CF_SFU_APP_ID || '').trim();
  const secret = (process.env.CF_SFU_APP_SECRET || '').trim();
  return appId && secret ? { appId, secret } : null;
}

async function sfuState() {
  if (!sfuCredentials()) return { enabled: false, reason: 'nao configurado' };
  const used = await usedBytesThisMonth();
  // The SFU carries every viewer's video, so never run it blind: without its share in Cloudflare's figure,
  // or without Cloudflare's figure and the stored monthly total, what was already spent is unknown.
  if (!used.sfuKnown) return { enabled: false, reason: 'uso do servidor de midia desconhecido' };
  if (used.source !== 'cloudflare' && SUPABASE_URL && SUPABASE_KEY && !relayUsage.loaded) {
    return { enabled: false, reason: 'contador de uso indisponivel' };
  }
  if (used.bytes >= TURN_CAP_BYTES) return { enabled: false, reason: 'limite mensal atingido' };
  return { enabled: true, reason: 'ok' };
}

// What the streamers of a room announced right now: sessionId -> its track names
function announcedSessions(room) {
  const out = new Map();
  if (room.host && room.sfu) out.set(room.sfu.sessionId, new Set(room.sfu.tracks));
  for (const c of room.cohosts.values()) if (c.sfu) out.set(c.sfu.sessionId, new Set(c.sfu.tracks));
  return out;
}

async function sfuCall(method, path, body, retryable) {
  const { appId, secret } = sfuCredentials();
  // Only creating a session is safe to repeat. Adding tracks or renegotiating changes the session's
  // state: when a slow reply was cut off, the first request may already have gone through, and sending
  // it again makes Cloudflare refuse it ("renegotiation is expected before pulling or pushing tracks"),
  // as happened in 1.6.4-1.6.5 while Cloudflare answered slowly. Those calls get one longer try.
  for (let attempt = 1; ; attempt++) {
    try {
      const resp = await fetch(`${SFU_BASE}/${appId}${path}`, {
        method,
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000)
      });
      return { status: resp.status, text: await resp.text() };
    } catch (err) {
      if (retryable && attempt < 2) { await new Promise(r => setTimeout(r, 400)); continue; }
      return { error: err.message };
    }
  }
}

// A removed viewer's pulls stop at the media server too, not only on its own page's say-so
function closeSfuPulls(principal) {
  if (!sfuCredentials()) return;
  for (const [id, rec] of sfuSessions) {
    if (rec.principal !== principal) continue;
    sfuSessions.delete(id);
    if (rec.kind !== 'pull' || !rec.mids.size) continue;
    sfuCall('PUT', `/sessions/${id}/tracks/close`, { tracks: [...rec.mids].map(mid => ({ mid })), force: true })
      .then(r => { if (r.error || r.status >= 300) console.error('SFU close failed:', r.error || r.status); })
      .catch(() => {});
  }
}

const validDescription = (d, types) => isObj(d) && types.includes(d.type) && typeof d.sdp === 'string' && d.sdp.length <= 60000;

async function sfuProxy(req, res, kind, sid) {
  const state = await sfuState();
  if (!state.enabled) return res.status(503).json({ errorDescription: state.reason });
  const member = memberFromRequest(req);
  if (!member) return res.status(403).json({ errorDescription: 'entre na sala para usar o servidor de midia' });
  const { room, roomId, principal } = member;
  let path, body, local = false;
  if (kind === 'new') {
    if (!member.socket.data.allowSfuSession()) return res.status(429).json({ errorDescription: 'muitas sessoes' });
    path = '/sessions/new';
  } else {
    const rec = sfuSessions.get(sid);
    if (!rec || rec.principal !== principal || rec.roomId !== roomId) return res.status(403).json({ errorDescription: 'sessao de outra pessoa' });
    const description = req.body?.sessionDescription;
    if (description !== undefined && !validDescription(description, ['offer', 'answer'])) {
      return res.status(400).json({ errorDescription: 'descricao invalida' });
    }
    if (kind === 'tracks') {
      const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
      if (!tracks.length || tracks.length > 8 || !tracks.every(t => isObj(t) && typeof t.trackName === 'string' && t.trackName.length <= 32)) {
        return res.status(400).json({ errorDescription: 'faixas invalidas' });
      }
      local = tracks.every(t => t.location === 'local' && typeof t.mid === 'string' && t.mid.length <= 16);
      const remote = tracks.every(t => t.location === 'remote' && typeof t.sessionId === 'string' && SFU_ID_RE.test(t.sessionId));
      if (!local && !remote) return res.status(400).json({ errorDescription: 'faixas invalidas' });
      if (local && !member.streamer) return res.status(403).json({ errorDescription: 'so quem transmite publica' });
      if (remote) {
        const announced = announcedSessions(room);
        if (!tracks.every(t => announced.get(t.sessionId)?.has(t.trackName))) {
          return res.status(403).json({ errorDescription: 'transmissao nao anunciada nesta sala' });
        }
      }
      path = `/sessions/${sid}/tracks/new`;
      body = {
        sessionDescription: description,
        tracks: tracks.map(t => (local ? { location: 'local', mid: t.mid, trackName: t.trackName } : { location: 'remote', sessionId: t.sessionId, trackName: t.trackName }))
      };
    } else {
      if (!description) return res.status(400).json({ errorDescription: 'descricao invalida' });
      path = `/sessions/${sid}/renegotiate`;
      body = { sessionDescription: description };
    }
  }
  const out = await sfuCall(kind === 'new' ? 'POST' : kind === 'tracks' ? 'POST' : 'PUT', path, body, kind === 'new');
  if (out.error) return res.status(502).json({ errorDescription: 'SFU inacessivel: ' + out.error });
  if (out.status < 300) {
    let data = null;
    try { data = JSON.parse(out.text); } catch {}
    if (kind === 'new' && typeof data?.sessionId === 'string') {
      sfuSessions.set(data.sessionId, { roomId, principal, kind: null, mids: new Set(), at: Date.now() });
    } else if (kind === 'tracks') {
      const rec = sfuSessions.get(sid);
      if (rec) {
        rec.kind = local ? 'publish' : 'pull';
        for (const t of Array.isArray(data?.tracks) ? data.tracks : []) if (typeof t?.mid === 'string') rec.mids.add(t.mid);
      }
    }
  }
  return res.status(out.status).type('application/json').send(out.text || '{}');
}

app.get('/api/sfu/status', asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await sfuState());
}));

const sfuLimit = rateLimit(120, 60000);
app.post('/api/sfu/sessions', sfuLimit, asyncRoute((req, res) => sfuProxy(req, res, 'new')));

app.post('/api/sfu/sessions/:sid/tracks', sfuLimit, asyncRoute((req, res) => {
  if (!SFU_ID_RE.test(req.params.sid)) return res.status(400).json({ errorDescription: 'sessao invalida' });
  return sfuProxy(req, res, 'tracks', req.params.sid);
}));

app.put('/api/sfu/sessions/:sid/renegotiate', sfuLimit, asyncRoute((req, res) => {
  if (!SFU_ID_RE.test(req.params.sid)) return res.status(400).json({ errorDescription: 'sessao invalida' });
  return sfuProxy(req, res, 'renegotiate', req.params.sid);
}));

// ======== Moderation ========
// Media flows peer to peer, so restarting this server doesn't end a stream and the host simply
// rejoins. Closing a room tells both sides to drop their connections and blocks the room id.
const BLOCK_MS = 24 * 3600 * 1000;
const blockedRooms = new Map();

function isBlocked(roomId) {
  const until = blockedRooms.get(roomId);
  if (!until) return false;
  if (until < Date.now()) { blockedRooms.delete(roomId); return false; }
  return true;
}

// A socket out of its room for good: no more signaling there, and nothing it asks over HTTP counts
function evict(id, roomId) {
  const s = io.sockets.sockets.get(id);
  if (!s) return;
  s.leave(R(roomId));
  if (s.data.roomId === roomId) { s.data.roomId = null; s.data.role = null; }
}

function closeRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return { hadHost: false, viewers: 0 };
  const result = { hadHost: !!room.host, viewers: room.viewers.size };
  const hosts = hostSockets(room);
  for (const viewerId of room.viewers) {
    // Viewer pages tear down on 'host-left'; the host apps drop each peer on 'viewer-left'
    for (const hostId of hosts) {
      io.to(viewerId).emit('host-left', { hostId });
      io.to(hostId).emit('viewer-left', { viewerId });
    }
  }
  for (const [id] of room.cohosts || []) io.to(id).emit('group-ended', { reason: 'A sala foi fechada.' });
  io.to(R(roomId)).emit('room-update', { hasHost: false, viewerCount: 0, hostOutdated: false, group: false, hosts: [] });
  for (const id of [...room.viewers, ...hosts]) {
    const s = io.sockets.sockets.get(id);
    if (s) closeSfuPulls(s.data.principal);
    evict(id, roomId);
  }
  rooms.delete(roomId);
  return result;
}

// Blocks have to survive restarts, or a reconnecting host would bring the room straight back
async function loadBlockedRooms() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const since = new Date(Date.now() - BLOCK_MS).toISOString();
    for (const row of await supabaseRows(`source=eq.blocked-room&created_at=gte.${since}&select=room_id,created_at&order=created_at.asc`)) {
      if (!row.room_id) continue;
      blockedRooms.set(row.room_id, new Date(row.created_at).getTime() + BLOCK_MS);
      if (isBlocked(row.room_id)) closeRoom(row.room_id);
    }
  } catch {}
}

// A key of its own, so the database's master key never has to travel in a request.
// Without ADMIN_KEY set, the admin routes are simply off.
function isAdmin(req) {
  const given = Buffer.from(req.get('x-admin-key') || '');
  const expected = Buffer.from((process.env.ADMIN_KEY || '').trim());
  return expected.length > 0 && given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

app.post('/api/admin/close-room', rateLimit(10, 60000), asyncRoute(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  // The exact id a room has: cutting it short would block and close nothing while answering "ok"
  const roomId = typeof req.body?.roomId === 'string' ? req.body.roomId : '';
  if (!ROOM_ID_RE.test(roomId)) return res.status(400).json({ error: 'roomId invalido' });
  blockedRooms.set(roomId, Date.now() + BLOCK_MS);
  const result = closeRoom(roomId);
  let persisted = false;
  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      await storeRow({ source: 'blocked-room', message: 'room closed by admin', room_id: roomId, context: result });
      persisted = true;
    } catch {}
  }
  res.json({ ok: true, ...result, blockedHours: BLOCK_MS / 3600000, persisted });
}));

// Recent stream quality reports (hosts every minute, viewers every minute), to diagnose stutter
// without a database login. Admin key only: rows carry room ids and user agents.
app.get('/api/admin/telemetry', rateLimit(20, 60000), asyncRoute(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  if (!SUPABASE_URL || !SUPABASE_KEY) return res.status(503).json({ error: 'logging not configured' });
  const minutes = Math.min(Math.max(parseInt(str(req.query.minutes, 10), 10) || 180, 1), 7 * 24 * 60);
  const since = new Date(Date.now() - minutes * 60000).toISOString();
  const sources = (str(req.query.sources, 500) || 'host-stats,viewer-stats').split(',').filter(s => /^[a-z-]{1,30}$/.test(s));
  try {
    const resp = await fetch(
      `${SUPABASE_URL}/rest/v1/error_logs?source=in.(${sources.join(',')})&created_at=gte.${since}` +
      '&order=created_at.desc&limit=1000&select=created_at,source,level,message,room_id,app_version,context',
      { headers: supabaseHeaders() }
    );
    res.set('Cache-Control', 'no-store');
    res.status(resp.ok ? 200 : 502).json(resp.ok ? await resp.json() : { error: `supabase ${resp.status}` });
  } catch {
    res.status(502).json({ error: 'Supabase request failed' });
  }
}));

// Rows the server itself writes and later trusts (usage totals, room blocks, names, owners, bans, the
// monitoring snapshot) must not be forgeable here
const INTERNAL_LOG_SOURCES = new Set(['turn-usage', 'cf-usage', 'blocked-room', 'room-name', 'room-key', 'room-ban', 'room-unban', 'server-stats']);
// What everyone together may log per hour (about 80 an hour in normal use)
const allowErrorRow = allowance(envNumber('ERROR_ROWS_PER_HOUR', 2000), 3600000);
// The stutter reasons the room page reports; the quality panels (the public one too) group by them
const DIAG_REASONS = new Set(['network-loss', 'network-delay', 'device', 'host-capture', 'host-upload', 'host-cpu', 'host-slow']);
// Text that ends up in the operator's alerts can't ping a whole Discord channel
const quietMentions = (s) => s.replace(/@(everyone|here)/gi, '@​$1');
// A path inside someone's user folder carries their account name (an error from the app's own process
// once logged C:\Users\<name>\AppData\...): the name never reaches the log
const hidePersonalPaths = (s) => s
  .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/:*?"<>|\r\n]+/gi, '$1***')
  .replace(/(\/(?:Users|home)\/)[^/\s'"():]+/g, '$1***');

// Error logging proxy — clients POST here, server forwards to Supabase
app.post('/api/errors', rateLimit(60, 60000), asyncRoute(async (req, res) => {
  const body = isObj(req.body) ? req.body : {};
  const source = str(body.source, 50), message = str(body.message, 5000);
  if (!source || !message) {
    return res.status(400).json({ error: 'source and message required' });
  }
  if (INTERNAL_LOG_SOURCES.has(source)) return res.status(403).json({ error: 'reserved source' });
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(503).json({ error: 'Logging not configured' });
  }
  let context = body.context === undefined ? null : body.context;
  const contextJson = context == null ? null : JSON.stringify(context);
  if (contextJson && contextJson.length > 8000) return res.status(413).json({ error: 'context too large' });
  if (source === 'viewer-stats' && isObj(context) && context.diag != null && !DIAG_REASONS.has(context.diag)) context = { ...context, diag: null };
  if (!allowErrorRow()) return res.status(429).json({ error: 'muitos registros agora, tente mais tarde' });
  try {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/error_logs`, {
      method: 'POST',
      headers: { ...supabaseHeaders(), Prefer: 'return=minimal' },
      body: JSON.stringify({
        source,
        level: str(body.level, 20) || 'error',
        message: quietMentions(hidePersonalPaths(message)),
        stack: hidePersonalPaths(str(body.stack, 10000)) || null,
        context,
        room_id: str(body.room_id, 50) || null,
        app_version: str(body.app_version, 20) || null,
        user_agent: str(body.user_agent, 500) || null
      })
    });
    res.status(resp.ok ? 200 : 502).json({ ok: resp.ok });
  } catch {
    res.status(502).json({ error: 'Supabase request failed' });
  }
}));

// The host key proves who created the room. Apps from 1.4.6 send it back when joining as host;
// without it, a viewer who knows the room id could claim to be the host and take over the stream.
const newHostKey = () => crypto.randomBytes(24).toString('base64url');
const sameKey = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ======== Owners of random rooms ========
// The app and the site keep one random room for good and hand its link out. Its key used to live only in
// the room object, which goes away when the room empties: whoever came first with any key then took the
// link. The id -> key bond now outlives the room (a hash, stored like the names): only the key the room
// was created with hosts it. Rooms from before this bond get theirs from the first key that hosts them.
const roomKeys = new Map(); // roomId -> { hash, stored: false | 'pending' | true }
const allowRoomKeyRow = allowance(envNumber('ROOM_KEY_ROWS_PER_HOUR', 300), 3600000);
// A guard for the process's memory, like MAX_ROOMS: past it, a room nobody owns yet stays unbound (the first
// key that hosts it keeps it while it lasts, as before the bond existed)
const MAX_ROOM_KEYS = envNumber('MAX_ROOM_KEYS', 200000);
let keysLoaded = !SUPABASE_URL || !SUPABASE_KEY;

function bindRoomKey(roomId, key) {
  if (!roomKeys.has(roomId)) {
    if (roomKeys.size >= MAX_ROOM_KEYS) return;
    roomKeys.set(roomId, { hash: keyHash(key), stored: false });
  }
  storeRoomKey(roomId);
}
// Bonds the hourly budget or a database outage left unstored get another try now and then
setInterval(() => {
  for (const [roomId, entry] of roomKeys) if (!entry.stored) storeRoomKey(roomId);
}, 600000).unref();

function storeRoomKey(roomId) {
  const entry = roomKeys.get(roomId);
  // Before the stored bonds are loaded a new one could shadow an older one, so it waits in memory
  if (!entry || entry.stored || !keysLoaded || !SUPABASE_URL || !SUPABASE_KEY || !allowRoomKeyRow()) return;
  entry.stored = 'pending';
  storeRow({ source: 'room-key', message: 'room owner', room_id: roomId, context: { keyHash: entry.hash } })
    .then(() => { entry.stored = true; })
    .catch(() => { entry.stored = false; });
}

async function loadRoomKeys() {
  if (keysLoaded) return;
  // The first bond stored for a room wins, as with names
  const stored = new Map();
  for (const row of await supabaseRows('source=eq.room-key&select=room_id,context&order=created_at.asc')) {
    if (row.room_id && typeof row.context?.keyHash === 'string' && !stored.has(row.room_id)) stored.set(row.room_id, row.context.keyHash);
  }
  for (const [roomId, hash] of stored) roomKeys.set(roomId, { hash, stored: true });
  keysLoaded = true;
  for (const [roomId, entry] of roomKeys) if (!entry.stored) storeRoomKey(roomId);
}

// Whether this key may take the host seat of this room (and, the first time, binds a room nobody owns)
function hostKeyAccepted(roomId, room, key) {
  // A named room only ever goes to the key it was claimed with, even right after a restart
  if (namedRooms.has(roomId)) return ownsName(roomId, key);
  const bound = roomKeys.get(roomId);
  if (bound) return !!key && bound.hash === keyHash(key);
  // Builds before 1.4.6 send no key: only while nobody is hosting and no key holder has joined
  if (!key) return !(room && (room.host || room.strict || room.hostKey));
  if (room && room.hostKey && !sameKey(key, room.hostKey)) return false;
  bindRoomKey(roomId, key);
  return true;
}

app.get('/api/room/create', rateLimit(20, 60000), (req, res) => {
  if (rooms.size >= MAX_ROOMS || roomKeys.size >= MAX_ROOM_KEYS) return res.status(503).json({ error: 'servidor cheio, tente de novo em instantes' });
  const roomId = crypto.randomUUID().slice(0, 8);
  if (rooms.has(roomId) || namedRooms.has(roomId) || roomKeys.has(roomId)) return res.status(503).json({ error: 'tente de novo' });
  const hostKey = newHostKey();
  rooms.set(roomId, newRoom({ hostKey, strict: true }));
  bindRoomKey(roomId, hostKey);
  res.json({ roomId, hostKey });
});

// ======== Named rooms ========
// A streamer can give the room a name of their own (frogshare.onrender.com/s/igor) and keep it. Rooms
// live in memory and this server sleeps and restarts often, so the name -> owner bond is stored: only a
// hash of the owner's key, in the same table the room blocks use. Whoever holds the key gets the name back.
const ROOM_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/;
const RESERVED_NAMES = new Set(['admin', 'api', 'app', 'frogshare', 'room', 'rooms', 'sala', 'salas', 'site', 'suporte', 'support', 'www', 'transmitir', 'health', 'brand', 'css', 'js']);
const namedRooms = new Map(); // name -> hash of its owner's key
let namesLoaded = !SUPABASE_URL || !SUPABASE_KEY;
const ownsName = (name, key) => !!key && namedRooms.get(name) === keyHash(key);

function nameProblem(name) {
  if (!ROOM_NAME_RE.test(name)) return 'Use de 3 a 24 letras sem acento, números ou hífen (sem hífen no começo ou no fim).';
  // The shape of the random room codes, which a later random room could collide with
  if (/^[0-9a-f]{8}$/.test(name) || RESERVED_NAMES.has(name)) return 'Esse nome não está disponível. Tente outro.';
  return null;
}

async function loadNamedRooms() {
  if (namesLoaded) return;
  // The first claim of a name wins; later rows for it (there shouldn't be any) don't override it
  for (const row of await supabaseRows('source=eq.room-name&select=room_id,context&order=created_at.asc')) {
    if (row.room_id && row.context?.keyHash && !namedRooms.has(row.room_id)) namedRooms.set(row.room_id, row.context.keyHash);
  }
  namesLoaded = true;
}

app.post('/api/room/claim', rateLimit(10, 3600000), asyncRoute(async (req, res) => {
  const name = str(req.body?.name, 100).trim().toLowerCase();
  const problem = nameProblem(name);
  if (problem) return res.status(400).json({ error: problem });
  // Until the stored names are back after a restart, a free-looking name may not be free
  if (!namesLoaded) return res.status(503).json({ error: 'Não deu para conferir o nome agora. Tente de novo em instantes.' });
  const givenKey = str(req.body?.hostKey, 64);
  // Asking again for a name you already own (with its key) just hands it back
  if (namedRooms.has(name)) {
    if (ownsName(name, givenKey)) return res.json({ roomId: name, hostKey: givenKey });
    return res.status(409).json({ error: 'Esse nome já tem dono. Tente outro.' });
  }
  if (rooms.has(name)) return res.status(409).json({ error: 'Esse nome já está em uso agora. Tente outro.' });
  const hostKey = newHostKey();
  namedRooms.set(name, keyHash(hostKey));
  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      await storeRow({ source: 'room-name', message: 'room name claimed', room_id: name, context: { keyHash: keyHash(hostKey) } });
    } catch {
      // Without the stored copy a restart would give the name to anyone: refuse rather than half-reserve it
      namedRooms.delete(name);
      return res.status(503).json({ error: 'Não deu para guardar o nome agora. Tente de novo em instantes.' });
    }
  }
  rooms.set(name, newRoom({ hostKey, strict: true }));
  res.json({ roomId: name, hostKey });
}));

const roomLookupLimit = rateLimit(60, 60000);
app.get('/api/room/:id', roomLookupLimit, (req, res) => {
  if (!ROOM_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Room not found' });
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  res.json({ exists: true, hasHost: !!room.host, viewerCount: room.viewers.size });
});

// The home page's "recent rooms": who streams there and whether they're live right now. Anyone with a
// room's code can open it and see the same, so this shows nothing new; it only saves opening each one.
app.get('/api/rooms/status', rateLimit(30, 60000), (req, res) => {
  const ids = [...new Set(str(req.query.ids, 1000).split(',').map(s => s.trim()).filter(s => ROOM_ID_RE.test(s)))].slice(0, 12);
  res.set('Cache-Control', 'no-store');
  res.json(ids.map(id => {
    const room = rooms.get(id);
    if (!room) return { id, exists: false, live: false };
    const hosts = hostsList(room);
    const live = hosts.filter(h => !h.paused);
    return {
      id, exists: true, live: live.length > 0,
      name: room.hostName || hosts[0]?.name || null,
      streamers: live.length,
      game: (live.find(h => h.game) || {}).game || null,
      viewers: room.viewers.size
    };
  }));
});

// Hosts up to 1.1.2 offer H264 baseline first (CPU encoding, one encode per viewer); 1.1.3+ put
// Main first. Lets us spot the really problematic builds even though they never report a version.
// One pass over a bounded SDP: the payload types of the video line, then their profiles.
function offerLooksLegacy(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 60000) return false;
  const lines = sdp.split('\r\n', 600);
  const mLine = lines.find(l => l.startsWith('m=video'));
  if (!mLine) return false;
  const profiles = new Map();
  for (const l of lines) {
    const m = /^a=fmtp:(\d{1,3}) [^\r\n]{0,500}?profile-level-id=([0-9a-f]{2})/i.exec(l);
    if (m && !profiles.has(m[1])) profiles.set(m[1], m[2].toLowerCase());
  }
  for (const pt of mLine.split(' ').slice(3, 64)) {
    if (profiles.has(pt)) return profiles.get(pt) !== '4d';
  }
  return false;
}

function hostOutdated(room) {
  if (!room.host) return false;
  // Streaming from the site itself (/transmitir) is always the current version
  if (room.hostWeb) return false;
  if (room.hostVersion) return versionOlder(room.hostVersion, LATEST_APP.minimum);
  return room.hostLegacy === true;
}

// ======== Group streaming ========
// The room's owner (the host that created it) can open it to up to 3 more streamers. Anyone in the
// room may then join as a co-host; the owner can remove one or close the group (which removes all).
// Each streamer has a slot (0 = owner) that picks its frog colour on every screen.
const MAX_COHOSTS = 3;
const cleanName = (name, fallback) => {
  const s = (typeof name === 'string' ? name : '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
  return s || fallback;
};
// The game a streamer is playing, as the app names it (only known games: never a window title)
const cleanGame = (game) => (typeof game === 'string' ? game : '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || null;
const newRoom = (extra) => ({
  host: null, hostKey: null, strict: false, viewers: new Set(), cohosts: new Map(), group: false, createdAt: Date.now(),
  // Viewers: the name each one picked, and the key their page keeps (it survives reconnects, so a locked
  // room still lets its own viewers back in and a removed viewer can't simply reload)
  viewerNames: new Map(), viewerKeys: new Map(), knownKeys: new Set(), locked: false,
  ...extra
});

function hostSockets(room) {
  return [room.host, ...(room.cohosts ? room.cohosts.keys() : [])].filter(Boolean);
}

function hostsList(room) {
  const list = [];
  if (room.host) list.push({ id: room.host, name: room.hostName || 'Host', slot: 0, paused: !!room.hostPaused, owner: true, game: room.hostGame || null, web: !!room.hostWeb });
  for (const [id, c] of room.cohosts || []) list.push({ id, name: c.name, slot: c.slot, paused: !!c.paused, owner: false, game: c.game || null });
  return list;
}

// Removed by the room's owner: out for the time the owner picked, by a hash of the key their page keeps.
// Kept apart from the room (which goes away when everyone leaves) and stored, so a day really is a day
// even if the server restarts in between.
const KICK_BAN_MS = 2 * 3600 * 1000; // apps before 1.7.1 don't pick a time
const KICK_MINUTES = new Set([10, 60, 1440, 10080]);
const MAX_BAN_MS = 10080 * 60000;
const MAX_BANS_PER_ROOM = 1000;
const roomBans = new Map(); // roomId -> Map(hash of a viewer's key -> until)
const allowBanRow = allowance(envNumber('BAN_ROWS_PER_HOUR', 300), 3600000);
let bansLoaded = !SUPABASE_URL || !SUPABASE_KEY;

function banUntil(roomId, key) {
  const bans = key && roomBans.get(roomId);
  const h = bans && keyHash(key);
  const until = h && bans.get(h);
  if (!until) return 0;
  if (until < Date.now()) {
    bans.delete(h);
    if (!bans.size) roomBans.delete(roomId);
    return 0;
  }
  return until;
}

function banCount(roomId) {
  const bans = roomBans.get(roomId);
  if (!bans) return 0;
  const now = Date.now();
  for (const [h, until] of bans) if (until < now) bans.delete(h);
  return bans.size;
}

function storeBanRow(source, roomId, context) {
  if (!SUPABASE_URL || !SUPABASE_KEY || !allowBanRow()) return;
  storeRow({ source, message: source === 'room-ban' ? 'viewer removed' : 'removed viewers let back', room_id: roomId, context }).catch(() => {});
}

// Bans still running, and "let everyone back" from the owner, in the order they happened
async function loadBans() {
  if (bansLoaded) return;
  const since = new Date(Date.now() - MAX_BAN_MS).toISOString();
  const now = Date.now();
  for (const row of await supabaseRows(`source=in.(room-ban,room-unban)&created_at=gte.${since}&select=source,room_id,context&order=created_at.asc`)) {
    if (!row.room_id) continue;
    if (row.source === 'room-unban') { roomBans.delete(row.room_id); continue; }
    const { keyHash: h, until } = row.context || {};
    if (typeof h !== 'string' || !(until > now)) continue;
    if (!roomBans.has(row.room_id)) roomBans.set(row.room_id, new Map());
    roomBans.get(row.room_id).set(h, until);
  }
  bansLoaded = true;
}

function forgetViewer(room, viewerId) {
  room.viewers.delete(viewerId);
  room.viewerNames.delete(viewerId);
  room.viewerKeys.delete(viewerId);
}

const REACTIONS = new Set(['🔥', '😂', '👏', '😮', '🐸', '❤️']);

function freeSlot(room) {
  const used = new Set([...(room.cohosts || new Map()).values()].map(c => c.slot));
  for (let slot = 1; slot <= MAX_COHOSTS; slot++) if (!used.has(slot)) return slot;
  return null;
}

// Removes a co-host from the room: it stops streaming there and every viewer drops that stream. Its socket
// is out of the room too, so it can't keep signaling viewers with a role it no longer has.
function removeCohost(roomId, room, id, reason) {
  if (!room.cohosts?.has(id)) return;
  room.cohosts.delete(id);
  io.to(id).emit('group-ended', { reason });
  for (const viewerId of room.viewers) io.to(viewerId).emit('host-left', { hostId: id });
  evict(id, roomId);
}

function emitRoomUpdate(roomId, room) {
  io.to(R(roomId)).emit('room-update', {
    hasHost: hostSockets(room).length > 0,
    viewerCount: room.viewers.size,
    hostOutdated: hostOutdated(room),
    group: !!room.group,
    hosts: hostsList(room),
    // Who's watching, by the names they picked (the first 50; viewerCount has the total)
    viewerNames: [...room.viewerNames.values()].slice(0, 50),
    locked: !!room.locked
  });
  // Streamers also get each viewer's id, which the owner needs to remove someone, and how many are out
  const list = [...room.viewers].slice(0, 200).map(id => ({ id, name: room.viewerNames.get(id) || 'Sapo' }));
  const banned = banCount(roomId);
  for (const hostId of hostSockets(room)) io.to(hostId).emit('viewer-list', { viewers: list, banned });
}

// What a relayed WebRTC message may look like: the browser's own shapes, within a size a real one has
const validSid = (sid) => sid === undefined || (Number.isInteger(sid) && sid >= 0);
const validCandidate = (c) => c === null || (isObj(c) && typeof c.candidate === 'string' && c.candidate.length <= 1000 &&
  (c.sdpMid == null || (typeof c.sdpMid === 'string' && c.sdpMid.length <= 64)) &&
  (c.sdpMLineIndex == null || (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 64)) &&
  (c.usernameFragment == null || (typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 256)));

io.on('connection', (socket) => {
  // Room, role and client key live on the socket itself, where the owner's actions on someone else (removing
  // a co-host, kicking a viewer, closing the room) can take them away
  socket.data.roomId = null;
  socket.data.role = null; // 'host' (owner), 'cohost' or 'viewer'
  socket.data.principal = 'socket:' + socket.id;
  socket.data.joinedAt = 0;
  socket.data.allowIce = allowance(20, 600000);
  socket.data.allowSfuSession = allowance(12, 600000);
  const offerRequests = new Map(); // hostId -> { at: last request-offer sent, timer: one queued }
  const myRoom = () => (socket.data.roomId && rooms.get(socket.data.roomId)) || null;
  const currentRoom = () => socket.data.roomId;
  // Per-socket allowances: each event about as often as the real pages ever send it, with room to spare
  const allow = {
    reaction: allowance(6, 4000), name: allowance(4, 5000), health: allowance(3, 4000), quality: allowance(6, 10000),
    join: allowance(10, 60000), kick: allowance(20, 60000), fallback: allowance(6, 60000), resume: allowance(10, 60000),
    sfu: allowance(10, 60000), offer: allowance(600, 60000), answer: allowance(120, 60000), ice: allowance(1200, 60000)
  };

  // Whether this socket streams in its room right now, checked against the room itself: a co-host the owner
  // removed, or a host whose seat a socket with the key took, keeps its socket but not the right to stream
  const isStreamer = () => {
    const room = myRoom();
    return !!room && ((socket.data.role === 'host' && room.host === socket.id) || (socket.data.role === 'cohost' && room.cohosts.has(socket.id)));
  };
  const isOwner = () => {
    const room = myRoom();
    return !!room && socket.data.role === 'host' && room.host === socket.id;
  };
  // Still a viewer of the room: someone the owner removed keeps the socket, but not the membership
  const isViewerHere = () => socket.data.role === 'viewer' && !!myRoom()?.viewers.has(socket.id);
  const streamerIn = (room, id) => typeof id === 'string' && (room.host === id || room.cohosts.has(id));

  // Every handler gets an object (null or a list from a modified client becomes {}), and an error in one is
  // logged instead of reaching the process
  const on = (event, handler) => socket.on(event, (payload) => {
    try {
      handler(isObj(payload) ? payload : {});
    } catch (err) {
      console.error(`socket ${event}:`, (err && err.stack) || err);
    }
  });

  function setPrincipal(clientKey) {
    if (typeof clientKey !== 'string' || !CLIENT_KEY_RE.test(clientKey)) return;
    const principal = keyHash(clientKey);
    if (principalSockets.get(socket.data.principal) === socket.id) principalSockets.delete(socket.data.principal);
    socket.data.principal = principal;
    principalSockets.set(principal, socket.id);
  }

  function enterRoom(roomId, role) {
    socket.join(R(roomId));
    socket.data.roomId = roomId;
    socket.data.role = role;
    if (!socket.data.joinedAt) socket.data.joinedAt = Date.now();
  }

  // Out of the current room, the way a disconnect leaves it: the others are told, and an empty room goes
  function leaveRoom() {
    const roomId = currentRoom();
    const role = socket.data.role;
    const room = myRoom();
    socket.data.roomId = null;
    socket.data.role = null;
    if (roomId) socket.leave(R(roomId));
    if (!room) return;
    if (role === 'host') {
      // A reconnected host may already own the room under a new socket id
      if (room.host === socket.id) {
        room.host = null;
        room.sfu = null;
        io.to(R(roomId)).emit('host-left', { hostId: socket.id });
      }
    } else if (role === 'cohost') {
      if (room.cohosts.delete(socket.id)) io.to(R(roomId)).emit('host-left', { hostId: socket.id });
    } else {
      // Already gone if the owner removed this viewer
      if (!room.viewers.has(socket.id)) return;
      forgetViewer(room, socket.id);
      for (const hostId of hostSockets(room)) io.to(hostId).emit('viewer-left', { viewerId: socket.id });
    }
    emitRoomUpdate(roomId, room);
    if (hostSockets(room).length === 0 && room.viewers.size === 0) rooms.delete(roomId);
  }

  // A streamer (owner or co-host) going live: tell viewers and get an offer to each of them
  function announceStreamer(room) {
    socket.to(R(currentRoom())).emit('host-joined', { hostId: socket.id });
    for (const viewerId of room.viewers) socket.emit('viewer-joined', { viewerId });
  }

  on('join-room', ({ roomId, asHost, appVersion, hostKey, coHost, name, viewerKey, clientKey }) => {
    if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId) || !allow.join()) return;
    if (isBlocked(roomId)) {
      // A closed room stays closed: the host gets no viewers and viewers see no host
      if (!asHost) socket.emit('room-update', { hasHost: false, viewerCount: 0, hostOutdated: false, group: false, hosts: [] });
      return;
    }
    // Moving to another room on the same connection: leave the one before properly
    if (currentRoom() && currentRoom() !== roomId) leaveRoom();
    setPrincipal(clientKey);
    let room = rooms.get(roomId);
    if (!room && rooms.size >= MAX_ROOMS) return;
    // The key a page keeps for itself: bans and the lock go by it (viewers, and co-hosts from 1.8.1)
    const vKey = typeof viewerKey === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(viewerKey) ? viewerKey : '';

    // ---- Co-host: joins someone else's room while its group is open ----
    if (asHost && coHost) {
      if (!room || !room.group) {
        socket.emit('host-rejected', { reason: 'O dono da sala não abriu a transmissão em grupo.', group: true });
        return;
      }
      if (room.host === socket.id) return;
      // The same doors as for viewers: someone the owner removed stays out, a locked room lets nobody new in
      if (banUntil(roomId, vKey)) {
        socket.emit('host-rejected', { reason: 'Quem transmite nesta sala tirou você dela por um tempo.', group: true });
        return;
      }
      if (room.locked && !room.cohosts.has(socket.id) && !(vKey && room.knownKeys.has(vKey))) {
        socket.emit('host-rejected', { reason: 'A sala está trancada.', group: true });
        return;
      }
      let entry = room.cohosts.get(socket.id);
      if (!entry) {
        const slot = freeSlot(room);
        if (slot == null) {
          socket.emit('host-rejected', { reason: 'O grupo já tem 4 pessoas transmitindo.', group: true });
          return;
        }
        entry = { slot, name: cleanName(name, 'Amigo ' + slot), paused: false, sfu: null };
        room.cohosts.set(socket.id, entry);
      }
      forgetViewer(room, socket.id);
      // Its key, like a viewer's: a locked room lets it back after a dropped connection
      if (vKey && room.knownKeys.size < 5000) room.knownKeys.add(vKey);
      enterRoom(roomId, 'cohost');
      socket.emit('cohost-accepted', { slot: entry.slot, ownerName: room.hostName || 'Host' });
      // The room's list first, so viewers know who streams here before hearing from it
      emitRoomUpdate(roomId, room);
      announceStreamer(room);
      return;
    }

    if (asHost) {
      // Who may act as host: the room's key (also how a host takes its room back after a reconnect); a
      // room nobody owns yet goes to the first key that hosts it; see hostKeyAccepted
      const key = typeof hostKey === 'string' && hostKey ? hostKey.slice(0, 64) : null;
      if (!hostKeyAccepted(roomId, room, key)) {
        socket.emit('host-rejected', { reason: 'Esta sala pertence a outro host.' });
        return;
      }
      if (!room) {
        room = newRoom({ hostKey: key, strict: !!key });
        rooms.set(roomId, room);
      } else if (key) {
        room.hostKey = key;
        room.strict = true;
      }
    } else {
      if (!room) {
        room = newRoom();
        rooms.set(roomId, room);
      }
      // Viewers the owner removed stay out; a locked room only lets back in those who were already there
      const until = banUntil(roomId, vKey);
      if (until) { socket.emit('kicked', { until }); return; }
      if (room.locked && !room.viewers.has(socket.id) && !(vKey && room.knownKeys.has(vKey))) { socket.emit('room-locked', {}); return; }
      if (room.viewers.has(socket.id)) {
        // Already watching here: only the picture of the room again, never a second key or a new offer round
        socket.emit('room-update', { hasHost: hostSockets(room).length > 0, viewerCount: room.viewers.size, hostOutdated: hostOutdated(room), group: !!room.group, hosts: hostsList(room), viewerNames: [...room.viewerNames.values()].slice(0, 50), locked: !!room.locked });
        return;
      }
      if (room.viewers.size >= 200) return;
    }

    enterRoom(roomId, asHost ? 'host' : 'viewer');

    if (asHost) {
      room.host = socket.id;
      room.hostName = cleanName(name, 'Host');
      room.hostPaused = false;
      // Builds before 1.3.1 don't send a version at all
      room.hostVersion = typeof appVersion === 'string' ? appVersion.slice(0, 20) : null;
      room.hostWeb = appVersion === 'web';
      room.hostLegacy = undefined;
    } else {
      room.viewers.add(socket.id);
      room.viewerNames.set(socket.id, cleanName(name, 'Sapo'));
      if (vKey) {
        room.viewerKeys.set(socket.id, vKey);
        if (room.knownKeys.size < 5000) room.knownKeys.add(vKey);
      }
      for (const hostId of hostSockets(room)) io.to(hostId).emit('viewer-joined', { viewerId: socket.id });
    }

    emitRoomUpdate(roomId, room);
    // After the room-update, so the page knows who streams here before hearing from them
    if (asHost) announceStreamer(room);
    else {
      if (room.host && room.sfu) socket.emit('sfu-start', { hostId: room.host, ...room.sfu });
      for (const [id, c] of room.cohosts) if (c.sfu) socket.emit('sfu-start', { hostId: id, ...c.sfu });
    }
  });

  // ---- Owner controls for the group ----
  on('group-mode', ({ enabled }) => {
    const room = myRoom();
    if (!isOwner()) return;
    room.group = !!enabled;
    if (!room.group) {
      for (const id of [...room.cohosts.keys()]) removeCohost(currentRoom(), room, id, 'O dono da sala encerrou a transmissão em grupo.');
    }
    emitRoomUpdate(currentRoom(), room);
  });

  on('kick-host', ({ hostId }) => {
    const room = myRoom();
    if (!isOwner() || typeof hostId !== 'string') return;
    removeCohost(currentRoom(), room, hostId, 'O dono da sala tirou você do grupo.');
    emitRoomUpdate(currentRoom(), room);
  });

  on('set-name', ({ name }) => {
    const room = myRoom();
    if (!room || !allow.name()) return;
    if (socket.data.role === 'host' && room.host === socket.id) room.hostName = cleanName(name, 'Host');
    else if (socket.data.role === 'cohost' && room.cohosts.has(socket.id)) room.cohosts.get(socket.id).name = cleanName(name, 'Amigo');
    else if (socket.data.role === 'viewer' && room.viewers.has(socket.id)) room.viewerNames.set(socket.id, cleanName(name, 'Sapo'));
    else return;
    emitRoomUpdate(currentRoom(), room);
  });

  // A viewer watching one stream tells the others it doesn't need their video for now
  on('watch', ({ hostId, video }) => {
    if (!isViewerHere() || !streamerIn(myRoom(), hostId)) return;
    io.to(hostId).emit('viewer-watch', { viewerId: socket.id, video: video !== false });
  });

  // Quick reactions: everyone in the room sees them float over the video, the streamer gets a count
  on('reaction', ({ emoji, hostId }) => {
    const room = myRoom();
    if (!room || !isViewerHere() || !REACTIONS.has(emoji) || !allow.reaction()) return;
    const target = streamerIn(room, hostId) ? hostId : room.host;
    io.to(R(currentRoom())).emit('reaction', { emoji, name: room.viewerNames.get(socket.id) || 'Sapo', hostId: target, from: socket.id });
  });

  // "Economizar dados": a viewer on a phone plan asks one streamer for a lighter copy of the stream
  on('viewer-quality', ({ hostId, low }) => {
    if (!isViewerHere() || !streamerIn(myRoom(), hostId) || !allow.quality()) return;
    io.to(hostId).emit('viewer-quality', { viewerId: socket.id, low: !!low });
  });

  // What the streamer's PC is managing (capture fps, what limits the encoder), so a viewer whose video
  // stutters can be told whether it's their connection or the other end
  on('host-health', (h) => {
    if (!isStreamer() || !allow.health()) return;
    const num = (v, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : null);
    const limit = ['none', 'cpu', 'bandwidth', 'other'].includes(h.limit) ? h.limit : null;
    socket.to(R(currentRoom())).emit('host-health', { hostId: socket.id, fps: num(h.fps, 480), target: num(h.target, 480), limit, away: !!h.away });
  });

  // ---- Owner controls for viewers ----
  on('kick-viewer', ({ viewerId, minutes }) => {
    const room = myRoom();
    const roomId = currentRoom();
    if (!isOwner() || !allow.kick() || typeof viewerId !== 'string' || !room.viewers.has(viewerId)) return;
    const until = Date.now() + (KICK_MINUTES.has(minutes) ? minutes * 60000 : KICK_BAN_MS);
    const key = room.viewerKeys.get(viewerId);
    if (key) {
      const h = keyHash(key);
      if (!roomBans.has(roomId)) roomBans.set(roomId, new Map());
      const bans = roomBans.get(roomId);
      if (bans.has(h) || bans.size < MAX_BANS_PER_ROOM) {
        // A longer ban already running for the same key stays, and needs no new row
        if (!(bans.get(h) >= until)) {
          bans.set(h, until);
          storeBanRow('room-ban', roomId, { keyHash: h, until });
        }
      }
    }
    forgetViewer(room, viewerId);
    for (const hostId of hostSockets(room)) io.to(hostId).emit('viewer-left', { viewerId });
    const target = io.sockets.sockets.get(viewerId);
    if (target) {
      target.emit('kicked', { until });
      closeSfuPulls(target.data.principal);
      evict(viewerId, roomId);
    }
    emitRoomUpdate(roomId, room);
  });

  // The owner lets back everyone removed before (a slip of the mouse, or the punishment is over)
  on('clear-bans', () => {
    if (!isOwner() || !allow.name() || !roomBans.has(currentRoom())) return;
    roomBans.delete(currentRoom());
    storeBanRow('room-unban', currentRoom(), {});
    emitRoomUpdate(currentRoom(), myRoom());
  });

  // A locked room keeps everyone who is in it (they may reconnect) and lets nobody new in
  on('lock-room', ({ locked }) => {
    if (!isOwner()) return;
    const room = myRoom();
    room.locked = !!locked;
    emitRoomUpdate(currentRoom(), room);
  });

  on('set-game', ({ game }) => {
    const room = myRoom();
    if (!isStreamer() || !allow.name()) return;
    const value = cleanGame(game);
    if (socket.data.role === 'host') {
      if (room.hostGame === value) return;
      room.hostGame = value;
    } else {
      const c = room.cohosts.get(socket.id);
      if (c.game === value) return;
      c.game = value;
    }
    emitRoomUpdate(currentRoom(), room);
  });

  // A viewer lost one streamer's connection: reconnect just that one (the media server if it
  // publishes there, otherwise a fresh direct offer), leaving the other streams alone.
  on('request-offer', ({ hostId }) => {
    if (!isViewerHere() || !streamerIn(myRoom(), hostId)) return;
    // Requests closer than 1.5 s apart are merged into one, sent when the interval is up. Dropping
    // the later one instead could leave a viewer whose link just broke waiting for an offer forever.
    const entry = offerRequests.get(hostId) || { at: 0, timer: null };
    offerRequests.set(hostId, entry);
    if (entry.timer) return;
    const wait = entry.at + 1500 - Date.now();
    const send = () => {
      entry.timer = null;
      entry.at = Date.now();
      const room = myRoom();
      if (!room || !socket.connected || !isViewerHere()) return;
      let sfu;
      if (room.host === hostId) sfu = room.sfu;
      else if (room.cohosts.has(hostId)) sfu = room.cohosts.get(hostId).sfu;
      else return;
      if (sfu) socket.emit('sfu-start', { hostId, ...sfu });
      else io.to(hostId).emit('viewer-joined', { viewerId: socket.id });
    };
    if (wait > 0) entry.timer = setTimeout(send, wait);
    else send();
  });

  // Signaling only flows between a streamer and a viewer of the same room, in the shapes browsers send
  on('offer', ({ to, offer, sid }) => {
    const room = myRoom();
    if (!isStreamer() || !allow.offer() || typeof to !== 'string' || !room.viewers.has(to) || !validDescription(offer, ['offer']) || !validSid(sid)) return;
    io.to(to).emit('offer', { from: socket.id, offer: { type: 'offer', sdp: offer.sdp }, sid });
    if (socket.data.role === 'host' && !room.hostVersion && room.hostLegacy === undefined) {
      room.hostLegacy = offerLooksLegacy(offer.sdp);
      if (room.hostLegacy) emitRoomUpdate(currentRoom(), room);
    }
  });

  on('answer', ({ to, answer, sid }) => {
    if (!isViewerHere() || !allow.answer() || !streamerIn(myRoom(), to) || !validDescription(answer, ['answer']) || !validSid(sid)) return;
    io.to(to).emit('answer', { from: socket.id, answer: { type: 'answer', sdp: answer.sdp }, sid });
  });

  on('ice-candidate', ({ to, candidate, sid }) => {
    const room = myRoom();
    if (!room || typeof to !== 'string' || !allow.ice() || !validCandidate(candidate) || !validSid(sid)) return;
    const ok = isStreamer() ? room.viewers.has(to) : isViewerHere() && streamerIn(room, to);
    if (!ok) return;
    io.to(to).emit('ice-candidate', { from: socket.id, candidate, sid });
  });

  // A streamer switched to the SFU: viewers pull its published tracks instead of a P2P offer
  on('sfu-start', ({ sessionId, tracks, main }) => {
    const room = myRoom();
    if (!isStreamer() || !allow.sfu() || typeof sessionId !== 'string' || !SFU_ID_RE.test(sessionId) || !Array.isArray(tracks)) return;
    // With the media server on, a session counts only if this client made it, in this room, through the
    // routes above and published on it: an id seen elsewhere (another room's stream, or one from before a
    // restart) is refused, and the streamer goes direct instead
    if (sfuCredentials()) {
      const rec = sfuSessions.get(sessionId);
      if (!rec || rec.principal !== socket.data.principal || rec.roomId !== currentRoom() || rec.kind !== 'publish') {
        socket.emit('sfu-refused', { sessionId });
        return;
      }
    }
    // main: the picture goes as H264 "Main" (viewers that can't decode it go direct); hosts up to 1.8.0 don't say
    const names = tracks.filter(t => typeof t === 'string').slice(0, 4).map(t => t.slice(0, 32));
    const sfu = { sessionId, tracks: names, ...(typeof main === 'boolean' ? { main } : {}) };
    if (socket.data.role === 'host') room.sfu = sfu;
    else room.cohosts.get(socket.id).sfu = sfu;
    socket.to(R(currentRoom())).emit('sfu-start', { hostId: socket.id, ...sfu });
  });

  on('sfu-stop', () => {
    const room = myRoom();
    if (!isStreamer()) return;
    if (socket.data.role === 'host') { if (!room.sfu) return; room.sfu = null; }
    else { const c = room.cohosts.get(socket.id); if (!c.sfu) return; c.sfu = null; }
    socket.to(R(currentRoom())).emit('sfu-stop', { hostId: socket.id });
  });

  // A viewer that can't reach the SFU asks that streamer for a direct connection instead
  on('sfu-fallback', ({ hostId, reason }) => {
    const room = myRoom();
    if (!isViewerHere() || !allow.fallback()) return;
    const target = streamerIn(room, hostId) ? hostId : room.host;
    // 'decode': the media server's picture arrived but this viewer's decoder couldn't take it
    if (target) io.to(target).emit('viewer-needs-p2p', { viewerId: socket.id, reason: reason === 'decode' ? 'decode' : undefined });
  });

  on('host-pause', () => {
    const room = myRoom();
    if (!isStreamer()) return;
    if (socket.data.role === 'host') { room.sfu = null; room.hostPaused = true; }
    else Object.assign(room.cohosts.get(socket.id), { sfu: null, paused: true });
    socket.to(R(currentRoom())).emit('host-paused', { hostId: socket.id });
    emitRoomUpdate(currentRoom(), room);
  });

  on('host-resume', () => {
    const room = myRoom();
    if (!isStreamer() || !allow.resume()) return;
    if (socket.data.role === 'host') room.hostPaused = false;
    else room.cohosts.get(socket.id).paused = false;
    emitRoomUpdate(currentRoom(), room);
    announceStreamer(room);
  });

  // A co-host leaving on purpose (stopped in the app) frees its slot right away
  on('leave-group', () => {
    if (socket.data.role !== 'cohost') return;
    leaveRoom();
  });

  socket.on('disconnect', () => {
    try {
      leaveRoom();
      if (principalSockets.get(socket.data.principal) === socket.id) principalSockets.delete(socket.data.principal);
      for (const entry of offerRequests.values()) if (entry.timer) clearTimeout(entry.timer);
    } catch (err) {
      console.error('socket disconnect:', (err && err.stack) || err);
    }
  });
});

// Last: malformed JSON, a body over the limit or an unexpected error answer with a short message, never a stack
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err?.status) ? err.status : Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  if (status >= 500) console.error('route error:', (err && err.stack) || err);
  res.status(status).json({ error: status === 413 ? 'requisicao grande demais' : status < 500 ? 'requisicao invalida' : 'erro interno' });
});

// What the server stored about owners, names and bans loads before the first connection, or a fresh process
// would hand a name or a room to whoever asked first and let removed viewers walk back in. If the database
// doesn't answer in time it keeps trying in the background; meanwhile no name can be claimed and no new
// room owner is stored.
async function loadStoredState() {
  await Promise.all([loadNamedRooms(), loadBans(), loadRoomKeys(), loadOfficialUsage()]);
}
function retryStoredState() {
  loadStoredState().catch((err) => {
    console.error('Loading stored state failed, retrying in a minute:', err.message);
    setTimeout(retryStoredState, 60000).unref();
  });
}
Promise.race([loadStoredState(), new Promise(r => setTimeout(r, 15000))]).catch(() => {}).finally(() => {
  if (!namesLoaded || !bansLoaded || !keysLoaded) retryStoredState();
  server.listen(PORT, () => {
    console.log(`Signaling server running on port ${PORT}`);
    loadBlockedRooms();
  });
});
