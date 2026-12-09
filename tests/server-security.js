// Security checks of the server (the audit of December 2026): who may use the relay and the media server,
// owners of random rooms, bans and the lock for co-hosts, malformed messages, what anonymous reports can
// write, and that it all survives a restart. A server of its own on port 3045 and a stand-in on 3046 for the
// database and Cloudflare's analytics; Cloudflare's TURN and media server are answered inside the server
// process; any other address outside this machine is refused. Usage: node tests/server-security.js
// (An optional argument runs another copy of the server instead, e.g. an older one to compare.)
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { io } = require(path.join(__dirname, '..', 'node_modules', 'socket.io-client'));

const PORT = 3045, FAKE_PORT = 3046;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_FILE = './' + path.relative(path.join(__dirname, '..'), path.resolve(process.argv[2] || path.join(__dirname, '..', 'server', 'index.js'))).replace(/\\/g, '/');
const wait = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
// Each part starts with a server that answers: if a part took it down, that part failed and the next gets a fresh one
const section = async (title) => {
  console.log(`\n== ${title}`);
  if (await alive()) return;
  console.log('   (o servidor caiu: subindo de novo)');
  server.proc.kill();
  server = startServer();
  await ready();
};
const newKey = () => crypto.randomBytes(24).toString('base64url');
const keyHash = (k) => crypto.createHash('sha256').update(k).digest('base64url');
const sockets = [];
const connect = () => new Promise((res, rej) => {
  const s = io(BASE, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  s.on('connect', () => res(s));
  s.on('connect_error', rej);
});
const next = (s, ev, ms = 1500) => new Promise(res => { const t = setTimeout(() => res(null), ms); s.once(ev, (d) => { clearTimeout(t); res(d ?? {}); }); });
const collect = (s, ev) => { const arr = []; s.on(ev, d => arr.push(d)); return arr; };
const json = async (res) => ({ status: res.status, data: await res.json().catch(() => ({})) });
const post = (p, body, headers = {}) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const createRoom = async () => (await fetch(BASE + '/api/room/create')).json();
const ice = async (key) => (await fetch(BASE + '/api/ice-servers', { headers: key ? { 'X-Client-Key': key } : {} })).json();
const usage = async () => (await fetch(BASE + '/api/usage')).json();
// The pages and apps also name their room in these calls (servers up to 1.8.0 went by it alone; this one goes
// by the key and ignores it), so every call carries a real room id: a key's own, or the first room's
const roomOfKey = new Map();
const sfu = async (key, method, p, body) => json(await fetch(BASE + '/api/sfu' + p, {
  method, headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Client-Key': key } : {}) },
  body: JSON.stringify({ roomId: roomOfKey.get(key) || roomOfKey.get('*'), ...(body || {}) })
}));
const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(150); } return false; };
const OFFER = { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' };
const CANDIDATE = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 };

// ---- The stand-in for the database (error_logs through PostgREST) and for Cloudflare's analytics ----
const db = [];
const rowsOf = (source) => db.filter(r => r.source === source);
const cf = { turnBytes: 1e9, sfuBytes: 2e9, sfuDataset: true, fail: false };
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/graphql') {
      const q = (() => { try { return JSON.parse(body).query || ''; } catch { return ''; } })();
      if (cf.fail) return send(200, { errors: [{ message: 'falha de teste' }] });
      if (q.includes('__type')) return send(200, { data: { __type: { fields: [{ name: 'callsTurnUsageAdaptiveGroups' }, ...(cf.sfuDataset ? [{ name: 'callsUsageAdaptiveGroups' }] : [])] } } });
      const bytes = q.includes('callsTurnUsageAdaptiveGroups') ? cf.turnBytes : cf.sfuBytes;
      return send(200, { data: { viewer: { accounts: [{ usage: [{ sum: { egressBytes: bytes } }] }] } } });
    }
    if (req.method === 'POST') {
      try { db.push({ ...JSON.parse(body), created_at: new Date().toISOString() }); } catch {}
      res.writeHead(201); res.end(); return;
    }
    // Reads: by source (eq. or in.), oldest or newest first, at most 1000 rows a page like PostgREST's max-rows
    const src = url.searchParams.get('source') || '';
    const sources = src.startsWith('eq.') ? [src.slice(3)] : src.startsWith('in.(') ? src.slice(4, -1).split(',') : null;
    let out = db.filter(r => !sources || sources.includes(r.source));
    if ((url.searchParams.get('order') || '').endsWith('.desc')) out = out.slice().reverse();
    const offset = Number(url.searchParams.get('offset')) || 0;
    const limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 1000);
    send(200, out.slice(offset, offset + limit));
  });
});

// ---- Cloudflare's TURN and media server, answered inside the server process (its calls are printed) ----
function fakeCloudflare() {
  const realFetch = globalThis.fetch;
  const { randomBytes } = require('crypto');
  let mid = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (/^http:\/\/127\.0\.0\.1:\d+\//.test(u)) return realFetch(url, opts);
    if (!u.startsWith('https://rtc.live.cloudflare.com/')) throw new Error('teste: chamada para fora da máquina recusada');
    const p = u.slice('https://rtc.live.cloudflare.com/v1'.length);
    const body = opts.body ? JSON.parse(opts.body) : null;
    console.log('FAKECF ' + JSON.stringify({ method: opts.method || 'GET', path: p, body }));
    const answer = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (p.includes('/turn/keys/')) return answer(201, { iceServers: { urls: ['turn:turn.example.test:3478?transport=udp', 'turn:turn.example.test:53?transport=udp'], username: 'u', credential: 'c' } });
    if (p.endsWith('/sessions/new')) return answer(201, { sessionId: randomBytes(16).toString('hex') });
    if (p.endsWith('/tracks/new')) {
      const local = body.tracks[0].location === 'local';
      return answer(200, { tracks: body.tracks.map(t => ({ ...t, mid: t.mid || String(mid++) })), sessionDescription: { type: local ? 'answer' : 'offer', sdp: 'v=0\r\n' }, requiresImmediateRenegotiation: !local });
    }
    if (p.endsWith('/renegotiate')) return answer(200, {});
    if (p.endsWith('/tracks/close')) return answer(200, { tracks: [] });
    return answer(404, { errorCode: 'not_found' });
  };
}

function startServer(extra = {}) {
  const env = {
    ...process.env,
    PORT: String(PORT),
    SUPABASE_URL: `http://127.0.0.1:${FAKE_PORT}`, SUPABASE_SERVICE_ROLE_KEY: 'teste',
    CF_TURN_KEY_ID: 'chave-turn-teste', CF_TURN_API_TOKEN: 'token-teste', TURN_URLS: '', TURN_USERNAME: '', TURN_CREDENTIAL: '',
    CF_SFU_APP_ID: 'app-teste', CF_SFU_APP_SECRET: 'segredo-teste',
    CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CF_ANALYTICS_TOKEN: 'teste',
    CF_GRAPHQL_URL: `http://127.0.0.1:${FAKE_PORT}/graphql`, CF_ANALYTICS_REFRESH_MS: '250',
    TURN_MONTHLY_CAP_GB: '900', ADMIN_KEY: 'chave-admin-teste', TRUST_PROXY: '',
    ERROR_ROWS_PER_HOUR: '8', BAN_ROWS_PER_HOUR: '4', SERVER_STATS_MS: '3600000',
    ...extra
  };
  const proc = spawn(process.execPath, ['-e', `(${fakeCloudflare})(); require(${JSON.stringify(SERVER_FILE)})`], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const s = { proc, cf: [], stderr: '' };
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('FAKECF ')) s.cf.push(JSON.parse(line.slice(7)));
    }
  });
  proc.stderr.on('data', (d) => { s.stderr += d; });
  return s;
}
const alive = async () => { try { return (await fetch(BASE + '/health')).ok; } catch { return false; } };
const ready = () => waitFor(alive, 20000);
const handlerErrors = (s) => (s.stderr.match(/socket [a-z-]+:|uncaughtException|unhandledRejection|route error/g) || []).length;

let server = null;
(async () => {
  await new Promise(r => fake.listen(FAKE_PORT, '127.0.0.1', r));
  server = startServer();
  try {
    check('o servidor de teste sobe', await ready());

    // ------------------------------------------------------------------------------------------------
    await section('Mensagens malformadas (pista 1)');
    const junk = [null, [], 'x', 42, true, { roomId: { toString: 1 } },
      { roomId: 'malformada-1', asHost: { toString: 1 }, name: { toString: 1 }, hostKey: { toString: 1 }, viewerKey: [1], clientKey: { a: 1 }, appVersion: { toString: 1 } },
      { to: { toString: 1 }, offer: { type: { toString: 1 }, sdp: 1 }, answer: [], candidate: { candidate: { toString: 1 } }, sid: { toString: 1 }, hostId: { toString: 1 },
        viewerId: { toString: 1 }, emoji: { toString: 1 }, game: { toString: 1 }, sessionId: { toString: 1 }, tracks: { toString: 1 }, minutes: { valueOf: 1 }, fps: { valueOf: 1 }, limit: { toString: 1 } }];
    const events = ['join-room', 'group-mode', 'kick-host', 'set-name', 'watch', 'reaction', 'viewer-quality', 'host-health', 'kick-viewer', 'clear-bans', 'lock-room',
      'set-game', 'request-offer', 'offer', 'answer', 'ice-candidate', 'sfu-start', 'sfu-stop', 'sfu-fallback', 'host-pause', 'host-resume', 'leave-group'];
    const outsider = await connect();
    const jh = await connect();
    jh.emit('join-room', { roomId: 'malformada-2', asHost: true, hostKey: 'chave-malformada-2', name: 'Dono', clientKey: newKey() });
    const jv = await connect();
    jv.emit('join-room', { roomId: 'malformada-2', asHost: false, name: 'Ana', viewerKey: 'chave-malformada-v' });
    await wait(300);
    for (const s of [outsider, jv, jh]) for (const ev of events) for (const p of junk) s.emit(ev, p);
    await wait(800);
    const survived = await alive();
    check('eventos malformados não derrubam o servidor', survived);
    check('nenhum deles deu erro dentro do servidor', handlerErrors(server) === 0, server.stderr.slice(0, 300));
    if (!survived) await section('(de novo, para as rotas HTTP)');
    // A request the server never answers counts as status 0
    const call = (p) => p.catch(() => ({ status: 0, text: async () => '' }));
    const httpJunk = [
      await call(post('/api/errors', [])), await call(post('/api/errors', { source: { toString: 1 }, message: 'x' })), await call(post('/api/errors', '{"source": ')),
      await call(post('/api/relay-usage', { bytes: { valueOf: 1 } })), await call(post('/api/room/claim', { name: { toString: 1 } })),
      await call(post('/api/admin/close-room', { roomId: { toString: 1 } }, { 'X-Admin-Key': 'chave-admin-teste' })),
      await call(fetch(BASE + '/api/rooms/status?ids[]=a&ids[]=b')), await call(fetch(BASE + '/s/malformada-2?room[]=x')), await call(fetch(BASE + '/room.html?room[]=x')),
      await call(fetch(BASE + '/api/admin/telemetry?minutes[]=1&sources[]=x', { headers: { 'X-Admin-Key': 'chave-admin-teste' } }))
    ];
    const statuses = httpJunk.map(r => r.status);
    check('rotas HTTP respondem a lixo sem erro 500', statuses.every(s => s > 0 && s < 500), statuses.join(','));
    const bad = await (await call(post('/api/errors', '{"source": '))).text();
    check('JSON quebrado tem resposta curta, sem pilha de erro', !/at |\.js:\d/.test(bad), bad.slice(0, 80));
    check('o servidor continua de pé', await alive());

    // ------------------------------------------------------------------------------------------------
    await section('Relay (TURN) só para quem está numa sala (pistas 2 e 3)');
    const r1 = await createRoom();
    const KH = newKey(), KV = newKey();
    roomOfKey.set('*', r1.roomId);
    const H = await connect();
    H.emit('join-room', { roomId: r1.roomId, asHost: true, hostKey: r1.hostKey, appVersion: '1.8.1', name: 'Dono', clientKey: KH });
    const V = await connect();
    V.emit('join-room', { roomId: r1.roomId, asHost: false, name: 'Ana', viewerKey: 'chave-ana-000001', clientKey: KV });
    await wait(400);
    let r = await ice();
    check('sem chave: só STUN', r.hasTurn === false && r.iceServers.every(s => [].concat(s.urls).every(u => !u.startsWith('turn'))), r.turnStatus);
    r = await ice(newKey());
    check('chave de quem não entrou em sala nenhuma: só STUN', r.hasTurn === false);
    r = await ice(KV);
    check('quem assiste numa sala recebe o relay', r.hasTurn === true, r.turnStatus);
    check('sem os endereços na porta 53', r.iceServers.every(s => [].concat(s.urls).every(u => !/:53(\?|$)/.test(u))));
    r = await ice(KH);
    check('quem transmite também', r.hasTurn === true);

    const relay = async (key, bytes) => (await post('/api/relay-usage', { bytes }, key ? { 'X-Client-Key': key } : {})).json();
    const before = (await usage()).estimateGb;
    check('relato de uso sem chave não conta', (await relay(null, 4e9)).counted === false);
    check('relato de quem assiste não conta', (await relay(KV, 4e9)).counted === false);
    check('relato de quem transmite conta', (await relay(KH, 4e9)).counted === true);
    const after = (await usage()).estimateGb;
    check('e conta no máximo o que a sala poderia ter levado', after - before < 0.1, `${before} -> ${after} GB`);

    // ------------------------------------------------------------------------------------------------
    await section('Servidor de mídia (pistas 4, 6 e 7)');
    check('sem chave: recusado', (await sfu(null, 'POST', '/sessions')).status === 403);
    check('com chave de quem não está em sala: recusado', (await sfu(newKey(), 'POST', '/sessions')).status === 403);
    const pub = await sfu(KH, 'POST', '/sessions');
    const SH = pub.data.sessionId;
    check('quem transmite abre sessão', pub.status === 201 && /^[0-9a-f]{32}$/.test(SH || ''), String(pub.status));
    let t = await sfu(KH, 'POST', `/sessions/${SH}/tracks`, { sessionDescription: { type: 'offer', sdp: 'v=0\r\n' }, tracks: [{ location: 'local', mid: '0', trackName: 'video' }, { location: 'local', mid: '1', trackName: 'audio' }] });
    check('e publica nela', t.status === 200, String(t.status));
    const vStart = next(V, 'sfu-start');
    H.emit('sfu-start', { sessionId: SH, tracks: ['video', 'audio'], main: true });
    check('o anúncio chega a quem assiste', (await vStart)?.sessionId === SH);
    const SV = (await sfu(KV, 'POST', '/sessions')).data.sessionId;
    t = await sfu(KV, 'POST', `/sessions/${SV}/tracks`, { sessionDescription: { type: 'offer', sdp: 'v=0\r\n' }, tracks: [{ location: 'local', mid: '0', trackName: 'video' }] });
    check('quem assiste não publica', t.status === 403, String(t.status));
    t = await sfu(KV, 'POST', `/sessions/${SV}/tracks`, { tracks: [{ location: 'remote', sessionId: SH, trackName: 'video' }, { location: 'remote', sessionId: SH, trackName: 'audio' }] });
    check('quem assiste puxa o que foi anunciado na sala', t.status === 200, String(t.status));
    t = await sfu(KV, 'PUT', `/sessions/${SV}/renegotiate`, { sessionDescription: { type: 'answer', sdp: 'v=0\r\n' } });
    check('e renegocia a própria sessão', t.status === 200, String(t.status));
    t = await sfu(KV, 'POST', `/sessions/${SV}/tracks`, { tracks: [{ location: 'remote', sessionId: SH, trackName: 'tela-2' }] });
    check('faixa que ninguém anunciou: recusada', t.status === 403);

    const r2 = await createRoom();
    const KH2 = newKey(), KO = newKey();
    roomOfKey.set(KH2, r2.roomId).set(KO, r2.roomId);
    const H2 = await connect();
    H2.emit('join-room', { roomId: r2.roomId, asHost: true, hostKey: r2.hostKey, appVersion: '1.8.1', name: 'Outro', clientKey: KH2 });
    const O = await connect();
    O.emit('join-room', { roomId: r2.roomId, asHost: false, name: 'Fora', viewerKey: 'chave-fora-000001', clientKey: KO });
    await wait(400);
    const SO = (await sfu(KO, 'POST', '/sessions')).data.sessionId;
    t = await sfu(KO, 'POST', `/sessions/${SO}/tracks`, { tracks: [{ location: 'remote', sessionId: SH, trackName: 'video' }] });
    check('quem está em outra sala não puxa esta transmissão', t.status === 403);
    t = await sfu(KO, 'PUT', `/sessions/${SV}/renegotiate`, { sessionDescription: { type: 'answer', sdp: 'v=0\r\n' } });
    check('nem mexe na sessão de outra pessoa', t.status === 403);
    const oStarts = collect(O, 'sfu-start');
    let refused = next(H2, 'sfu-refused');
    H2.emit('sfu-start', { sessionId: SH, tracks: ['video', 'audio'] });
    check('anunciar a sessão de outra sala é recusado', (await refused)?.sessionId === SH);
    refused = next(H2, 'sfu-refused');
    H2.emit('sfu-start', { sessionId: 'abcdef0123456789abcdef0123456789', tracks: ['video'] });
    check('anunciar uma sessão inventada também', !!(await refused));
    await wait(200);
    check('e ninguém na outra sala recebe esses anúncios', oStarts.length === 0);

    const kicked = next(V, 'kicked');
    H.emit('kick-viewer', { viewerId: V.id, minutes: 10 });
    await kicked;
    await wait(400);
    const closes = server.cf.filter(c => c.path === `/apps/app-teste/sessions/${SV}/tracks/close`);
    check('tirar alguém fecha o que ele puxava do servidor de mídia', closes.length === 1 && closes[0].body.force === true && closes[0].body.tracks.length === 2, JSON.stringify(closes));
    check('e ele perde o relay', (await ice(KV)).hasTurn === false);
    check('e o servidor de mídia', (await sfu(KV, 'POST', '/sessions')).status === 403);
    const made = [];
    for (let i = 0; i < 12; i++) made.push((await sfu(KO, 'POST', '/sessions')).status);
    check('cada pessoa abre no máximo 12 sessões a cada 10 minutos', made.filter(c => c === 201).length === 11 && made[11] === 429, made.join(','));

    // ------------------------------------------------------------------------------------------------
    await section('Dono de sala aleatória (pista 5)');
    const r3 = await createRoom();
    let owner = await connect();
    owner.emit('join-room', { roomId: r3.roomId, asHost: true, hostKey: r3.hostKey, name: 'Dona', clientKey: newKey() });
    await wait(200);
    owner.disconnect();
    await wait(300);
    const thief = await connect();
    let rejected = next(thief, 'host-rejected');
    thief.emit('join-room', { roomId: r3.roomId, asHost: true, name: 'Ladrão' });
    check('sala vazia: sem a chave ninguém assume o link fixo', !!(await rejected));
    rejected = next(thief, 'host-rejected');
    thief.emit('join-room', { roomId: r3.roomId, asHost: true, hostKey: 'outra-chave-qualquer-123', name: 'Ladrão' });
    check('nem com outra chave', !!(await rejected));
    owner = await connect();
    const ownerBack = next(owner, 'room-update');
    rejected = next(owner, 'host-rejected', 800);
    owner.emit('join-room', { roomId: r3.roomId, asHost: true, hostKey: r3.hostKey, name: 'Dona' });
    check('a dona volta com a chave dela', !!(await ownerBack) && !(await rejected));
    const free = 'sala-livre-' + Date.now().toString(36);
    const first = await connect();
    first.emit('join-room', { roomId: free, asHost: true, hostKey: 'chave-primeira-0001', name: 'A' });
    await wait(200);
    first.disconnect();
    await wait(300);
    const second = await connect();
    rejected = next(second, 'host-rejected');
    second.emit('join-room', { roomId: free, asHost: true, hostKey: 'chave-segunda-0001', name: 'B' });
    check('sala livre fica de quem chegou primeiro com chave, mesmo vazia', !!(await rejected));
    check('o dono fica guardado no banco (só o hash da chave)', rowsOf('room-key').some(x => x.room_id === r3.roomId && x.context.keyHash === keyHash(r3.hostKey)) &&
      rowsOf('room-key').some(x => x.room_id === free) && !JSON.stringify(db).includes(r3.hostKey));

    // ------------------------------------------------------------------------------------------------
    await section('Co-host respeita quem foi tirado e a sala trancada (pistas 8 e 15)');
    const r4 = await createRoom();
    const H4 = await connect();
    H4.emit('join-room', { roomId: r4.roomId, asHost: true, hostKey: r4.hostKey, appVersion: '1.8.1', name: 'Dono4', clientKey: newKey() });
    await wait(200);
    H4.emit('group-mode', { enabled: true });
    const W = await connect();
    W.emit('join-room', { roomId: r4.roomId, asHost: false, name: 'W', viewerKey: 'chave-w-000001' });
    await wait(300);
    H4.emit('kick-viewer', { viewerId: W.id, minutes: 10 });
    await wait(300);
    const W2 = await connect();
    rejected = next(W2, 'host-rejected');
    W2.emit('join-room', { roomId: r4.roomId, asHost: true, coHost: true, name: 'W', viewerKey: 'chave-w-000001' });
    check('quem foi tirado não volta como co-host', /tirou você/.test((await rejected)?.reason || ''));
    const X = await connect();
    X.emit('join-room', { roomId: r4.roomId, asHost: false, name: 'X', viewerKey: 'chave-x-000001' });
    await wait(200);
    H4.emit('lock-room', { locked: true });
    await wait(200);
    const C = await connect();
    rejected = next(C, 'host-rejected');
    C.emit('join-room', { roomId: r4.roomId, asHost: true, coHost: true, name: 'C', viewerKey: 'chave-c-000001' });
    check('sala trancada: co-host novo não entra', /trancada/.test((await rejected)?.reason || ''));
    const X2 = await connect();
    let accepted = next(X2, 'cohost-accepted');
    X2.emit('join-room', { roomId: r4.roomId, asHost: true, coHost: true, name: 'X', viewerKey: 'chave-x-000001' });
    check('quem já estava na sala entra como co-host', !!(await accepted));
    X2.disconnect();
    await wait(300);
    const X3 = await connect();
    accepted = next(X3, 'cohost-accepted');
    X3.emit('join-room', { roomId: r4.roomId, asHost: true, coHost: true, name: 'X', viewerKey: 'chave-x-000001' });
    check('e volta depois de a conexão cair', !!(await accepted));
    await wait(200);
    const xOffers = collect(X, 'offer');
    X3.emit('offer', { to: X.id, offer: OFFER, sid: 1 });
    await wait(300);
    check('co-host no grupo manda oferta a quem assiste', xOffers.length === 1);
    H4.emit('kick-host', { hostId: X3.id });
    await wait(200);
    const xIce = collect(X, 'ice-candidate');
    X3.emit('offer', { to: X.id, offer: OFFER, sid: 2 });
    X3.emit('ice-candidate', { to: X.id, candidate: CANDIDATE, sid: 2 });
    X3.emit('sfu-start', { sessionId: SH, tracks: ['video'] });
    await wait(300);
    check('co-host tirado do grupo não manda mais nada', xOffers.length === 1 && xIce.length === 0);

    // ------------------------------------------------------------------------------------------------
    await section('Trocar de sala na mesma conexão (pista 9)');
    const S = await connect();
    S.emit('join-room', { roomId: r2.roomId, asHost: false, name: 'S', viewerKey: 'chave-s-000001' });
    await wait(300);
    const h2Updates = collect(H2, 'room-update');
    const h2Left = collect(H2, 'viewer-left');
    S.emit('join-room', { roomId: r1.roomId, asHost: false, name: 'S', viewerKey: 'chave-s-000001' });
    await wait(400);
    check('quem troca de sala sai da anterior', h2Left.some(l => l.viewerId === S.id) && h2Updates[h2Updates.length - 1]?.viewerCount === 1, JSON.stringify(h2Updates[h2Updates.length - 1]));

    // ------------------------------------------------------------------------------------------------
    await section('Quem assiste não força conexões nem enche a memória de quem transmite (pista 10)');
    const r5 = await createRoom();
    const H5 = await connect();
    H5.emit('join-room', { roomId: r5.roomId, asHost: true, hostKey: r5.hostKey, appVersion: '1.8.1', name: 'Dono5', clientKey: newKey() });
    const KV5 = newKey();
    const V5 = await connect();
    V5.emit('join-room', { roomId: r5.roomId, asHost: false, name: 'V5', viewerKey: 'chave-v5-000001', clientKey: KV5 });
    await wait(400);
    const joined = collect(H5, 'viewer-joined');
    for (let i = 0; i < 3; i++) V5.emit('join-room', { roomId: r5.roomId, asHost: false, name: 'V5', viewerKey: 'chave-v5-000001', clientKey: KV5 });
    await wait(300);
    check('repetir a entrada não faz quem transmite refazer a conexão', joined.length === 0, `${joined.length}`);
    const needs = collect(H5, 'viewer-needs-p2p');
    for (let i = 0; i < 10; i++) V5.emit('sfu-fallback', { hostId: H5.id });
    await wait(300);
    check('pedidos de conexão direta são limitados', needs.length === 6, `${needs.length}`);
    const h5Ice = collect(H5, 'ice-candidate');
    V5.emit('ice-candidate', { to: H5.id, candidate: { candidate: 'x'.repeat(5000) }, sid: 1 });
    V5.emit('ice-candidate', { to: H5.id, candidate: 123, sid: 1 });
    V5.emit('ice-candidate', { to: H5.id, candidate: CANDIDATE, sid: 1 });
    await wait(300);
    check('candidato fora do formato não chega a quem transmite', h5Ice.length === 1, `${h5Ice.length}`);
    const dropped = next(V5, 'disconnect');
    V5.emit('ice-candidate', { to: H5.id, candidate: { candidate: 'x'.repeat(200000) }, sid: 1 });
    check('mensagem gigante derruba só quem mandou', !!(await dropped) && (await fetch(BASE + '/health')).ok && H5.connected);

    // ------------------------------------------------------------------------------------------------
    await section('Lacunas apontadas pelo crítico');
    const r7 = await createRoom();
    const H7 = await connect();
    H7.emit('join-room', { roomId: r7.roomId, asHost: true, hostKey: r7.hostKey, appVersion: '1.8.1', name: 'Dono7' });
    const A = await connect();
    A.emit('join-room', { roomId: r7.roomId, asHost: false, name: 'A', viewerKey: 'chave-a7-000001' });
    await wait(300);
    const B = await connect();
    B.emit('join-room', { roomId: A.id, asHost: false, name: 'B', viewerKey: 'chave-b7-000001' });
    await wait(300);
    const bOffers = collect(B, 'offer');
    const aOffer = next(A, 'offer');
    H7.emit('offer', { to: A.id, offer: OFFER, sid: 1 });
    check('a oferta chega a quem assiste', !!(await aOffer));
    await wait(200);
    check('sala com o mesmo nome do id de alguém não recebe as mensagens dele', bOffers.length === 0);
    const r8 = await createRoom();
    const H8 = await connect();
    H8.emit('join-room', { roomId: r8.roomId, asHost: true, hostKey: r8.hostKey, name: 'Antigo' }); // apps before 1.3.1 say no version
    const V8 = await connect();
    V8.emit('join-room', { roomId: r8.roomId, asHost: false, name: 'V8', viewerKey: 'chave-v8-000001' });
    await wait(300);
    const lines = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF ' + Array.from({ length: 60 }, (_, i) => 96 + i).join(' ')];
    while (lines.join('\r\n').length < 59000) lines.push('a=fmtp:96 ' + 'x'.repeat(40) + ' profile-level-id');
    const t0 = Date.now();
    const v8Offer = next(V8, 'offer', 3000);
    H8.emit('offer', { to: V8.id, offer: { type: 'offer', sdp: lines.join('\r\n') }, sid: 1 });
    const gotOffer = await v8Offer;
    check('oferta grande e estranha passa sem travar o servidor', !!gotOffer && Date.now() - t0 < 1000, `${Date.now() - t0} ms`);

    // ------------------------------------------------------------------------------------------------
    await section('Registros anônimos (pistas 11, 20 e 21)');
    const report = (body) => post('/api/errors', body);
    await report({ source: 'viewer', message: 'teste @everyone e @here', room_id: 'x' });
    await report({ source: 'viewer-stats', message: 'quality', context: { avgFps: 30, diag: '<b>compre já</b>' } });
    await report({ source: 'viewer-stats', message: 'quality', context: { avgFps: 30, diag: 'network-loss' } });
    // The app's own process once logged a path with the Windows account name in it
    await report({ source: 'main', message: 'Audio capture spawn error: spawn C:\\Users\\Fulano de Tal\\AppData\\Local\\Programs\\screen-share-app\\resources\\native\\AudioCapture.exe ENOENT',
      stack: 'Error: x\n    at y (file:///C:/Users/fulano/AppData/Local/Programs/screen-share-app/resources/app.asar/src/main.js:1:1)\n    at z (/Users/fulana/Applications/FrogShare.app/Contents/Resources/app.asar/src/main.js:2:2)' });
    await wait(200);
    const msg = db.find(x => x.source === 'viewer' && x.message.startsWith('teste'));
    check('@everyone e @here não chamam o canal inteiro', !!msg && !/@everyone|@here/.test(msg.message), msg?.message);
    const pathRow = db.find(x => x.source === 'main');
    check('caminho da pasta do usuário chega sem o nome da conta', !!pathRow && !/fulan/i.test(pathRow.message + pathRow.stack) &&
      pathRow.message.includes('C:\\Users\\***\\AppData') && pathRow.stack.includes('C:/Users/***/AppData') && pathRow.stack.includes('/Users/***/Applications'), pathRow?.message);
    const stats = rowsOf('viewer-stats');
    check('motivo de travamento desconhecido não é gravado', stats.some(x => x.context.diag === null) && !stats.some(x => /compre/.test(JSON.stringify(x.context))));
    check('motivo conhecido é gravado', stats.some(x => x.context.diag === 'network-loss'));
    check('ninguém grava donos de sala pelo site', (await report({ source: 'room-key', message: 'x', room_id: 'y', context: { keyHash: 'z' } })).status === 403);
    check('contexto grande demais é recusado', (await report({ source: 'viewer', message: 'x', context: { big: 'x'.repeat(9000) } })).status === 413);
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await report({ source: 'viewer', message: 'enchendo ' + i })).status);
    const anon = db.filter(x => ['viewer', 'viewer-stats', 'main'].includes(x.source)).length;
    check('os registros anônimos têm teto por hora (8 neste teste)', codes.filter(c => c === 429).length === 4 && anon === 8, `${codes.join(',')}; ${anon} gravados`);

    // ------------------------------------------------------------------------------------------------
    await section('Administração e prévia do link (pistas 18 e 22)');
    const longId = 'sala-' + 'x'.repeat(55);
    const L = await connect();
    L.emit('join-room', { roomId: longId, asHost: true, hostKey: 'chave-longa-0000001', name: 'Longa' });
    await wait(200);
    const close = (roomId, key = 'chave-admin-teste') => post('/api/admin/close-room', { roomId }, { 'X-Admin-Key': key });
    check('fechar sala sem a chave de admin: recusado', (await close(longId, 'chave-errada')).status === 401);
    const closed = await json(await close(longId));
    check('id de 60 caracteres fecha a sala certa', closed.status === 200 && closed.data.hadHost === true, JSON.stringify(closed.data));
    check('id inválido é recusado em vez de cortado', (await close('x'.repeat(65))).status === 400);
    const r9 = await createRoom();
    const P = await connect();
    P.emit('join-room', { roomId: r9.roomId, asHost: true, hostKey: r9.hostKey, appVersion: '1.8.1', name: "Igor $& $' $`" });
    await wait(200);
    P.emit('set-game', { game: 'Jogo $1 $$' });
    await wait(200);
    const html = await (await fetch(BASE + '/s/' + r9.roomId)).text();
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1];
    check('$ no nome aparece como foi digitado', title === 'Igor $&amp; $&#39; $` está ao vivo no FrogShare', title);
    check('e no jogo, sem repetir pedaços da página', (html.match(/<title>/g) || []).length === 1 && html.includes('Jogando Jogo $1 $$.'));

    // ------------------------------------------------------------------------------------------------
    await section('Banimentos não enchem o banco (pista 16)');
    const r10 = await createRoom();
    const H10 = await connect();
    H10.emit('join-room', { roomId: r10.roomId, asHost: true, hostKey: r10.hostKey, appVersion: '1.8.1', name: 'Dono10' });
    const banKeys = [1, 2, 3, 4].map(i => `chave-ban-00000${i}`);
    const banned = [];
    for (const k of banKeys) {
      const s = await connect();
      s.emit('join-room', { roomId: r10.roomId, asHost: false, name: 'Fulano', viewerKey: k });
      banned.push(s);
    }
    await wait(400);
    for (const s of banned) H10.emit('kick-viewer', { viewerId: s.id, minutes: 60 });
    await wait(400);
    check('linhas de banimento por hora têm teto (4 neste teste)', rowsOf('room-ban').length === 4, `${rowsOf('room-ban').length}`);
    let stillOut = 0;
    for (const k of banKeys) {
      const s = await connect();
      const out = next(s, 'kicked');
      s.emit('join-room', { roomId: r10.roomId, asHost: false, name: 'Fulano', viewerKey: k });
      if (await out) stillOut++;
    }
    check('mesmo assim todos ficam fora', stillOut === 4, `${stillOut}`);

    // ------------------------------------------------------------------------------------------------
    await section('Limite do mês e números da Cloudflare (pistas 3, 4 e 13)');
    cf.turnBytes = 950e9;
    check('o número novo da Cloudflare chega', await waitFor(async () => (await usage()).usedGb > 900));
    r = await ice(KH);
    check('passou do limite: sem relay, mesmo para quem está na sala', r.hasTurn === false && /limite/.test(r.turnStatus), r.turnStatus);
    check('e sem servidor de mídia', (await (await fetch(BASE + '/api/sfu/status')).json()).enabled === false);
    check('nem sessões novas', (await sfu(KH, 'POST', '/sessions')).status === 503);
    cf.turnBytes = 1e9;
    await waitFor(async () => (await usage()).usedGb < 900);
    cf.fail = true;
    await wait(400);
    await usage();
    await wait(300);
    const u = await usage();
    check('Cloudflare fora do ar: vale o último número dela, não a estimativa', u.source === 'cloudflare' && Math.abs(u.usedGb - 3) < 0.01 && !!u.official.error, JSON.stringify({ usedGb: u.usedGb, source: u.source, error: u.official.error }));
    cf.fail = false;

    // ------------------------------------------------------------------------------------------------
    await section('Depois de reiniciar (pistas 5, 12, 13 e 17)');
    // More than one page of stored owners, names and bans: the newest ones must come back too
    for (let i = 0; i < 1200; i++) db.push({ source: 'room-key', room_id: `pag-${String(i).padStart(4, '0')}`, context: { keyHash: keyHash(`chave-pag-${i}`) }, created_at: new Date().toISOString() });
    for (let i = 0; i < 1100; i++) db.push({ source: 'room-name', room_id: `nome-${String(i).padStart(4, '0')}`, context: { keyHash: keyHash(`chave-nome-${i}`) }, created_at: new Date().toISOString() });
    for (let i = 0; i < 1100; i++) db.push({ source: 'room-ban', room_id: 'pag-bans', context: { keyHash: keyHash(`chave-pb-${String(i).padStart(4, '0')}`), until: Date.now() + 3600000 }, created_at: new Date().toISOString() });
    for (const s of sockets) s.disconnect();
    server.proc.kill();
    await new Promise(res => server.proc.once('exit', res));
    cf.fail = true;
    server = startServer({ TRUST_PROXY: '0' });
    check('o servidor sobe de novo', await ready());
    const back = await connect();
    rejected = next(back, 'host-rejected');
    back.emit('join-room', { roomId: r3.roomId, asHost: true, hostKey: 'chave-de-outro-123', name: 'Ladrão' });
    check('o dono da sala aleatória continua valendo', !!(await rejected));
    rejected = next(back, 'host-rejected');
    back.emit('join-room', { roomId: 'pag-1199', asHost: true, hostKey: 'chave-errada-1199', name: 'Ladrão' });
    check('os donos além da primeira página também', !!(await rejected));
    const pagOwner = await connect();
    rejected = next(pagOwner, 'host-rejected', 800);
    pagOwner.emit('join-room', { roomId: 'pag-1199', asHost: true, hostKey: 'chave-pag-1199', name: 'Dono' });
    check('e o dono de verdade entra', !(await rejected));
    const claim = await post('/api/room/claim', { name: 'nome-1099' });
    check('nomes além da primeira página continuam tomados', claim.status === 409, String(claim.status));
    const pb = await connect();
    const pbOut = next(pb, 'kicked');
    pb.emit('join-room', { roomId: 'pag-bans', asHost: false, name: 'Fora', viewerKey: 'chave-pb-1099' });
    check('banimentos além da primeira página continuam valendo', !!(await pbOut));
    const wBack = await connect();
    const wOut = next(wBack, 'kicked');
    wBack.emit('join-room', { roomId: r4.roomId, asHost: false, name: 'W', viewerKey: 'chave-w-000001' });
    check('e o banimento feito antes de reiniciar também', !!(await wOut));
    const u2 = await usage();
    check('sem a Cloudflare, vale o último número dela guardado no banco', u2.source === 'cloudflare' && Math.abs(u2.usedGb - 3) < 0.01, JSON.stringify({ usedGb: u2.usedGb, source: u2.source }));
    const H1 = await connect();
    H1.emit('join-room', { roomId: r1.roomId, asHost: true, hostKey: r1.hostKey, appVersion: '1.8.1', name: 'Dono', clientKey: KH });
    await wait(200);
    refused = next(H1, 'sfu-refused');
    H1.emit('sfu-start', { sessionId: SH, tracks: ['video', 'audio'], main: true });
    check('a sessão de antes de reiniciar é recusada (quem transmite volta ao direto)', (await refused)?.sessionId === SH);
    cf.fail = false;
    cf.sfuDataset = false;
    const off = await waitFor(async () => {
      await usage();
      const st = await (await fetch(BASE + '/api/sfu/status')).json();
      return st.enabled === false && /desconhecido/.test(st.reason);
    });
    check('sem o uso do servidor de mídia na conta da Cloudflare, ele não liga', off);
    const creates = [];
    for (let i = 0; i < 21; i++) creates.push((await fetch(BASE + '/api/room/create', { headers: { 'X-Forwarded-For': `198.51.100.${i}` } })).status);
    check('TRUST_PROXY=0: X-Forwarded-For inventado não escapa do limite', creates[20] === 429 && creates.slice(0, 20).every(c => c === 200), creates.join(','));
    check('nenhum erro dentro do servidor nesta rodada', handlerErrors(server) === 0, server.stderr.slice(0, 300));
  } catch (err) {
    console.error(err);
    fail++;
  } finally {
    for (const s of sockets) s.disconnect();
    server.proc.kill();
    fake.close();
  }
  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})();
