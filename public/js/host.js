// ======== Error Reporting ========
let _signalUrl = null;
async function getSignalUrl() {
  if (!_signalUrl) _signalUrl = await window.electronAPI.getSignalServer();
  return _signalUrl;
}

// 'wgc' or 'dxgi' once main has said which capturer this launch uses (see fastCapture below)
let captureModeLabel = null;
// ...or 'native' while the picture on air comes from the direct capture (see NativeScreenSource)
function captureLabel() {
  try {
    if (localStream?.getVideoTracks()[0]?.sourceTrack?.native) return 'native';
  } catch {}
  return captureModeLabel;
}
function reportError(message, stack, context) {
  getSignalUrl().then(url => {
    fetch(`${url}/api/errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'host',
        level: 'error',
        message: String(message).slice(0, 2000),
        stack: stack ? String(stack).slice(0, 5000) : null,
        context: { ...(context || {}), capture: captureLabel() },
        room_id: roomId,
        app_version: '1.8.11',
        user_agent: navigator.userAgent
      })
    }).catch(() => {});
  }).catch(() => {});
}

window.onerror = (msg, src, line, col, err) => {
  reportError(`${msg} at ${src}:${line}:${col}`, err?.stack);
};
window.onunhandledrejection = (e) => {
  const err = e.reason;
  reportError(err?.message || String(err), err?.stack, { type: 'unhandledrejection' });
};

// ======== State ========
let selectedSourceId = null;
let selectedPid = null;
let localStream = null;
let audioContext = null;
let audioWorkletNode = null;
let socket = null;
const peerConnections = new Map();
// Offers still waiting for the ICE servers: viewerId -> token of the newest attempt. 'viewer-left' and
// pausing drop the token, so a viewer that left meanwhile never gets a peer that nothing would close.
const pendingOffers = new Map();
let offerSeq = 0;
let roomId = null;
// Proves to the server that this app created the room, so nobody else can take it over as host
let hostKey = null;
let signalServer = '';
let isStreaming = false;
let starting = false; // the start button was pressed and the stream isn't on yet

// Group streaming: the room owner can let up to 3 friends stream in the same room, and viewers pick
// whose screen to watch. A friend's app joins as a guest, opened by the site's "Compartilhar minha
// tela aqui" (frogshare://share?room=...).
const group = { enabled: false, guestRoom: null, slot: 0, ownerName: '', hosts: [] };
// Viewers watching someone else in a group room don't need our video meanwhile: viewerId -> false
const viewerWatch = new Map();
const NICK_KEY = 'fs-nickname';
function nickname() {
  try { return (localStorage.getItem(NICK_KEY) || '').trim().slice(0, 24); } catch { return ''; }
}

const randomKey = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63]).join('');
// A key for this run of the app alone, sent when joining and with the calls that use the relay or the
// media server: the server lets only people in a room use those, and knows who asks by it (from 1.8.1)
const clientKey = randomKey(32);
// Streaming in a friend's group goes by a key the app keeps, as a viewer's page does: someone the owner
// removed can't come back through the group, and a locked room lets in only those it already knows
const VIEWER_ID_KEY = 'fs-viewer-key';
function appViewerKey() {
  let key = '';
  try { key = localStorage.getItem(VIEWER_ID_KEY) || ''; } catch {}
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) {
    key = randomKey(18);
    try { localStorage.setItem(VIEWER_ID_KEY, key); } catch {}
  }
  return key;
}

const FALLBACK_ICE = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }]
};
let iceCache = { config: null, fetchedAt: 0, turn: false };
let icePending = null;

// TURN credentials come from the signaling server so they can rotate without an app update. The server
// hands them only to someone in a room, and they expire: an answer with them is kept for an hour, one
// without them for a few seconds (asked before joining, or while the relay was off).
function getIceConfig() {
  const maxAge = iceCache.turn ? 3600000 : 20000;
  if (iceCache.config && Date.now() - iceCache.fetchedAt < maxAge) return Promise.resolve(iceCache.config);
  icePending = icePending || (async () => {
    try {
      const url = await getSignalUrl();
      const res = await fetch(`${url}/api/ice-servers`, { headers: { 'X-Client-Key': clientKey } });
      const data = await res.json();
      iceCache = { config: { iceServers: data.iceServers }, fetchedAt: Date.now(), turn: !!data.hasTurn };
      return iceCache.config;
    } catch {
      return iceCache.config || FALLBACK_ICE;
    }
  })().finally(() => { icePending = null; });
  return icePending;
}

// The other side's candidates as they come through the server: type and protocol only, never addresses.
// Once a link reads 'failed', Chromium has dropped its candidate pairs and every remote candidate with
// them, so getStats alone never said whether the viewer's candidates arrived at all.
function noteRemoteCandidate(pc, candidate) {
  const parts = typeof candidate?.candidate === 'string' ? candidate.candidate.split(' ') : [];
  const i = parts.indexOf('typ');
  if (i < 0 || !parts[i + 1]) return;
  pc.signaled = pc.signaled || new Set();
  if (pc.signaled.size < 12) pc.signaled.add(`${parts[i + 1]}/${String(parts[2] || '?').toLowerCase()}`);
}

async function iceDiagnostics(peer) {
  const out = { local: [], remote: [], pairs: [] };
  try {
    const stats = await peer.getStats();
    for (const r of stats.values()) {
      if (r.type === 'local-candidate') out.local.push(`${r.candidateType}/${r.protocol}`);
      else if (r.type === 'remote-candidate') out.remote.push(`${r.candidateType}/${r.protocol}`);
      else if (r.type === 'candidate-pair') out.pairs.push(r.state);
    }
  } catch {}
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])];
  out.signaled = [...(peer.signaled || [])];
  out.signaling = peer.signalingState;
  out.gathering = peer.iceGatheringState;
  return out;
}

// Measured on Electron 33/Windows: only H264 Main reaches the GPU encoder (Media Foundation/NVENC);
// Constrained Baseline and High fall back to OpenH264 on the CPU, which competes with the game.
function preferH264(sdp) {
  const lines = sdp.split('\r\n');
  const videoMLine = lines.findIndex(l => l.startsWith('m=video'));
  if (videoMLine === -1) return sdp;

  let end = lines.length;
  const h264Payloads = [];
  for (let i = videoMLine + 1; i < lines.length; i++) {
    if (lines[i].startsWith('m=')) { end = i; break; }
    const match = lines[i].match(/^a=rtpmap:(\d+)\s+H264\//i);
    if (match) h264Payloads.push(match[1]);
  }
  if (h264Payloads.length === 0) return sdp;

  const rank = {};
  for (const pt of h264Payloads) rank[pt] = 2;
  for (let i = videoMLine + 1; i < end; i++) {
    const f = lines[i].match(/^a=fmtp:(\d+) .*profile-level-id=([0-9a-f]{2})/i);
    if (f && f[1] in rank) {
      const profile = f[2].toLowerCase();
      rank[f[1]] = profile === '4d' ? 0 : profile === '64' ? 1 : 2;
    }
  }
  h264Payloads.sort((a, b) => rank[a] - rank[b]);

  const parts = lines[videoMLine].split(' ');
  const header = parts.slice(0, 3);
  const payloads = parts.slice(3);
  const reordered = [
    ...h264Payloads,
    ...payloads.filter(p => !h264Payloads.includes(p))
  ];
  lines[videoMLine] = [...header, ...reordered].join(' ');
  return lines.join('\r\n');
}

// Applied to the remote answer: the sender's encoder reads these from the remote description.
// Without a start bitrate WebRTC ramps up from ~300kbps and the first seconds look blurry.
function tuneAnswerSdp(sdp) {
  const lines = sdp.split('\r\n');
  const videoPts = new Set();
  const opusPts = new Set();
  let section = '';
  for (const l of lines) {
    if (l.startsWith('m=')) section = l.slice(2, 7);
    const m = l.match(/^a=rtpmap:(\d+) ([\w-]+)\//);
    if (!m) continue;
    if (section === 'video' && /^(H264|VP8|VP9|AV1)$/i.test(m[2])) videoPts.add(m[1]);
    if (section === 'audio' && /^opus$/i.test(m[2])) opusPts.add(m[1]);
  }
  return lines.map(l => {
    const m = l.match(/^a=fmtp:(\d+) (.*)$/);
    if (!m) return l;
    if (videoPts.has(m[1]) && !m[2].includes('x-google-start-bitrate')) {
      return l + ';x-google-start-bitrate=4000;x-google-min-bitrate=1000;x-google-max-bitrate=20000';
    }
    if (opusPts.has(m[1]) && !m[2].includes('stereo=')) {
      return l + ';stereo=1;sprop-stereo=1;maxaveragebitrate=128000';
    }
    return l;
  }).join('\r\n');
}

// ======== DOM ========
const panelSetup = document.getElementById('panel-setup');
const panelStreaming = document.getElementById('panel-streaming');
const sourceGrid = document.getElementById('source-grid');
const sessionList = document.getElementById('session-list');
const sessionsContainer = document.getElementById('audio-sessions-container');
const btnStart = document.getElementById('btn-start');
const btnStop = document.getElementById('btn-stop');
const btnRefreshSources = document.getElementById('btn-refresh-sources');
const btnRefreshAudio = document.getElementById('btn-refresh-audio');
const btnCopyCode = document.getElementById('btn-copy-code');
const btnCopyLink = document.getElementById('btn-copy-link');
const localPreview = document.getElementById('local-preview');

// A live preview repainting next to a game makes G-SYNC/FreeSync refresh swing, which VA panels
// show as whole-screen brightness flicker; only render it while this window has focus.
// document.hasFocus() stays true while a game is in the foreground, so focus comes from BrowserWindow events
let windowFocused = true;
function syncPreview() {
  const want = localStream && windowFocused && !document.hidden ? localStream : null;
  if (localPreview.srcObject !== want) localPreview.srcObject = want;
}
window.electronAPI.onWindowFocus((focused) => {
  windowFocused = focused;
  syncPreview();
  // The title bar dims like Windows' own while another window is in front
  document.documentElement.classList.toggle('window-inactive', !focused);
});
document.addEventListener('visibilitychange', syncPreview);
const roomCodeEl = document.getElementById('room-code');
const viewerCountEl = document.getElementById('viewer-count');
const streamStatsEl = document.getElementById('stream-stats');
const audioModeRadios = document.querySelectorAll('input[name="audio-mode"]');
const roomBar = document.getElementById('room-bar');
const roomCodeBar = document.getElementById('room-code-bar');
const viewerCountBar = document.getElementById('viewer-count-bar');
const btnCopyCodeBar = document.getElementById('btn-copy-code-bar');

function showToast(msg) {
  // One at a time: a new message replaces the one on screen instead of piling on top of it
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

// Section heading in the screen lists, with an optional plain-language hint after it
function sourceSectionLabel(text, hint) {
  const label = document.createElement('div');
  label.className = 'source-section-label';
  label.textContent = text;
  if (hint) label.append(Object.assign(document.createElement('span'), { className: 'source-section-hint', textContent: hint }));
  return label;
}

// Programs show up by their process name, which for games often isn't the name people know
// (Deadlock ran as "project8"). Known ones get their real name; the rest keep the process name.
const APP_NAMES = {
  deadlock: 'Deadlock', project8: 'Deadlock', 'league of legends': 'League of Legends', leagueclientuxrender: 'Cliente do LoL',
  leagueclientux: 'Cliente do LoL', cs2: 'Counter-Strike 2', 'valorant-win64-shipping': 'Valorant',
  r5apex: 'Apex Legends', 'r5apex_dx12': 'Apex Legends', 'fortniteclient-win64-shipping': 'Fortnite',
  rocketleague: 'Rocket League', overwatch: 'Overwatch 2', dota2: 'Dota 2', gta5: 'GTA V',
  'gta5_enhanced': 'GTA V', eldenring: 'Elden Ring', javaw: 'Minecraft', minecraft: 'Minecraft',
  robloxplayerbeta: 'Roblox', msedge: 'Microsoft Edge', chrome: 'Google Chrome', brave: 'Brave',
  firefox: 'Firefox', opera: 'Opera', spotify: 'Spotify', discord: 'Discord', vlc: 'VLC'
};
function appName(processName) {
  const raw = String(processName || '');
  return APP_NAMES[raw.toLowerCase()] || raw;
}

// Games whose name viewers may see next to the stream ("Igor · Deadlock"). Only these, by process
// name: a window title can carry anything (a chat, a document's name), so it never leaves the PC.
const GAME_NAMES = {
  deadlock: 'Deadlock', project8: 'Deadlock', 'league of legends': 'League of Legends', cs2: 'Counter-Strike 2',
  'valorant-win64-shipping': 'Valorant', r5apex: 'Apex Legends', r5apex_dx12: 'Apex Legends',
  'fortniteclient-win64-shipping': 'Fortnite', rocketleague: 'Rocket League', overwatch: 'Overwatch 2',
  dota2: 'Dota 2', gta5: 'GTA V', gta5_enhanced: 'GTA V', eldenring: 'Elden Ring', nightreign: 'Elden Ring Nightreign',
  javaw: 'Minecraft', minecraft: 'Minecraft', robloxplayerbeta: 'Roblox', 'marvel-win64-shipping': 'Marvel Rivals',
  rainbowsix: 'Rainbow Six Siege', rainbowsix_vulkan: 'Rainbow Six Siege', cod: 'Call of Duty', tslgame: 'PUBG',
  wow: 'World of Warcraft', cyberpunk2077: 'Cyberpunk 2077', bg3: "Baldur's Gate 3", bg3_dx11: "Baldur's Gate 3",
  helldivers2: 'Helldivers 2', 'palworld-win64-shipping': 'Palworld', 'deadbydaylight-win64-shipping': 'Dead by Daylight',
  pathofexile_x64: 'Path of Exile', pathofexilesteam: 'Path of Exile', pathofexile2: 'Path of Exile 2',
  'warframe.x64': 'Warframe', fallguys_client_game: 'Fall Guys', sekiro: 'Sekiro', darksoulsiii: 'Dark Souls III',
  hollow_knight: 'Hollow Knight', terraria: 'Terraria', 'stardew valley': 'Stardew Valley', 'among us': 'Among Us',
  discovery: 'The Finals', 'deltaforce-win64-shipping': 'Delta Force', witcher3: 'The Witcher 3', rdr2: 'Red Dead Redemption 2',
  sotgame: 'Sea of Thieves', forzahorizon5: 'Forza Horizon 5', eurotrucks2: 'Euro Truck Simulator 2',
  ffxiv_dx11: 'Final Fantasy XIV', genshinimpact: 'Genshin Impact', starrail: 'Honkai: Star Rail',
  zenlesszonezero: 'Zenless Zone Zero', 'osu!': 'osu!', fc25: 'EA Sports FC 25', fc26: 'EA Sports FC 26',
  'pioneergame': 'Arc Raiders', 'tarkov': 'Escape from Tarkov', 'escapefromtarkov': 'Escape from Tarkov',
  hogwartslegacy: 'Hogwarts Legacy', 'monsterhunterwilds': 'Monster Hunter Wilds', 'brawlhalla': 'Brawlhalla',
  'smite2-win64-shipping': 'Smite 2', 'tf_win64': 'Team Fortress 2', 'left4dead2': 'Left 4 Dead 2', 'rust': 'Rust'
};
const gameNameFor = (processName) => GAME_NAMES[String(processName || '').toLowerCase()] || null;

function getAudioMode() {
  return document.querySelector('input[name="audio-mode"]:checked').value;
}

// ======== Source Selection ========
const sourceSignature = (sources) => sources.map(s => s.id).sort().join('|');

async function loadSources({ silent = false } = {}) {
  if (!silent) sourceGrid.innerHTML = '<div class="loading">Procurando janelas…</div>';
  const scroll = sourceGrid.scrollTop;
  const sources = await window.electronAPI.getSources();
  refreshPermissions();
  liveLists.sourceSig = sourceSignature(sources);
  sources.forEach(s => knownSources.set(s.id, s));
  // The window that was picked may have closed (the game was quit)
  if (selectedSourceId && !sources.some(s => s.id === selectedSourceId)) {
    selectedSourceId = null;
    updateStartButton();
  }

  const screens = sources.filter(s => s.isScreen);
  const windows = sources.filter(s => !s.isScreen);

  sourceGrid.innerHTML = '';

  if (screens.length > 0) {
    sourceGrid.appendChild(sourceSectionLabel('Telas inteiras', SCREENS_HINT));

    screens.forEach(source => {
      const item = createSourceItem(source);
      sourceGrid.appendChild(item);
    });

    sourceGrid.appendChild(sourceSectionLabel('Janelas', WINDOWS_HINT));
  }

  windows.forEach(source => {
    const item = createSourceItem(source);
    sourceGrid.appendChild(item);
  });
  sourceGrid.scrollTop = scroll;
  pickGameWindow(windows);
}

// A game goes out best from its own window. Streaming Path of Exile 2 (Ryzen 5 5600X, RTX 3060 Ti, 2026-12-15),
// the game's own counter fell 16-18% while the whole screen went out and 1.5-9% while only its window did, against
// the minutes just before and after without streaming. FrogShare's own work was the same either way, but with the
// whole screen the game's GPU sat less busy (79% against 87% with the window): the game waited, most likely on
// Windows putting the whole screen together for the capture.
const SCREENS_HINT = 'mostra tudo o que aparece nela';
const WINDOWS_HINT = 'melhor para jogos: pesa menos no jogo';

// ======== The game, already picked ========
// With a known game open (GAME_NAMES), its window comes picked on the setup screen, so going live with it is one
// click; its sound follows as with a click (followWindowAudio). Only while nothing is picked: a click wins, before
// or after. Each window's program is asked once (one helper run each), one at a time, stopping at the first game.
const gamePick = { owners: new Map(), running: false, next: null };

async function pickGameWindow(windows) {
  // A newer list while one is being looked at: it's looked at right after (a game that just opened is in it)
  gamePick.next = windows;
  if (gamePick.running) return;
  gamePick.running = true;
  try {
    while (gamePick.next) {
      const list = gamePick.next;
      gamePick.next = null;
      // Windows that are gone are forgotten
      const ids = new Set(list.map(w => w.id));
      for (const id of gamePick.owners.keys()) if (!ids.has(id)) gamePick.owners.delete(id);
      for (const source of list) {
        if (selectedSourceId || isStreaming || gamePick.next) break;
        if (!gamePick.owners.has(source.id)) {
          const owner = await window.electronAPI.getWindowOwner(source.id).catch(() => null);
          gamePick.owners.set(source.id, owner?.name || '');
        }
        const game = gameNameFor(gamePick.owners.get(source.id));
        // A click while the program was looked up wins
        if (!game || selectedSourceId || isStreaming) continue;
        // One notice for both: the sound's own would replace this one a moment later
        const withSound = await pickSource(source, { announce: false }).catch(() => false);
        // Clicked away meanwhile (the check above stops), or the window closed: a newer list is looked at
        if (selectedSourceId !== source.id) break;
        // Path of Exile and Path of Exile 2 share a program name on Steam: a short title tells them apart
        const shown = source.name?.startsWith(game) && source.name.length <= game.length + 3 ? source.name : game;
        showToast(withSound ? `${shown} está aberto: a janela e o som do jogo já estão escolhidos.`
          : `${shown} está aberto: a janela do jogo já está escolhida.`);
        return;
      }
    }
  } finally {
    gamePick.running = false;
  }
}

// What is picked on the setup screen, by a click or by pickGameWindow. Resolves true when the window's sound
// came along (followWindowAudio).
function pickSource(source, { announce = true } = {}) {
  sourceGrid.querySelectorAll('.source-item').forEach(el => el.classList.toggle('selected', el.dataset.sourceId === source.id));
  selectedSourceId = source.id;
  updateStartButton();
  return followWindowAudio(source, { announce });
}

function createSourceItem(source, onClick) {
  const item = document.createElement('div');
  item.className = 'source-item' + (source.id === selectedSourceId ? ' selected' : '');
  item.dataset.sourceId = source.id;

  let thumb;
  if (source.minimized) {
    // No picture of a minimized window: it comes on once it's back on screen
    thumb = document.createElement('div');
    thumb.className = 'source-thumb is-minimized';
    thumb.append(Object.assign(document.createElement('b'), { textContent: 'Minimizada' }),
      Object.assign(document.createElement('span'), { textContent: 'aparece quando você voltar para ela' }));
  } else {
    thumb = document.createElement('img');
    thumb.className = 'source-thumb';
    thumb.src = source.thumbnail;
    thumb.alt = source.name;
  }

  const label = document.createElement('div');
  label.className = 'source-label';
  if (source.appIcon) {
    const icon = document.createElement('img');
    icon.src = source.appIcon;
    label.appendChild(icon);
  }
  const name = document.createElement('span');
  name.title = source.name;
  name.textContent = source.name;
  label.appendChild(name);

  item.append(thumb, label);
  item.addEventListener('click', onClick || (() => pickSource(source)));
  return item;
}

// ======== Audio Sessions ========
function sessionRow(session) {
  const span = (className, text) => Object.assign(document.createElement('span'), { className, textContent: text });
  const active = session.state === 'active';
  const name = span('session-name', appName(session.name));
  name.title = `${session.name} (processo ${session.pid})`;
  return [
    name,
    span('session-state ' + (active ? 'active' : 'inactive'), active ? 'Tocando' : 'Em silêncio')
  ];
}

const audioSignature = (sessions) => (sessions || []).map(s => `${s.pid}:${s.name}:${s.state}`).join('|');

// ======== Sound that follows the window ========
// Picking a game's window also picks the game's sound, unless a sound was already chosen by hand.
// Matched by the same process, then one of its child processes (games and browsers often play
// audio from a helper), then the same program name. If the game isn't making sound yet, the pick
// happens as soon as its session shows up.
const audioFollow = { owner: null, sourceId: null, autoPicked: false };

function matchOwnerSession(owner, sessions) {
  const name = (owner.name || '').toLowerCase();
  return sessions.find(s => s.pid === owner.pid)
    || sessions.find(s => owner.descendants?.includes(s.pid))
    || (name && sessions.find(s => String(s.name).toLowerCase() === name))
    || null;
}

function applyAudioFollow(sessions, { announce = true } = {}) {
  const { owner } = audioFollow;
  if (!owner || audioFollow.sourceId !== selectedSourceId || getAudioMode() !== 'process') return false;
  if (selectedPid && !audioFollow.autoPicked) return false;
  const session = matchOwnerSession(owner, sessions || []);
  if (!session || session.pid === selectedPid) return false;
  selectedPid = session.pid;
  audioFollow.autoPicked = true;
  updateStartButton();
  if (announce) showToast(`O som do ${appName(session.name)} foi escolhido junto com a janela.`);
  return true;
}

// Resolves true when the window's program's sound was picked along with it
async function followWindowAudio(source, { announce = true } = {}) {
  audioFollow.owner = null;
  audioFollow.sourceId = source.id;
  if (source.isScreen) return false;
  const owner = await window.electronAPI.getWindowOwner(source.id);
  // Another window may have been picked while this was being looked up
  if (!owner || audioFollow.sourceId !== source.id) return false;
  audioFollow.owner = owner;
  if (!applyAudioFollow(audioFollow.lastSessions, { announce })) return false;
  loadAudioSessions({ silent: true, result: { sessions: audioFollow.lastSessions } });
  return true;
}

async function loadAudioSessions({ silent = false, result = null } = {}) {
  if (!silent) sessionList.innerHTML = '<div class="loading">Procurando apps com som…</div>';
  result = result || await window.electronAPI.listAudioSessions();
  liveLists.audioSig = audioSignature(result.sessions);
  audioFollow.lastSessions = result.sessions || [];
  // The picked window's program may have only just started playing sound
  applyAudioFollow(audioFollow.lastSessions);
  // The app that was picked may have closed
  if (selectedPid && !(result.sessions || []).some(s => s.pid === selectedPid)) {
    selectedPid = null;
    updateStartButton();
  }

  if (result.error) {
    sessionList.replaceChildren(Object.assign(document.createElement('div'), { className: 'empty', textContent: 'Erro: ' + result.error }));
    return;
  }

  const sessions = result.sessions || [];
  if (sessions.length === 0) {
    sessionList.innerHTML = '<div class="empty">Nenhum app tocando som agora. Abra o jogo ou a música e toque em Atualizar.</div>';
    return;
  }

  sessionList.innerHTML = '';
  sessions.forEach(session => {
    const item = document.createElement('div');
    item.className = 'session-item' + (session.pid === selectedPid ? ' selected' : '');
    item.append(...sessionRow(session));
    item.addEventListener('click', () => {
      document.querySelectorAll('.session-item.selected').forEach(el => el.classList.remove('selected'));
      item.classList.add('selected');
      selectedPid = session.pid;
      audioFollow.autoPicked = false;
      updateStartButton();
    });
    sessionList.appendChild(item);
  });
}

// ======== Audio Mode Toggle ========
audioModeRadios.forEach(radio => {
  radio.addEventListener('change', () => {
    const mode = getAudioMode();
    sessionsContainer.style.display = mode === 'process' ? '' : 'none';
    renderExcludeDiscord();
    selectedPid = null;
    document.querySelectorAll('.session-item.selected').forEach(el => el.classList.remove('selected'));
    updateStartButton();
  });
});

// What still has to be picked before a stream can start, or null when it's ready
function missingForStart() {
  if (!selectedSourceId) {
    return { section: sourceGrid.closest('.step'), message: 'Escolha a tela ou a janela que você quer mostrar.' };
  }
  if (getAudioMode() === 'process' && !selectedPid) {
    return { section: sessionList.closest('.step'), message: 'Escolha o app do som que vai junto, ou marque "Todo o PC" ou "Sem som".' };
  }
  return null;
}

// The button stays clickable while something is missing (it only looks inactive), so a click can
// say what's missing instead of doing nothing
function updateStartButton() {
  btnStart.setAttribute('aria-disabled', String(!!missingForStart()));
}

function flagMissing({ section, message }) {
  showToast(message);
  section.scrollIntoView({ behavior: 'smooth', block: 'center' });
  section.classList.remove('needs-attention');
  void section.offsetWidth; // restart the nudge if it's clicked again
  section.classList.add('needs-attention');
  // The nudge is brief; the highlight lingers long enough to find the spot
  clearTimeout(section.attentionTimer);
  section.attentionTimer = setTimeout(() => section.classList.remove('needs-attention'), 2500);
}

// ======== AudioWorklet for process audio ========
// Ring buffer with a latency cap: capture and AudioContext clocks drift apart,
// so without dropping old samples the audio slowly falls behind the video.
const WORKLET_CODE = `
class PCMProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const ch = options.processorOptions.channels;
    this.channels = ch;
    this.capacity = Math.ceil(sampleRate * 0.5) * ch;
    this.ring = new Float32Array(this.capacity);
    this.readPos = 0;
    this.available = 0;
    this.target = Math.ceil(sampleRate * 0.03) * ch;
    this.max = Math.ceil(sampleRate * 0.08) * ch;
    this.primed = false;
    this.port.onmessage = (e) => this.push(e.data);
  }

  skip(n) {
    n = Math.min(this.available, Math.ceil(n / this.channels) * this.channels);
    this.readPos = (this.readPos + n) % this.capacity;
    this.available -= n;
  }

  push(data) {
    let len = data.length;
    let src = 0;
    if (len > this.capacity) { src = len - this.capacity; len = this.capacity; }
    if (this.available + len > this.capacity) this.skip(this.available + len - this.capacity);

    const writePos = (this.readPos + this.available) % this.capacity;
    const first = Math.min(len, this.capacity - writePos);
    this.ring.set(data.subarray(src, src + first), writePos);
    if (first < len) this.ring.set(data.subarray(src + first, src + len), 0);
    this.available += len;

    if (this.available > this.max) this.skip(this.available - this.target);
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const frames = out[0].length;
    const ch = this.channels;

    if (!this.primed && this.available >= this.target) this.primed = true;
    const n = this.primed ? Math.min(frames, Math.floor(this.available / ch)) : 0;

    let r = this.readPos;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++) {
        if (c < out.length) out[c][i] = this.ring[r];
        if (++r === this.capacity) r = 0;
      }
    }
    for (let c = 0; c < out.length; c++) out[c].fill(0, n);

    this.readPos = r;
    this.available -= n * ch;
    if (n < frames) this.primed = false;
    return true;
  }
}
registerProcessor('pcm-processor', PCMProcessor);
`;

async function createAudioTrackFromProcess(sampleRate, channels) {
  audioContext = new AudioContext({ sampleRate, latencyHint: 'interactive' });

  const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  await audioContext.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  audioWorkletNode = new AudioWorkletNode(audioContext, 'pcm-processor', {
    numberOfInputs: 0,
    outputChannelCount: [channels],
    processorOptions: { channels }
  });

  const destination = audioContext.createMediaStreamDestination();
  audioWorkletNode.connect(destination);

  window.electronAPI.onAudioData((data) => {
    if (audioWorkletNode) {
      audioWorkletNode.port.postMessage(data, [data.buffer]);
    }
  });

  const track = destination.stream.getAudioTracks()[0];
  track.contentHint = 'music';
  return track;
}

// ======== Room Management (persistent) ========
// guestRoom: the friend's room this start was for, read when the start button was pressed (an invite that
// arrives later can't move the stream), or null for our own room
async function ensureRoom(guestRoom = group.guestRoom) {
  // Socket.IO reconnects on its own; recreating here would orphan viewers in the old room
  if (roomId && socket) return;

  signalServer = await window.electronAPI.getSignalServer();
  const asGuest = !!guestRoom;
  if (asGuest) {
    roomId = guestRoom;
    hostKey = null;
  } else {
    // The same room every time, so the link friends saved keeps working (see "fixed link" below)
    const r = await fixedRoom();
    roomId = r.roomId;
    hostKey = r.hostKey;
  }

  socket = io(signalServer);
  const joinAsHost = () => {
    if (asGuest) {
      socket.emit('join-room', { roomId, asHost: true, coHost: true, appVersion, name: nickname(), viewerKey: appViewerKey(), clientKey });
    } else {
      socket.emit('join-room', { roomId, asHost: true, appVersion, hostKey, name: nickname(), clientKey });
      // A restarted server forgets the room; bring the group and the lock back with it
      if (group.enabled) socket.emit('group-mode', { enabled: true });
      if (roomLocked) socket.emit('lock-room', { locked: true });
    }
    // The server forgets the SFU session when the host socket drops. A restarted server doesn't know the
    // session at all and answers 'sfu-refused' (see there).
    if (sfu.active) socket.emit('sfu-start', { sessionId: sfu.sessionId, tracks: sfu.tracks, main: sfu.main });
    viewerListPrimed = false;
    icePrimed = false;
    sendGame();
  };
  let icePrimed = false;
  socket.on('connect', joinAsHost);

  let rejectedOnce = false;
  socket.on('host-rejected', ({ reason, group: isGroup }) => {
    if (isGroup && group.guestRoom) {
      showToast(reason || 'O servidor não aceitou esta sala.');
      if (isStreaming) pauseStreaming();
      else exitGuestMode();
      return;
    }
    reportError('Host join rejected', null, { roomId });
    // Our fixed room went to someone else (a server restart and an unlucky claim): take a new one, once
    if (group.guestRoom || rejectedOnce) { showToast(reason || 'O servidor não aceitou esta sala.'); return; }
    rejectedOnce = true;
    createRoom().then(r => {
      roomId = r.roomId;
      hostKey = r.hostKey;
      roomCodeEl.textContent = roomId;
      roomCodeBar.textContent = roomId;
      renderLinkCard();
      joinAsHost();
      showToast('O link da sala mudou. Copie o novo para os seus amigos.');
    }).catch(() => showToast(reason || 'O servidor não aceitou esta sala.'));
  });

  // Who's watching (with ids, for removing someone), their reactions and "Economizar dados"
  socket.on('viewer-list', ({ viewers, banned } = {}) => {
    const previous = viewerList;
    viewerList = Array.isArray(viewers) ? viewers : [];
    bannedCount = Number(banned) || 0;
    renderViewerList();
    // The first list after joining is everyone already there, not people arriving
    if (viewerListPrimed) announceViewers(previous, viewerList);
    viewerListPrimed = true;
  });
  socket.on('reaction', ({ emoji, name, hostId } = {}) => {
    if (hostId && hostId !== socket.id) return;
    reactionCounts.set(emoji, (reactionCounts.get(emoji) || 0) + 1);
    renderReactions();
    overlayEvent({ emoji, text: `${emoji} ${name || 'Sapo'}` });
  });
  socket.on('viewer-quality', ({ viewerId, low } = {}) => {
    if (!viewerId) return;
    if (low) lowViewers.add(viewerId);
    else lowViewers.delete(viewerId);
    applySenderLimits();
  });

  socket.on('cohost-accepted', ({ slot, ownerName }) => {
    group.slot = slot;
    group.ownerName = ownerName || '';
    renderGroupUi();
  });

  // The owner removed us, closed the group or the room closed
  socket.on('group-ended', ({ reason } = {}) => {
    if (!group.guestRoom) return;
    showToast(reason || 'A transmissão em grupo terminou.');
    if (isStreaming) pauseStreaming();
    else exitGuestMode();
  });

  socket.on('viewer-watch', ({ viewerId, video }) => {
    if (video) viewerWatch.delete(viewerId);
    else viewerWatch.set(viewerId, false);
    applyWatch(viewerId);
  });

  socket.on('viewer-joined', async ({ viewerId }) => {
    // In SFU mode the server points the viewer at the published tracks instead
    if (isStreaming && localStream && !sfu.active) {
      await createOfferForViewer(viewerId);
    }
  });

  socket.on('viewer-needs-p2p', async ({ viewerId, reason }) => {
    if (!isStreaming || !localStream) return;
    noteSfuDecodeFailure(viewerId, reason);
    // Its direct connection from before the switch may still be live: keep it rather than renegotiate
    const existing = peerConnections.get(viewerId);
    if (existing && existing.connectionState === 'connected') {
      existing.keepDirect = true;
      return;
    }
    await createOfferForViewer(viewerId);
  });

  socket.on('viewer-left', ({ viewerId }) => {
    pendingOffers.delete(viewerId);
    lowViewers.delete(viewerId);
    const pc = peerConnections.get(viewerId);
    if (pc) pc.close();
    peerConnections.delete(viewerId);
    viewerWatch.delete(viewerId);
  });

  socket.on('answer', async ({ from, answer, sid }) => {
    const pc = peerConnections.get(from);
    if (!pc || pc.signalingState !== 'have-local-offer' || typeof answer?.sdp !== 'string') return;
    // An answer to a superseded offer carries the wrong ICE credentials and would wedge the new peer.
    // The viewer's page always says which offer it answers.
    if (sid !== pc.sid) return;
    try {
      await pc.setRemoteDescription({ type: answer.type, sdp: tuneAnswerSdp(answer.sdp) });
      for (const c of pc.pendingIce.splice(0)) pc.addIceCandidate(c).catch(() => {});
    } catch (err) {
      console.error('setRemoteDescription failed', err);
      reportError('setRemoteDescription failed: ' + err.message, err.stack, { from });
    }
  });

  socket.on('ice-candidate', ({ from, candidate, sid }) => {
    const pc = peerConnections.get(from);
    if (!pc || sid !== pc.sid) return;
    noteRemoteCandidate(pc, candidate);
    if (pc.remoteDescription) pc.addIceCandidate(candidate).catch(() => {});
    else if (pc.pendingIce.length < MAX_PENDING_ICE) pc.pendingIce.push(candidate);
  });

  // A restarted server doesn't know the media server session we announced again: viewers can't be pointed
  // at it, so everyone gets a direct link and the media server comes back later with a new session
  socket.on('sfu-refused', ({ sessionId } = {}) => {
    if (!sfu.active || sessionId !== sfu.sessionId) return;
    reportError('SFU session refused by the server', null, { viewers: roomViewerCount });
    sfu.cooldownUntil = Date.now() + 60000;
    stopSfu(false);
    if (!isStreaming || !localStream) return;
    for (const v of viewerList) if (v?.id && !peerConnections.has(v.id)) createOfferForViewer(v.id);
  });

  socket.on('room-update', ({ viewerCount: count, group: groupOn, hosts, locked }) => {
    // In the room now: the relay is ready before the first viewer's offer needs it
    if (!icePrimed) { icePrimed = true; getIceConfig(); }
    roomViewerCount = count;
    group.hosts = Array.isArray(hosts) ? hosts : [];
    if (!group.guestRoom) group.enabled = !!groupOn;
    if (typeof locked === 'boolean' && !group.guestRoom) { roomLocked = locked; lockToggle.checked = locked; }
    renderGroupUi();
    viewerCountEl.textContent = `${count} assistindo`;
    viewerCountBar.textContent = `${count} assistindo`;
  });

  roomCodeBar.textContent = roomId;
  roomBar.style.display = '';
}

// ======== Quality presets ========
const QUALITY_KEY = 'ss-quality';
const quality = { res: '1080', fps: 60 };
try { Object.assign(quality, JSON.parse(localStorage.getItem(QUALITY_KEY)) || {}); } catch {}

// The preset is a 16:9 box the picture fits in, whatever its shape. Capping only the height sent an
// ultrawide 2560x1080 whole at "1080p": 16.6 Mbps, more than an RX 590's encoder kept up with (it fell to
// 640x270 on the CPU and looped). In the box it goes as 1920x810.
const PRESET_BOX = { 720: [1280, 720], 1080: [1920, 1080] };
// Always even, like the worker's (see its targetSize)
function targetSize(w, h) {
  if (!w || !h) return { w, h };
  const box = PRESET_BOX[quality.res];
  const s = box ? Math.min(1, box[0] / w, box[1] / h) : 1;
  if (s >= 1) return { w: Math.max(2, w - (w % 2)), h: Math.max(2, h - (h % 2)) };
  return { w: Math.round(w * s / 2) * 2, h: Math.round(h * s / 2) * 2 };
}

// The fps in use: the preset's, or a step lower while the PC can't keep up (see "Load" below). cap is that
// step (60 or 30); a cap left unset means 30.
const autoFps = { active: false, cap: 0, overTicks: 0, retryAt: 0, backoffMs: 3 * 60000, lastOffAt: 0 };
const effFps = () => (autoFps.active ? Math.min(autoFps.cap || 30, quality.fps) : quality.fps);
const workerQuality = () => ({ ...quality, fps: effFps() });
// What a Chromium capture is asked for: twice what the stream sends, and the worker keeps the frames it needs
// (see its tokens). Chromium passes a frame only if it comes at least 1/fps after the last one it passed, so
// asking for exactly the stream's fps halved a game a little faster than it: 60 fps with a game at 64 went
// out as 32 (a live session), and 30 fps as 21. At twice the stream's fps even the worst case, a game just
// faster than that, still fills the stream. A window redrawn at 240 Hz came through at 240 when asked for 240
// (measured 2026-12-12), so 120 fps asks for 240. The direct capture sends at the stream's fps by itself.
const captureFps = (source) => (source?.native ? effFps() : Math.min(240, Math.max(90, effFps() * 2)));

// The GPU's maker, for what its encoder takes well (see bitsPerPixel): first the GPU Chromium draws with, then
// the encoder a link names once one does (a laptop can encode on its other GPU)
const gpuBrand = { name: null };
const brandOf = (s) => (/\bamd|radeon/i.test(s || '') ? 'amd' : /nvidia|geforce|quadro/i.test(s || '') ? 'nvidia' : /intel/i.test(s || '') ? 'intel' : null);
window.electronAPI?.getAppHealth?.().then((h) => { gpuBrand.name = gpuBrand.name || brandOf(h?.gpu?.model); }).catch(() => {});

// Bits per pixel per frame for fast-moving game content on H264, by the frame rate the bitrate is for. At
// 0.075 (9.3 Mbps for 1080p60) the encoder sat at the cap in nearly every session, so fast motion in games
// turned to blocks; 0.1 gives 1080p60 12.4 Mbps. At 30 fps each frame moves twice as far and needs more (0.13,
// 1080p30 8.1 Mbps); at 120 half as far, so about 1.4 times the 60 fps rate keeps the same look (0.07, 1080p120
// 17.4 Mbps). In between it goes in a straight line.
// An AMD encoder leaves frames out once each gets more than about 0.075, with no limit reported. Over a week of
// streams (to 2026-12-15) it sent fewer than 80% of the frames it was given in 7% of the minutes below 0.075,
// 26% at 0.1-0.13, 42% at 0.13-0.17 and 62% above; NVIDIA 7-10% up to 0.17 and 32% above.
const AMD_BPP = 0.075;
function bitsPerPixel(fps) {
  const bpp = fps <= 30 ? 0.13 : fps <= 60 ? 0.13 - 0.03 * (fps - 30) / 30 : Math.max(0.07, 0.1 - 0.03 * (fps - 60) / 60);
  return gpuBrand.name === 'amd' ? Math.min(AMD_BPP, bpp) : bpp;
}
// The bitrate for `fps` frames a second at the chosen size; with no fps given, the most the choice sends
function presetBitrate(fps = effFps()) {
  const { w, h } = targetSize(
    pipe.srcW || Math.round(screen.width * devicePixelRatio),
    pipe.srcH || Math.round(screen.height * devicePixelRatio)
  );
  return Math.round(Math.min(25e6, Math.max(3e6, w * h * fps * bitsPerPixel(fps))));
}

// ======== Bitrate for the frames really sent ========
// A game slower than the choice (35 fps on 60) got 60's bitrate spread over 35 frames, each one twice the bits
// planned, and the more bits each frame gets, the more frames the encoder leaves out (see bitsPerPixel). So the
// links are capped for the frames the stream really sends: up at once when more come, down a step at a time,
// and small changes leave the cap alone.
// Measured over a week of streams (to 2026-12-15) in the same situation, a game slower than its choice or a
// stream stuck at 30: AMD sent fewer than 80% of its frames in 6-8% of the minutes below 0.1 bits per pixel
// per frame and in 57-64% above 0.15; NVIDIA 8% and 28% while the game kept up.
const liveFps = { value: 0, outFrames: 0, at: 0 };
function noteLiveFps(steady) {
  const now = performance.now();
  const secs = (now - liveFps.at) / 1000;
  const sent = (pipe.outFrames - liveFps.outFrames) / secs;
  liveFps.outFrames = pipe.outFrames;
  liveFps.at = now;
  // The first look, a page that stalled, or frames that don't follow the stream's pace: a still or slowly
  // changing screen sends few, and so do the "já volto" cards. Capping those would only make the first
  // seconds of motion blocky.
  if (!steady || !(secs > 0.5 && secs < 10)) return;
  const want = Math.min(effFps(), Math.max(20, sent * 1.1));
  if (!liveFps.value || want > liveFps.value * 1.05) liveFps.value = want;
  else if (want < liveFps.value * 0.85) liveFps.value = Math.max(want, liveFps.value * 0.85);
}
const bitsFps = () => (liveFps.value ? Math.min(effFps(), liveFps.value) : effFps());
const liveBitrate = () => presetBitrate(bitsFps());

// Everything that follows the fps in use: the worker's choice of frames, what the capture is asked for, each
// link's frame rate and bitrate, and the Qualidade panel
function applyFps() {
  // The bitrate starts from the new choice and follows what's measured from here
  Object.assign(liveFps, { value: 0, outFrames: pipe.outFrames, at: performance.now() });
  const track = localStream?.getVideoTracks()[0];
  track?.pipelineWorker?.postMessage({ quality: workerQuality() });
  const source = track?.sourceTrack;
  const asked = source?.applyConstraints({ frameRate: { ideal: captureFps(source), max: captureFps(source) } }).catch(() => {});
  applySenderLimits();
  renderQualityControls();
  return asked;
}

// ======== A PC that encodes on the CPU ========
// Some PCs have no GPU encoder Chromium will use, and every link goes out on OpenH264, on the CPU, at whatever
// was chosen. In host-stats (2026-12-23/24) an Intel UHD PC sent 1080p120 that way to two viewers, 455 of its
// 455 link-minutes: 23-24 ms of encoding per frame, one link held at 720p by the CPU, the other at 1080p.
// Measured with Chromium's hardware encoding off (Ryzen 5 5600X, a game-like 2560x1440 canvas at 60 fps, two
// viewers): 1080p120 sent 47-52 fps at 13-16 ms per frame, the links held at 720p by the CPU 51-84% of the
// time, until it fell to 30 by itself (see "Load"); 720p60 sent 60 at 6-9 ms, with a third less CPU. On two of
// its cores 34-38 fps against 59. With another program busy on the PC (the LoL client), 1080p120 on two cores
// sent 17 fps at 47 ms per frame and each viewer was frozen 11-12 s out of 30, where 720p60 went to 30 with
// 0-1 freeze. A 24 fps film: 13 ms per frame at 1080p, 6 at 720p.
// So there a stream starts at 720p and at most 60 fps, and the hint says why. The saved choice isn't touched,
// and a choice made by hand on such a PC is kept, now and on later launches (the hint then says what it costs).
const CPU_PRESET = { res: '720', fps: 60 };
const CPU_CHOICE_KEY = 'ss-quality-cpu';
// active: the lighter preset is in force, standing in for `saved`; chosen: a preset was picked by hand here
const cpuEncoder = { active: false, saved: null, chosen: false };
try { cpuEncoder.chosen = localStorage.getItem(CPU_CHOICE_KEY) === '1'; } catch {}
// Known once Chromium has said whether it encodes on the GPU here, or a link was seen on it (see encoderHeal)
const cpuOnly = () => encoderHeal.probed && !encoderHeal.gpuSeen;
const heavierThanCpuPreset = (q) => q.res !== CPU_PRESET.res || q.fps > CPU_PRESET.fps;
function updateCpuPreset() {
  const want = cpuOnly() && !cpuEncoder.chosen && heavierThanCpuPreset(cpuEncoder.saved || quality);
  if (want === cpuEncoder.active) { renderQualityControls(); return; }
  if (want) {
    cpuEncoder.saved = { res: quality.res, fps: quality.fps };
    Object.assign(quality, { res: CPU_PRESET.res, fps: Math.min(quality.fps, CPU_PRESET.fps) });
  } else {
    Object.assign(quality, cpuEncoder.saved);
    cpuEncoder.saved = null;
  }
  cpuEncoder.active = want;
  // A new preset starts over at its own fps, like one chosen by hand
  Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000 });
  applyFps();
}

const qualityHint = document.getElementById('quality-hint');
const qualitySection = document.getElementById('quality-section');
function renderQualityControls() {
  document.querySelectorAll('input[name="q-res"]').forEach(r => { r.checked = r.value === quality.res; });
  document.querySelectorAll('input[name="q-fps"]').forEach(r => { r.checked = Number(r.value) === quality.fps; });
  const mbps = (presetBitrate() / 1e6).toFixed(0);
  qualityHint.textContent = autoFps.active
    ? `Em ${effFps()} fps por enquanto: o PC está ocupado com o jogo e assim a imagem fica estável. Volta a ${quality.fps} sozinho.`
    : cpuEncoder.active
      ? `Em ${CPU_PRESET.res}p e ${quality.fps} fps: neste PC quem comprime o vídeo é o processador, não a placa de vídeo, e acima disso a imagem trava. Se escolher outra qualidade, ela fica.`
      : cpuOnly() && heavierThanCpuPreset(quality)
        ? `até ~${mbps} Mbps de upload por pessoa. Neste PC quem comprime o vídeo é o processador: se a imagem travar, use ${CPU_PRESET.res}p e ${CPU_PRESET.fps} fps.`
        : quality.fps > 60
          ? `até ~${mbps} Mbps de upload por pessoa. Sai com o fps do jogo, até 120.`
          : `até ~${mbps} Mbps de upload por pessoa`;
}

document.querySelectorAll('input[name="q-res"], input[name="q-fps"]').forEach(input => {
  input.addEventListener('change', async () => {
    if (input.name === 'q-res') quality.res = input.value;
    else quality.fps = Number(input.value);
    // Picked by hand, from what was shown: the lighter preset is now only where this choice started, and on a PC
    // that encodes on the CPU the choice stays from now on
    cpuEncoder.active = false;
    cpuEncoder.saved = null;
    if (cpuOnly()) {
      cpuEncoder.chosen = true;
      try { localStorage.setItem(CPU_CHOICE_KEY, '1'); } catch {}
    }
    try { localStorage.setItem(QUALITY_KEY, JSON.stringify(quality)); } catch {}
    // A choice made by hand starts over at the preset
    if (input.name === 'q-fps') Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000 });
    await applyFps();
  });
});

// ======== Direct screen capture (Windows before 11 24H2) ========
// There Chromium captures a whole screen at ~32 fps at most, whatever the stream asks for (see main.js).
// The helper copies the screen on the GPU and sends every new picture, up to the stream's fps; the frames
// arrive here one by one. This stands in for the captured track: the redraw pipeline reads it, the
// quality controls set its fps, and stopping it stops the helper. The mouse isn't in the picture.
const nativeCapture = { supported: false, recommended: false, forced: false, wanted: true, off: false, losses: 0 };
const NATIVE_CAPTURE_KEY = 'fs-native-capture';
try { nativeCapture.wanted = localStorage.getItem(NATIVE_CAPTURE_KEY) !== '0'; } catch {}
const nativeSources = new Map();

class NativeScreenSource extends EventTarget {
  constructor(info, fps) {
    super();
    this.native = true;
    this.id = info.id;
    this.kind = 'video';
    this.readyState = 'live';
    this.contentHint = 'motion';
    this.settings = { width: info.width, height: info.height, frameRate: fps, displaySurface: 'monitor' };
    this.worker = null;
    // Frames with the worker, by timestamp: each settles once the worker closed it (see closeFrame there)
    this.pending = new Map();
    this.keeper = null;
    nativeSources.set(this.id, this);
  }
  getSettings() { return { ...this.settings }; }
  async applyConstraints(constraints) {
    const fps = constraints?.frameRate?.max || constraints?.frameRate?.ideal;
    if (!fps || this.readyState !== 'live') return;
    this.settings.frameRate = fps;
    await window.electronAPI.setNativeCaptureFps(this.id, fps);
  }
  attach(worker) { this.worker = worker; }
  push(frame) {
    if (this.readyState !== 'live' || !this.worker) { frame.close(); return; }
    const ts = frame.timestamp;
    return new Promise((resolve) => {
      this.pending.set(ts, resolve);
      try {
        this.worker.postMessage({ nativeFrame: frame }, [frame]);
      } catch {
        this.pending.delete(ts);
        try { frame.close(); } catch {}
        resolve();
      }
    });
  }
  ack(ts) {
    const resolve = this.pending.get(ts);
    if (!resolve) return;
    this.pending.delete(ts);
    resolve();
  }
  // The worker finished: whatever it still had is let go
  detach() {
    this.worker = null;
    for (const resolve of this.pending.values()) resolve();
    this.pending.clear();
  }
  stop() {
    if (this.readyState === 'ended') return;
    this.readyState = 'ended';
    nativeSources.delete(this.id);
    this.keeper?.stop();
    window.electronAPI.stopNativeCapture(this.id).catch(() => {});
    // The worker draws what it already has, then ends the track
    this.worker?.postMessage({ nativeEnd: true });
  }
}

window.electronAPI.onNativeFrame?.((id, frame) => {
  const source = nativeSources.get(id);
  if (!source) { frame.close(); return; }
  return source.push(frame);
});

// The helper stopped on its own (the screen changed resolution, went away for good, or the helper died):
// the same screen is captured again, by Chromium after the third time in a session
window.electronAPI.onNativeCaptureEnded?.(async ({ id, reason }) => {
  const source = nativeSources.get(id);
  if (!source) return;
  source.stop();
  if (++nativeCapture.losses >= 3) nativeCapture.off = true;
  const live = localStream?.getVideoTracks()[0];
  if (!isStreaming || live?.sourceTrack !== source) return;
  try {
    await switchVideo(sourceById(currentSource.id));
  } catch (err) {
    reportError('Direct capture ended and capturing the screen again failed: ' + err.message, err.stack, { reason });
    pauseStreaming();
  }
});

function useNativeCapture(sourceId) {
  return nativeCapture.supported && (nativeCapture.recommended || nativeCapture.forced) && nativeCapture.wanted
    && !nativeCapture.off && String(sourceId).startsWith('screen:') && typeof MediaStreamTrackGenerator !== 'undefined';
}

// null: Chromium captures this one (main reports why the direct capture couldn't start)
async function captureScreenDirectly(sourceId) {
  if (!useNativeCapture(sourceId)) return null;
  const fps = effFps();
  const result = await window.electronAPI.startNativeCapture({ displayId: sourceById(sourceId).displayId, fps })
    .catch((err) => ({ error: err.message }));
  if (!result || result.error) return null;
  const source = new NativeScreenSource(result, fps);
  source.keeper = keepEncoderStatsVisible(sourceId);
  return source;
}

// Chromium tells which encoder a link uses, and whether it's on the GPU, only while the page itself is
// capturing something (camera or screen). With the direct capture nothing is: the stuck-encoder repair
// and the stream reports went blind (measured). So a Chromium capture of the same screen stays open next
// to it, at 1 fps and tiny, and is never sent anywhere. Where the direct capture is offered, Chromium's own
// is the old DXGI one, which then reads the screen once a second.
function keepEncoderStatsVisible(sourceId) {
  const keeper = { track: null, stopped: false, stop() { this.stopped = true; this.track?.stop(); } };
  withCaptureLock(async () => {
    if (keeper.stopped) return;
    await window.electronAPI.setCaptureSource(sourceId);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'never', frameRate: { max: 1 }, width: { max: 320 }, height: { max: 180 } }, audio: false
    });
    keeper.track = stream.getVideoTracks()[0];
    if (keeper.stopped) keeper.track.stop();
  }).catch(() => {});
  return keeper;
}

// Main hands over the source set just before, so two captures starting at once must not interleave
let captureLock = Promise.resolve();
function withCaptureLock(fn) {
  const run = captureLock.then(fn, fn);
  // One that never answers mustn't hold the next ones forever
  captureLock = Promise.race([run.catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
  return run;
}

// ======== Capture video (cursor hidden) ========
async function captureVideo(sourceId) {
  const direct = await captureScreenDirectly(sourceId);
  if (direct) return gpuBackedTrack(direct);
  const stream = await withCaptureLock(async () => {
    await window.electronAPI.setCaptureSource(sourceId);
    return navigator.mediaDevices.getDisplayMedia({
      // Keeps the mouse out of the stream, so a fullscreen game shows only its own crosshair. Electron 33
      // ignored this and drew the cursor; 44 honours it for both window and screen capture (measured).
      video: { cursor: 'never', frameRate: { ideal: captureFps(), max: captureFps() } },
      audio: false
    });
  });
  const source = stream.getVideoTracks()[0];
  // Never more than what was picked: a window asked for and a whole screen handed back goes nowhere
  if (String(sourceId).startsWith('window:') && source.getSettings().displaySurface === 'monitor') {
    stream.getTracks().forEach(t => t.stop());
    throw new Error('veio a tela inteira em vez da janela escolhida, então nada foi transmitido');
  }
  // 'detail' puts the encoder in screencast mode, which drops frames to keep text sharp
  source.contentHint = 'motion';
  return gpuBackedTrack(source);
}

// A window that exists but is minimized can't be captured until it's back on screen
async function isMinimizedWindow(sourceId) {
  if (!String(sourceId || '').startsWith('window:') || !window.electronAPI.getWindowState) return false;
  const state = await window.electronAPI.getWindowState(sourceId).catch(() => null);
  return !!state?.minimized;
}

// Desktop capture yields CPU-side ARGB frames, which Chromium's hardware encoder rejects,
// so WebRTC silently falls back to OpenH264 (~50ms/frame at 1080p, stealing CPU from the game).
// Redrawing each frame on a GPU canvas produces texture-backed frames that NVENC/AMF/QSV accept.
// Stream-based (not requestAnimationFrame) so it keeps running while the window is minimized.
// Downscaling and the fps cap happen here too, so the encoder never sees frames it would discard.
const pipe = {
  inFrames: 0, outFrames: 0, busyMs: 0, srcW: 0, srcH: 0, outW: 0, outH: 0,
  bursts: 0, pacerDropped: 0, maxGapMs: 0, longGaps: 0, maxQueue: 0,
  // Frames that only repeat the last picture while the screen is still (see the worker's keepAlive)
  repeats: 0,
  // Frames the worker didn't draw because the encoder's side was behind (see the worker's credits)
  skipped: 0,
  // How long each frame took to go into the encoder's track (Chromium converts it on the GPU first)
  writes: 0, writeMs: 0, writeMsMax: 0, slowWrites: 0
};
function notePipeWrite(ms) {
  pipe.writes++;
  pipe.writeMs += ms;
  if (ms > pipe.writeMsMax) pipe.writeMsMax = ms;
  if (ms > 1000 / effFps()) pipe.slowWrites++;
}

// With a game holding the GPU this pipeline stalls for tens of ms and then hands over the
// frames it buffered almost at once. The encoder is still busy with the first, so libwebrtc
// silently discards the rest: a live session captured 55fps but encoded ~30 with no limitation
// reported. Measured on synthetic bursts of 4 frames: 29.5fps unpaced, 54-60fps paced.
// Frames pass straight through when they arrive evenly; only bursts are spread out.
// onDone runs once for every frame that leaves (written, dropped or cleared): the worker's credit back.
function createPacer(writer, onDone = () => {}) {
  const queue = [];
  let pumping = false;
  let nextAt = 0;
  let lastWrite = 0;
  // Roughly one hardware encode; two frames closer than this and the second is discarded. Three quarters of
  // a frame at 120 fps (a frame every 8.3 ms; NVENC took 6.5 ms for 1080p, measured 2026-12-12)
  const minSpacing = () => Math.min(9, 750 / effFps());

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const slot = 1000 / effFps();
        // Drain faster when frames are piling up so the queue never becomes standing latency
        const gap = queue.length > 2 ? Math.min(slot * 0.9, Math.max(10, slot * 0.5)) : slot * 0.9;
        const now = performance.now();
        // Absolute schedule: one late timer must not push every later frame back
        if (nextAt < now - gap) nextAt = now;
        // ...but catching up after a late timer must not put two frames back to back either
        const wait = Math.max(nextAt, lastWrite + minSpacing()) - now;
        if (wait > 1) await new Promise(r => setTimeout(r, wait));
        const frame = queue.shift();
        if (!frame) break;
        nextAt += gap;
        lastWrite = performance.now();
        let out = null;
        try {
          out = new VideoFrame(frame, { timestamp: Math.round(lastWrite * 1000) });
          frame.close();
          // Answered only once Chromium has converted the frame for the encoder on the GPU: with a game
          // holding the GPU, tens of ms (see the worker's credits)
          await writer.write(out);
          notePipeWrite(performance.now() - lastWrite);
          pipe.outFrames++;
        } finally {
          // Closing twice does nothing; a write that failed would otherwise keep the frame
          frame.close();
          out?.close();
          onDone();
        }
      }
    } finally {
      pumping = false;
    }
  }

  return {
    push(frame) {
      queue.push(frame);
      pipe.maxQueue = Math.max(pipe.maxQueue, queue.length);
      while (queue.length > 4) {
        queue.shift().close();
        pipe.pacerDropped++;
        onDone();
      }
      pump().catch(() => {});
    },
    clear() {
      while (queue.length) {
        queue.shift().close();
        onDone();
      }
    }
  };
}

// The redraw runs in a worker so that a GPU stall blocks that thread, not this one: the pacer
// lives here and can keep releasing frames on time. (A pacer on the stalled thread gained nothing.)
const PIPELINE_WORKER = `
let quality = { res: '1080', fps: 60 };
const PRESET_BOX = { 720: [1280, 720], 1080: [1920, 1080] };
// "Já volto": drawn instead of the screen while the streamer took a quick pause
let away = false, card = null;
// The streamer's camera over the picture: the newest frame, replaced as the next one arrives.
// Layout: w is its width as a share of the picture's; x and y place it between the edges (0 = left or
// top, 1 = right or bottom), so it always stays inside whatever the picture's shape
let camFrame = null, camLayout = null, camReader = null, camRect = null;
// Output: the screen frame last drawn (kept while the camera is on, to redraw it under a new camera frame)
let canvas = null, ctx = null, lastScreen = null, lastScreenAt = 0, lastOutAt = 0, lastOutTs = -Infinity;
// Direct capture: frames come one by one, and each one closed is reported back, because the helper's
// texture behind it is only reused then. The one kept for the camera is a copy, so it can't hold a texture.
let ackFrames = false, nativeCtl = null, copyCanvas = null, copyCtx = null;
// Frames on their way to the encoder. Chromium takes each one into the stream's track only after converting
// it on the GPU, and with a game holding the GPU that takes tens of ms: frames drawn meanwhile piled up behind
// it and were thrown away, after costing the GPU a redraw each (30-40% of them in a live session on
// 2026-12-11, seen by viewers as stutter). So a frame is drawn only while fewer than two are on their way,
// and the page hands a credit back as each one leaves. A frame skipped here costs nothing, and the one drawn
// next is the newest. A credit lost on the way can't stop the picture: after a second without any, they reset.
const CREDITS = 2;
let credits = CREDITS, creditAt = 0, skipped = 0;
function takeCredit() {
  credits--;
  creditAt = performance.now();
}
function canDraw() {
  if (credits > 0) return true;
  if (performance.now() - creditAt < 1000) return false;
  credits = CREDITS;
  return true;
}
// A still screen sends no frames: Windows Graphics Capture and the direct capture only send changes. Then
// the picture last drawn goes again, every 100 ms at first and slower the longer the screen stays still.
// Whoever arrives gets a picture at once: with no frames coming, nothing could answer their request for
// one, and they stayed on a black picture. And viewers don't count "freezes" on a screen that simply
// isn't moving: up to 1.8.5 a clock or a caret on a still screen read as "Travando no PC de quem
// transmite". Each step stays under the wait a viewer's browser counts as a freeze. Off while a game is
// captured (host.js turns it off, see gameOnCapture): a game draws all the time, so a gap there is a real
// stall and must show as one.
let keepAlive = true, keepTimer = 0, stillSince = 0, lastSrcW = 0, lastSrcH = 0;
function keepAliveWait() {
  const still = performance.now() - stillSince;
  return still < 4000 ? 100 : still < 14000 ? 250 : 500;
}
function armKeepAlive() {
  clearTimeout(keepTimer);
  keepTimer = 0;
  if (keepAlive && canvas && lastOutAt) keepTimer = setTimeout(repeatFrame, keepAliveWait());
}
function stopKeepAlive() {
  keepAlive = false;
  clearTimeout(keepTimer);
  keepTimer = 0;
}
// What the canvas holds now goes out as one more frame (nothing is drawn)
function emitCanvas(repeat) {
  const now = performance.now();
  const outTs = Math.max(lastOutTs + Math.round((now - lastOutAt) * 1000), lastOutTs + 1000);
  const out = new VideoFrame(canvas, { timestamp: outTs });
  lastOutTs = outTs;
  lastOutAt = now;
  takeCredit();
  self.postMessage({ frame: out, repeat, read: 0, bursts: 0, longGaps: 0, maxGap: 0, drawMs: 0, srcW: lastSrcW, srcH: lastSrcH, outW: canvas.width, outH: canvas.height, camRect }, [out]);
}
// The screen under the quick pause's card: the newest frame that came while it was up (or the picture from
// just before), drawn again the moment the card comes off. On a still screen no new frame would come to
// replace the card, and viewers kept seeing "já volto" after the pause had ended.
let underCard = null, underCtx = null, underValid = false;
function keepUnderCard(src, w, h) {
  if (!underCard) {
    underCard = new OffscreenCanvas(w, h);
    underCtx = underCard.getContext('2d', { alpha: false });
  }
  if (underCard.width !== w || underCard.height !== h) { underCard.width = w; underCard.height = h; }
  drawFit(underCtx, src, w, h);
  underValid = true;
}
function repeatFrame() {
  keepTimer = 0;
  if (!keepAlive || !canvas || !lastOutAt) return;
  // The encoder's side still has the frames before: the next step tries again
  if (canDraw()) emitCanvas(true);
  armKeepAlive();
}
function closeFrame(frame) {
  const ts = frame.timestamp;
  frame.close();
  if (ackFrames) self.postMessage({ ack: ts });
}
function copyFrame(frame) {
  const { w, h } = targetSize(frame.displayWidth, frame.displayHeight);
  if (!copyCanvas) copyCanvas = new OffscreenCanvas(w, h);
  if (!copyCtx || copyCanvas.width !== w || copyCanvas.height !== h) {
    copyCanvas.width = w;
    copyCanvas.height = h;
    copyCtx = copyCanvas.getContext('2d', { alpha: false });
    copyCtx.imageSmoothingQuality = 'high';
  }
  drawFit(copyCtx, frame, w, h);
  return new VideoFrame(copyCanvas, { timestamp: frame.timestamp });
}
// Always even: the GPU encoders refuse odd sizes, and a window 1906x1073 went out on OpenH264 on the CPU
// (measured 2026-12-16; 1904x1072 went on the GPU). An odd side loses its last row or column (see drawFit).
function targetSize(w, h) {
  if (!w || !h) return { w, h };
  const box = PRESET_BOX[quality.res];
  const s = box ? Math.min(1, box[0] / w, box[1] / h) : 1;
  if (s >= 1) return { w: Math.max(2, w - (w % 2)), h: Math.max(2, h - (h % 2)) };
  return { w: Math.round(w * s / 2) * 2, h: Math.round(h * s / 2) * 2 };
}
// The picture into w x h: scaled down, or as it is when only an odd row or column has to go
function drawFit(c, src, w, h) {
  const sw = src.displayWidth || src.width, sh = src.displayHeight || src.height;
  if (sw - w <= 1 && sh - h <= 1) c.drawImage(src, 0, 0, w, h, 0, 0, w, h);
  else c.drawImage(src, 0, 0, w, h);
}
function stopCam() {
  if (camReader) { camReader.cancel().catch(() => {}); camReader = null; }
  if (camFrame) { camFrame.close(); camFrame = null; }
}
async function readCam(readable) {
  stopCam();
  const reader = readable.getReader();
  camReader = reader;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (camReader !== reader) { value.close(); break; }
      if (camFrame) camFrame.close();
      camFrame = value;
      camTick();
    }
  } catch {}
}
// A still screen sends no frames (Windows Graphics Capture only sends changes) and a game's window
// capture can stall for a second: the camera would freeze with it. So a new camera frame redraws the
// last screen frame when nothing else has been drawn for a while.
function camTick() {
  if (!lastScreen || !ctx || !camLayout || (away && card)) return;
  const now = performance.now();
  if (now - lastOutAt < 20 || now - lastScreenAt < 50 || !canDraw()) return;
  render(lastScreen, lastOutTs + Math.round((now - lastOutAt) * 1000), { read: 0, bursts: 0, longGaps: 0, maxGap: 0 });
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
function drawCam(ctx, w, h) {
  camRect = null;
  if (!camFrame || !camLayout) return;
  const m = Math.round(h * 0.025);
  const aspect = camFrame.displayHeight / camFrame.displayWidth;
  let cw = Math.round(w * clamp(camLayout.w, 0.08, 0.9));
  if (cw * aspect > h - 2 * m) cw = Math.round((h - 2 * m) / aspect);
  const ch = Math.round(cw * aspect);
  const x = Math.round(m + clamp(camLayout.x, 0, 1) * Math.max(0, w - 2 * m - cw));
  const y = Math.round(m + clamp(camLayout.y, 0, 1) * Math.max(0, h - 2 * m - ch));
  camRect = [x / w, y / h, cw / w, ch / h];
  const r = Math.round(ch * 0.08);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, cw, ch, r);
  ctx.clip();
  ctx.drawImage(camFrame, x, y, cw, ch);
  ctx.restore();
  ctx.lineWidth = Math.max(2, Math.round(h / 360));
  ctx.strokeStyle = 'rgba(243, 248, 236, 0.85)';
  ctx.beginPath();
  ctx.roundRect(x, y, cw, ch, r);
  ctx.stroke();
}
function drawCard(ctx, w, h) {
  ctx.fillStyle = '#0B1A10';
  ctx.fillRect(0, 0, w, h);
  const s = Math.min(w / card.width, h / card.height);
  ctx.drawImage(card, (w - card.width * s) / 2, (h - card.height * s) / 2, card.width * s, card.height * s);
}
// Draws one output frame from a screen frame (new, or the last one again under a new camera frame)
function render(src, ts, stats) {
  const t0 = performance.now();
  const { w, h } = targetSize(src.displayWidth, src.displayHeight);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    ctx.imageSmoothingQuality = 'high';
  }
  if (away && card) {
    keepUnderCard(src, w, h);
    drawCard(ctx, w, h);
    camRect = null;
  } else {
    drawFit(ctx, src, w, h);
    drawCam(ctx, w, h);
  }
  // Always later than the previous frame, whichever of the two drew it
  const outTs = Math.max(ts, lastOutTs + 1000);
  const out = new VideoFrame(canvas, { timestamp: outTs });
  lastOutTs = outTs;
  lastOutAt = performance.now();
  takeCredit();
  self.postMessage({ frame: out, ...stats, skipped, drawMs: lastOutAt - t0, srcW: src.displayWidth, srcH: src.displayHeight, outW: w, outH: h, camRect }, [out]);
  skipped = 0;
  lastSrcW = src.displayWidth;
  lastSrcH = src.displayHeight;
  stillSince = lastOutAt;
  armKeepAlive();
}
self.onmessage = async (e) => {
  const d = e.data;
  // A frame left the page's pacer (see credits)
  if (d.credit) {
    credits = Math.min(CREDITS, credits + d.credit);
    creditAt = performance.now();
    return;
  }
  // A direct capture frame: queued for the loop below, or dropped while two are already waiting
  if (d.nativeFrame) {
    if (nativeCtl && nativeCtl.desiredSize > 0) nativeCtl.enqueue(d.nativeFrame);
    else closeFrame(d.nativeFrame);
    return;
  }
  if (d.nativeEnd) {
    if (nativeCtl) { try { nativeCtl.close(); } catch {} nativeCtl = null; }
    return;
  }
  if (d.quality) quality = d.quality;
  if ('away' in d) away = !!d.away;
  if (d.card) { if (card) card.close(); card = d.card; }
  if ('camLayout' in d) camLayout = d.camLayout;
  if ('cam' in d) { if (d.cam) readCam(d.cam); else stopCam(); }
  if ('keepAlive' in d) { keepAlive = !!d.keepAlive; armKeepAlive(); }
  // The quick pause shows at once, even on a still screen that sends no frame to draw it on, and the
  // screen comes back the same way
  if (('away' in d || d.card) && away && card && canvas && lastOutAt) {
    if (!underValid) keepUnderCard(canvas, canvas.width, canvas.height);
    drawCard(ctx, canvas.width, canvas.height);
    camRect = null;
    emitCanvas(false);
    stillSince = lastOutAt;
    armKeepAlive();
  } else if ('away' in d && !away && underValid && canvas && lastOutAt) {
    ctx.drawImage(underCard, 0, 0, canvas.width, canvas.height);
    drawCam(ctx, canvas.width, canvas.height);
    underValid = false;
    emitCanvas(false);
    stillSince = lastOutAt;
    armKeepAlive();
  }
  if (!d.readable && !d.native) return;
  let readable = d.readable;
  if (d.native) {
    ackFrames = true;
    readable = new ReadableStream({ start(c) { nativeCtl = c; } }, { highWaterMark: 2 });
  }
  const reader = readable.getReader();
  canvas = new OffscreenCanvas(e.data.width || 1920, e.data.height || 1080);
  ctx = canvas.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  let lastTs = -Infinity, lastArrival = 0, tokens = 2, skipDue = -Infinity;
  let read = 0, bursts = 0, longGaps = 0, maxGap = 0;
  try {
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      read++;
      const t0 = performance.now();
      if (lastArrival) {
        const gap = t0 - lastArrival;
        // A quarter of the stream's frame time: the capture runs faster than the stream (see captureFps)
        if (gap < Math.min(8, 250 / quality.fps)) bursts++;
        if (gap > 100) longGaps++;
        if (gap > maxGap) maxGap = gap;
      }
      lastArrival = t0;
      // The capture hands over more frames than the stream sends (see captureFps). A frame is kept while the
      // stream has a frame to spare: one more for every frame time of capture, at most two saved up, and each
      // frame kept spends one. A game a little faster than the stream keeps 60 of its 64 frames, and one whose
      // capture misses a frame now and then keeps all the rest (live: 55 of 56 against 50 with a fixed grid).
      // Keeping whatever came 85% of a frame time after the last one kept every other frame of a source a
      // little faster than the stream (50 fps from 100, 40 from 80).
      const ts = frame.timestamp, slot = 1e6 / quality.fps;
      tokens = ts < lastTs ? 2 : Math.min(2, tokens + (ts - lastTs) / slot);
      lastTs = ts;
      if (tokens < 0.95) { closeFrame(frame); continue; }
      // The encoder's side is behind: this one would only be thrown away later (see credits). Counted once
      // per frame time, so a capture faster than the stream doesn't count more frames lost.
      if (!canDraw()) {
        if (ts >= skipDue) { skipped++; skipDue = ts + slot * 0.8; }
        closeFrame(frame);
        continue;
      }
      tokens -= 1;
      render(frame, frame.timestamp, { read, bursts, longGaps, maxGap });
      read = 0; bursts = 0; longGaps = 0; maxGap = 0;
      // Kept only while the camera is on, the one frame it may need to be redrawn under (see camTick)
      if (lastScreen) lastScreen.close();
      lastScreen = camFrame ? (ackFrames ? copyFrame(frame) : frame) : null;
      lastScreenAt = t0;
      if (lastScreen !== frame) closeFrame(frame);
    }
    stopKeepAlive();
    self.postMessage({ done: true });
  } catch (err) {
    stopKeepAlive();
    self.postMessage({ done: true, error: err.message });
  }
  if (lastScreen) { lastScreen.close(); lastScreen = null; }
  stopCam();
};
`;

function gpuBackedTrack(source) {
  if (!source.native && (typeof MediaStreamTrackProcessor === 'undefined' || typeof MediaStreamTrackGenerator === 'undefined')) {
    return source;
  }
  // A direct capture source hands its frames to the worker itself (see NativeScreenSource)
  const processor = source.native ? null : new MediaStreamTrackProcessor({ track: source, maxBufferSize: 2 });
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  generator.contentHint = 'motion';
  generator.sourceTrack = source;

  const writer = generator.writable.getWriter();
  const url = URL.createObjectURL(new Blob([PIPELINE_WORKER], { type: 'application/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  generator.pipelineWorker = worker;
  // Each frame that leaves the pacer gives the worker its credit back (see the worker's credits)
  const pacer = createPacer(writer, () => worker.postMessage({ credit: 1 }));

  worker.onmessage = (e) => {
    const m = e.data;
    if ('ack' in m) { source.ack(m.ack); return; }
    if (m.frame) {
      pipe.inFrames += m.read;
      pipe.skipped += m.skipped || 0;
      if (m.repeat) pipe.repeats++;
      pipe.bursts += m.bursts;
      pipe.longGaps += m.longGaps;
      if (m.maxGap > pipe.maxGapMs) pipe.maxGapMs = m.maxGap;
      pipe.busyMs += m.drawMs;
      pipe.srcW = m.srcW; pipe.srcH = m.srcH;
      pipe.outW = m.outW; pipe.outH = m.outH;
      // Where the camera landed in the picture, for the handle over the preview
      if (generator === localStream?.getVideoTracks()[0]) placeCamHandle(m.camRect);
      pacer.push(m.frame);
      return;
    }
    if (m.error && generator.readyState === 'live') reportError('GPU frame pipeline failed: ' + m.error);
    if (m.done) {
      pacer.clear();
      writer.close().catch(() => {});
      worker.terminate();
      source.detach?.();
      for (const t of worker.camClones || []) t.stop();
    }
  };
  worker.onerror = (e) => reportError('GPU frame pipeline worker error: ' + e.message);

  const settings = source.getSettings();
  if (source.native) {
    worker.postMessage({ native: true, quality: workerQuality(), width: settings.width, height: settings.height });
    source.attach(worker);
  } else {
    worker.postMessage(
      { readable: processor.readable, quality: workerQuality(), width: settings.width, height: settings.height },
      [processor.readable]
    );
  }
  // A new capture (another window, the source coming back) gets the camera and the away card again
  attachWorkerExtras(worker);
  return generator;
}

function stopVideoTrack(track) {
  if (!track) return;
  if (track.stopCard) track.stopCard();
  track.stop();
  if (track.sourceTrack) track.sourceTrack.stop();
}

// ======== Start Streaming ========
btnStart.addEventListener('click', async () => {
  const missing = missingForStart();
  if (missing) {
    flagMissing(missing);
    return;
  }
  btnStart.disabled = true;
  btnStart.textContent = 'Iniciando…';
  // The room is the one on screen when the button was pressed: an invite arriving during the seconds
  // the start takes can't send this stream to another room (see handleGroupInvite)
  starting = true;
  const guestRoom = group.guestRoom;
  // What this start set going, for discardFailedStart
  let startTracks = [];

  try {
    const mode = getAudioMode();
    if (guestRoom && roomId && roomId !== guestRoom) leaveRoomConnection();
    const isResume = !!roomId;

    // 1. Capture video with cursor hidden
    let videoTrack;
    let waiting = false;
    try {
      videoTrack = await captureVideo(selectedSourceId);
      captureStartedAt = Date.now();
    } catch (err) {
      // Minimized (a game in exclusive fullscreen minimizes itself when FrogShare is clicked): live with
      // the "já volta" card, and the window comes on by itself once it's back on screen
      if (!await isMinimizedWindow(selectedSourceId)) {
        offerOldCapture('start', err);
        throw err;
      }
      waiting = true;
      videoTrack = standbyCardTrack();
    }
    const tracks = [videoTrack];
    startTracks = tracks;

    // 2. Handle audio based on mode
    if (mode === 'process' && selectedPid) {
      const result = await window.electronAPI.startAudioCapture(selectedPid);
      if (result.error) {
        showToast('Não deu para capturar o som: ' + result.error);
      } else {
        const audioTrack = await createAudioTrackFromProcess(
          result.sampleRate || 48000,
          result.channels || 2
        );
        tracks.push(audioTrack);
        showToast(`Som do app capturado (${result.sampleRate} Hz, ${result.channels} canais)`);
      }
    } else if (mode === 'system') {
      const result = await window.electronAPI.startAudioCapture(await systemAudioTarget());
      if (result.error) {
        showToast('Não deu para capturar o som do PC: ' + result.error);
      } else {
        const audioTrack = await createAudioTrackFromProcess(
          result.sampleRate || 48000,
          result.channels || 2
        );
        tracks.push(audioTrack);
        showToast(`Som do PC capturado (${result.sampleRate} Hz)`);
      }
    }

    // Every stream carries an audio channel, silent when there's no sound, so a sound can be switched
    // in later on the same connections (adding a track live would mean renegotiating every viewer)
    const hasSound = tracks.some(t => t.kind === 'audio');
    if (!hasSound) tracks.push(silentAudioTrack());
    localStream = new MediaStream(tracks);
    // What viewers hear right now: an app's pid, 'system', or 'none' for the silent channel
    liveAudio = hasSound ? (mode === 'system' ? 'system' : selectedPid) : 'none';
    // Waiting for a window: its program is one of the ways to find it again
    const remembering = rememberSource(sourceById(selectedSourceId));
    if (waiting) await remembering;
    syncPreview();

    // 3. Create or reuse room
    await ensureRoom(guestRoom);
    isStreaming = true;
    renderExcludeDiscord();
    window.electronAPI.setStreamingPriority(true);

    // 4. If resuming, notify server — it re-sends viewer-joined for each viewer
    if (isResume) {
      socket.emit('host-resume');
    }

    (videoTrack.sourceTrack || videoTrack).addEventListener('ended', (e) => onCaptureEnded(e.target));

    // 5. Switch to streaming panel
    roomCodeEl.textContent = roomId;
    panelSetup.style.display = 'none';
    panelStreaming.style.display = '';
    document.getElementById('stream-main').append(qualitySection, camSection, privacySection);

    startStatsUpdate();
    startLiveExtras();
    if (waiting) await waitForWindow(true);

  } catch (err) {
    if (!isStreaming) await discardFailedStart(startTracks);
    showToast('Erro: ' + err.message);
    reportError('Start streaming failed: ' + err.message, err.stack);
    btnStart.disabled = false;
    btnStart.textContent = startLabel();
  } finally {
    starting = false;
  }
});

// A start that fails after the capture began (the room server not answering, the sound failing to set up)
// used to leave the capture, its redraw and the sound helper running until the app was closed, and each
// new try started another set. Now everything it started stops.
async function discardFailedStart(tracks) {
  if (localStream && tracks.every(t => localStream.getTracks().includes(t))) {
    localStream = null;
    syncPreview();
  }
  for (const t of tracks) {
    if (t.kind === 'video') stopVideoTrack(t);
    else if (t !== silentAudio?.track) t.stop();
  }
  releaseSilentAudio();
  await window.electronAPI.stopAudioCapture().catch(() => {});
  window.electronAPI.removeAudioListeners();
  if (audioWorkletNode) { audioWorkletNode.disconnect(); audioWorkletNode = null; }
  if (audioContext) { audioContext.close().catch(() => {}); audioContext = null; }
}

// ======== WebRTC ========
async function configureVideoSender(pc, maxBitrate, label) {
  const videoSender = pc.getSenders().find(s => s.track?.kind === 'video');
  if (!videoSender) return;
  try {
    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = maxBitrate;
    params.encodings[0].maxFramerate = viewerFps(label);
    params.encodings[0].scaleResolutionDownBy = lowScale(label);
    params.encodings[0].active = viewerWatch.get(label) !== false;
    params.encodings[0].networkPriority = 'high';
    params.encodings[0].priority = 'high';
    // maintain-framerate collapses resolution under bandwidth pressure, which is what makes it look blocky
    params.degradationPreference = 'balanced';
    await videoSender.setParameters(params);
  } catch (err) {
    console.warn('setParameters failed, using defaults', err);
    reportError('setParameters failed: ' + err.message, err.stack, { viewerId: label });
  }
}

// A viewer's page answers in well under a second; candidates before the answer are a handful
const UNANSWERED_MS = 30000;
const MAX_PENDING_ICE = 64;

async function createOfferForViewer(viewerId) {
  const existing = peerConnections.get(viewerId);
  if (existing) existing.close();
  peerConnections.delete(viewerId);

  const token = {};
  pendingOffers.set(viewerId, token);
  // The first fetch after the app opens is a round trip, long enough for a viewer to leave
  const iceConfig = await getIceConfig();
  if (pendingOffers.get(viewerId) !== token) return;
  pendingOffers.delete(viewerId);
  if (peerConnections.has(viewerId) || !localStream) return;
  const pc = new RTCPeerConnection(iceConfig);
  pc.pendingIce = [];
  pc.sid = ++offerSeq;
  pc.createdAt = performance.now();
  peerConnections.set(viewerId, pc);

  localStream.getTracks().forEach(track => {
    pc.addTrack(track, localStream);
  });

  await configureVideoSender(pc, viewerBitrateCap(viewerId), viewerId);

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      socket.emit('ice-candidate', { to: viewerId, candidate: e.candidate, sid: pc.sid });
    }
  };

  // 'disconnected' is often a transient blip that recovers; only tear down on failure
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      // Read the ICE state before closing: closing first left every report with empty candidate lists
      if (peerConnections.get(viewerId) === pc) peerConnections.delete(viewerId);
      iceDiagnostics(pc)
        .then(diag => reportError('PeerConnection failed', null, { viewerId, sid: pc.sid, ...diag }))
        .finally(() => pc.close());
    } else if (pc.connectionState === 'closed') {
      if (peerConnections.get(viewerId) === pc) peerConnections.delete(viewerId);
    }
  };
  // An offer nobody answers doesn't wait (and keep what came with it) until that viewer leaves
  setTimeout(() => {
    if (peerConnections.get(viewerId) === pc && !pc.remoteDescription) {
      pc.close();
      peerConnections.delete(viewerId);
    }
  }, UNANSWERED_MS);

  if (peerConnections.get(viewerId) !== pc) return;
  const offer = await pc.createOffer();
  const h264Offer = { type: offer.type, sdp: preferH264(offer.sdp) };
  await pc.setLocalDescription(h264Offer);
  if (peerConnections.get(viewerId) !== pc) return;
  socket.emit('offer', { to: viewerId, offer: h264Offer, sid: pc.sid });
}

// In a group room a viewer watches one streamer at a time; the others keep only the sound flowing to it
function applyWatch(viewerId) {
  const pc = peerConnections.get(viewerId);
  const sender = pc?.getSenders().find(s => s.track?.kind === 'video');
  if (!sender) return;
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  const active = viewerWatch.get(viewerId) !== false;
  if (params.encodings[0].active === active) return;
  params.encodings[0].active = active;
  sender.setParameters(params).catch(() => {});
}

// ======== Pause Streaming (room stays alive) ========
btnStop.addEventListener('click', pauseStreaming);

async function pauseStreaming() {
  queueMicrotask(renderExcludeDiscord);
  isStreaming = false;
  stopStandby();
  stopLiveExtras();
  window.electronAPI.setStreamingPriority(false);
  flushRelayUsage();
  panelSetup.insertBefore(qualitySection, btnStart);
  panelSetup.insertBefore(camSection, btnStart);
  panelSetup.insertBefore(privacySection, btnStart);

  if (localStream) {
    localStream.getTracks().forEach(t => t.kind === 'video' ? stopVideoTrack(t) : t.stop());
    localStream = null;
  }
  releaseSilentAudio();

  await window.electronAPI.stopAudioCapture();
  window.electronAPI.removeAudioListeners();

  if (audioWorkletNode) {
    audioWorkletNode.disconnect();
    audioWorkletNode = null;
  }
  if (audioContext) {
    audioContext.close();
    audioContext = null;
  }

  for (const [, pc] of peerConnections) {
    pc.close();
  }
  peerConnections.clear();
  pendingOffers.clear();
  // 'host-pause' below already tells the server and viewers the stream is gone
  stopSfu(false);

  if (socket) {
    socket.emit(group.guestRoom ? 'leave-group' : 'host-pause');
  }

  syncPreview();

  panelStreaming.style.display = 'none';
  panelSetup.style.display = '';
  btnStart.disabled = false;
  if (group.guestRoom) exitGuestMode();
  btnStart.textContent = startLabel();
  updateStartButton();
}

function startLabel() {
  if (group.guestRoom) return 'Entrar na transmissão em grupo';
  return roomId ? 'Voltar a transmitir' : 'Começar a transmitir';
}

// ======== Group streaming ========
const groupInvite = document.getElementById('group-invite');
const groupInviteText = document.getElementById('group-invite-text');
const groupToggle = document.getElementById('group-toggle');
const groupToggleSetup = document.getElementById('group-toggle-setup');
const groupJoin = document.getElementById('group-join');
const groupJoinCode = document.getElementById('group-join-code');
const groupToggleRow = document.getElementById('group-toggle-row');
const groupDetails = document.getElementById('group-details');
const groupList = document.getElementById('group-list');
const groupHint = document.getElementById('group-hint');
const chipGroup = document.getElementById('chip-group');
const chipGroupFrog = document.getElementById('chip-group-frog');
const chipGroupText = document.getElementById('chip-group-text');
const roomBarLabel = document.getElementById('room-bar-label');
const nickInputs = [document.getElementById('nickname'), document.getElementById('guest-nickname')];

// Whoever calls themselves "bigfrog" gets the chubby frog
const frogIcon = (name) => /^big\s*frog$/i.test(String(name || '').trim()) ? '/brand/frog-head-big.svg' : '/brand/frog-head.svg';

function renderGroupUi() {
  const guest = !!group.guestRoom;
  document.body.classList.toggle('group-guest', guest);
  groupInvite.hidden = !guest;
  if (guest) {
    groupInviteText.textContent = group.ownerName
      ? `Você vai transmitir na sala de ${group.ownerName} (${group.guestRoom}), junto com a tela dele. Escolha a tela e o som aqui embaixo.`
      : `Você vai transmitir na sala ${group.guestRoom}, junto com o dono. Escolha a tela e o som aqui embaixo.`;
  }
  groupToggleRow.hidden = guest;
  btnStop.lastChild.textContent = guest ? 'Sair do grupo' : 'Parar';
  groupToggle.checked = group.enabled;
  groupToggleSetup.checked = group.enabled;
  const inGroup = guest || group.enabled;
  groupDetails.hidden = !inGroup;
  roomBarLabel.textContent = guest ? 'Em grupo' : 'Sala ativa';

  const me = socket?.id;
  const others = group.hosts.length - 1;
  chipGroup.hidden = !(guest || (group.enabled && others > 0));
  chipGroupFrog.className = `group-frog slot-${guest ? group.slot : 0}`;
  chipGroupFrog.src = frogIcon(nickname());
  chipGroupText.textContent = guest ? `Em grupo${group.ownerName ? ' com ' + group.ownerName : ''}` : `${group.hosts.length} transmitindo em grupo`;

  const items = group.hosts.slice().sort((a, b) => a.slot - b.slot).map(h => {
    const li = document.createElement('li');
    li.className = `slot-${h.slot}`;
    const frog = Object.assign(document.createElement('img'), { className: 'group-frog' + (frogIcon(h.name).includes('big') ? ' is-big' : ''), src: frogIcon(h.name), alt: '' });
    const name = Object.assign(document.createElement('span'), { className: 'group-name', textContent: h.name });
    const tags = [h.id === me ? 'você' : '', h.owner ? 'dono' : '', h.paused ? 'pausado' : ''].filter(Boolean)
      .map(t => Object.assign(document.createElement('span'), { className: 'group-tag', textContent: t }));
    li.append(frog, name, ...tags);
    if (!guest && !h.owner) {
      const kick = document.createElement('button');
      kick.type = 'button';
      kick.className = 'btn btn-ghost btn-icon';
      kick.title = `Expulsar ${h.name} da transmissão`;
      kick.setAttribute('aria-label', kick.title);
      kick.innerHTML = '<svg class="ico" aria-hidden="true"><use href="/brand/icons.svg#i-x"/></svg>';
      kick.addEventListener('click', () => socket?.emit('kick-host', { hostId: h.id }));
      li.append(kick);
    }
    return li;
  });
  groupList.replaceChildren(...items);
  groupHint.textContent = guest
    ? 'Quem está na sala escolhe qual tela assistir. Para sair, clique em "Sair do grupo".'
    : (group.hosts.length >= 4
      ? 'O grupo está cheio (4 pessoas).'
      : 'Quem estiver assistindo pode clicar em "Compartilhar minha tela aqui" no site para transmitir junto.');
  for (const input of nickInputs) if (document.activeElement !== input) input.value = nickname();
}

// The same switch lives on the setup screen (before going live) and in the room panel
function setGroupEnabled(enabled) {
  group.enabled = enabled;
  // Without a room yet, joining the room turns it on (see ensureRoom)
  if (socket && !group.guestRoom) socket.emit('group-mode', { enabled });
  renderGroupUi();
  if (enabled && !nickname()) {
    showToast('Coloque seu apelido, para seus amigos saberem qual tela é a sua.');
    if (panelStreaming.style.display !== 'none') document.getElementById('nickname').focus();
  }
}
groupToggle.addEventListener('change', () => setGroupEnabled(groupToggle.checked));
groupToggleSetup.addEventListener('change', () => setGroupEnabled(groupToggleSetup.checked));

// A friend's room code, or the room link they sent (…/room.html?room=abc)
groupJoin.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = groupJoinCode.value.trim();
  const room = (text.match(/[?&]room=([A-Za-z0-9_-]{1,64})/) || [])[1] || text;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) {
    showToast('Cole o código da sala ou o link que seu amigo mandou.');
    return;
  }
  groupJoinCode.value = '';
  handleGroupInvite({ room });
});

for (const input of nickInputs) {
  input.addEventListener('change', () => {
    const name = input.value.trim().slice(0, 24);
    try { localStorage.setItem(NICK_KEY, name); } catch {}
    socket?.emit('set-name', { name });
    renderGroupUi();
  });
}

// The site asked this app to stream in its room. Nothing is shared until the person picks a
// screen and clicks the start button.
function handleGroupInvite(invite) {
  const room = invite?.room;
  if (typeof room !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(room)) return;
  if (group.guestRoom === room) return;
  if (isStreaming || starting) {
    showToast('Pare a sua transmissão antes de entrar na transmissão em grupo.');
    return;
  }
  if (!group.guestRoom && room === roomId) {
    showToast('Essa é a sua própria sala. Ligue "Transmissão em grupo" nela para seus amigos entrarem.');
    return;
  }
  // Switching from another group's invite: leave that room if we were in it. Our own paused room
  // stays until the start button really joins this one, so "Cancelar" gets it back intact.
  if (group.guestRoom && roomId === group.guestRoom) leaveRoomConnection();
  group.guestRoom = room;
  group.slot = 0;
  group.ownerName = '';
  group.hosts = [];
  renderGroupUi();
  btnStart.textContent = startLabel();
  panelSetup.scrollIntoView?.({ block: 'start' });
  showToast('Escolha a tela e o som para transmitir na sala do grupo.');
}

function leaveRoomConnection() {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
  }
  socket = null;
  roomId = null;
  hostKey = null;
  viewerWatch.clear();
  roomBar.style.display = 'none';
}

function exitGuestMode() {
  if (!group.guestRoom) return;
  if (roomId === group.guestRoom) leaveRoomConnection();
  group.guestRoom = null;
  group.slot = 0;
  group.ownerName = '';
  group.hosts = [];
  renderGroupUi();
  btnStart.textContent = startLabel();
}

// While a start is under way the room it was pressed for stays (it's on its way there already)
document.getElementById('btn-group-cancel').addEventListener('click', () => { if (!starting) exitGuestMode(); });
window.electronAPI.onGroupInvite?.(handleGroupInvite);
window.electronAPI.takeGroupInvite?.().then(handleGroupInvite).catch(() => {});
renderGroupUi();

// ======== Copy buttons ========
btnCopyCode.addEventListener('click', () => {
  navigator.clipboard.writeText(roomId).then(() => showToast('Código copiado'));
});

btnCopyCodeBar.addEventListener('click', () => {
  navigator.clipboard.writeText(roomId).then(() => showToast('Código copiado'));
});

btnCopyLink.addEventListener('click', async () => {
  const link = await roomLink(roomId);
  navigator.clipboard.writeText(link).then(() => showToast('Link copiado'));
});

// ======== SFU mode ========
// P2P costs one encode and one upload per viewer. From 3 viewers on, publish once to the SFU
// and let it fan out; with 1-2 viewers stay direct, which is free and has the lowest latency.
const SFU_MIN_VIEWERS = 3;
const sfu = {
  active: false, starting: false, pc: null, startingPc: null, sessionId: null, tracks: [],
  cooldownUntil: 0, lowSince: 0, enabled: false, checkedAt: 0,
  // After a link that never sent a frame: publish as plain baseline (see watchSfuSilence)
  plainProfile: false, silentFailures: 0,
  // Viewers whose decoder couldn't take this link's picture (the hardware "Main" trick)
  decodeFails: new Set()
};

// One viewer that can't decode the "Main" picture gets a direct link (two GPU encodes are still lighter
// than one on the CPU). A second one on the same link means it's not a one-off: publish again as plain
// baseline, which every decoder takes, and keep it so for the rest of this stream.
function noteSfuDecodeFailure(viewerId, reason) {
  if (reason !== 'decode' || !sfu.active || sfu.plainProfile) return;
  sfu.decodeFails.add(viewerId);
  if (sfu.decodeFails.size < 2) return;
  reportError('SFU picture not decoding for 2 viewers, republishing as baseline', null, { viewers: roomViewerCount });
  sfu.plainProfile = true;
  sfu.cooldownUntil = Date.now() + 20000;
  stopSfu();
}
let roomViewerCount = 0;

// Every connection that carries our picture, the media server's included while it's still connecting:
// a switch of picture during those seconds left it on the old track, stopped right after (1.7.1)
function sendingPcs() {
  const sfuPc = sfu.pc || sfu.startingPc;
  return sfuPc ? [...peerConnections.values(), sfuPc] : [...peerConnections.values()];
}

async function sfuFetch(method, path, body) {
  const url = await getSignalUrl();
  const res = await fetch(`${url}/api/sfu${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Client-Key': clientKey },
    body: JSON.stringify({ roomId, ...body })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.errorCode) throw new Error(data.errorDescription || data.errorCode || `SFU HTTP ${res.status}`);
  return data;
}

async function refreshSfuEnabled() {
  if (Date.now() - sfu.checkedAt < 60000) return sfu.enabled;
  sfu.checkedAt = Date.now();
  try {
    const url = await getSignalUrl();
    sfu.enabled = (await (await fetch(`${url}/api/sfu/status`)).json()).enabled === true;
  } catch {
    sfu.enabled = false;
  }
  return sfu.enabled;
}

function waitConnected(pc, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SFU connection timeout')), timeoutMs);
    const check = () => {
      if (pc.connectionState === 'connected') { clearTimeout(timer); resolve(); }
      else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        clearTimeout(timer);
        reject(new Error('SFU connection ' + pc.connectionState));
      }
    };
    pc.addEventListener('connectionstatechange', check);
    check();
  });
}

// Cloudflare's SFU only negotiates H264 constrained baseline (42e01f), which Chromium encodes on
// the CPU. It forwards RTP untouched and decoders take the profile from the stream itself, so
// telling our own encoder "Main" keeps it on the GPU. Measured through the SFU at 1080p:
// 4.6ms/frame as Main vs 11.4ms as baseline, decoding cleanly on the far side.
async function hardwareProfileSdp(sdp) {
  if (/profile-level-id=4d/i.test(sdp)) return sdp;
  const hardware = async (profile) => (await navigator.mediaCapabilities.encodingInfo({
    type: 'webrtc',
    video: {
      contentType: `video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`,
      width: 1920, height: 1080, bitrate: 8e6, framerate: 60
    }
  })).powerEfficient;
  try {
    // Only worth it where Main is hardware and baseline is not
    if (await hardware('42e01f') || !(await hardware('4d001f'))) return sdp;
  } catch {
    return sdp;
  }
  return sdp.replace(/profile-level-id=42e01f/gi, 'profile-level-id=4d001f');
}

async function startSfu() {
  if (sfu.active || sfu.starting || !localStream) return;
  sfu.starting = true;
  let pc;
  try {
    const { sessionId } = await sfuFetch('POST', '/sessions');
    const iceConfig = await getIceConfig();
    pc = new RTCPeerConnection({ ...iceConfig, bundlePolicy: 'max-bundle' });
    pc.createdAt = performance.now();
    sfu.startingPc = pc;
    const published = localStream.getTracks().map(track => ({
      transceiver: pc.addTransceiver(track, { direction: 'sendonly' }),
      trackName: track.kind
    }));
    await configureVideoSender(pc, liveBitrate(), 'sfu');

    const offer = await pc.createOffer();
    await pc.setLocalDescription({ type: 'offer', sdp: preferH264(offer.sdp) });
    const data = await sfuFetch('POST', `/sessions/${sessionId}/tracks`, {
      sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
      tracks: published.map(p => ({ location: 'local', mid: p.transceiver.mid, trackName: p.trackName }))
    });
    const failed = (data.tracks || []).find(t => t.errorCode);
    if (failed) throw new Error(failed.errorDescription || failed.errorCode);
    const answerSdp = sfu.plainProfile ? data.sessionDescription.sdp : await hardwareProfileSdp(data.sessionDescription.sdp);
    // Viewers whose decoder can't take "Main" go straight to a direct link when they know
    sfu.main = answerSdp !== data.sessionDescription.sdp;
    await pc.setRemoteDescription({ type: 'answer', sdp: tuneAnswerSdp(preferH264(answerSdp)) });
    await waitConnected(pc, 10000);
    if (!isStreaming || !localStream) throw new Error('stream stopped during SFU start');

    sfu.pc = pc;
    sfu.sessionId = sessionId;
    sfu.tracks = published.map(p => p.trackName);
    sfu.active = true;
    sfu.lowSince = 0;
    sfu.decodeFails.clear();
    sfuWatch.healedAt = 0;
    // And what's on air right now, in case it changed before the link could take part in a switch
    for (const p of published) {
      const current = localStream.getTracks().find(t => t.kind === p.trackName);
      if (current && p.transceiver.sender.track !== current) await p.transceiver.sender.replaceTrack(current).catch(() => {});
    }
    pc.addEventListener('connectionstatechange', () => {
      if (sfu.pc === pc && pc.connectionState === 'failed') {
        reportError('SFU connection failed', null, { sessionId });
        sfu.cooldownUntil = Date.now() + 300000;
        stopSfu();
      }
    });
    socket.emit('sfu-start', { sessionId, tracks: sfu.tracks, main: sfu.main });

    // Viewers swap over on their own once the new picture decodes there; drop the direct connections they no
    // longer use. A viewer that fell back to P2P keeps its link (keepDirect) or gets a fresh entry, which the
    // identity check spares. 15 s: a viewer checks the decoding for up to 6 s before giving up on the swap.
    const previous = [...peerConnections];
    setTimeout(() => {
      for (const [id, old] of previous) {
        if (sfu.active && !old.keepDirect && peerConnections.get(id) === old) {
          old.close();
          peerConnections.delete(id);
        }
      }
    }, 15000);
  } catch (err) {
    if (pc) pc.close();
    sfu.cooldownUntil = Date.now() + 300000;
    reportError('SFU start failed: ' + err.message, err.stack, { viewers: roomViewerCount });
  } finally {
    sfu.starting = false;
    sfu.startingPc = null;
  }
}

// ======== A media server link that sends nothing ========
// Seen live in 1.7.1: the link was up but carried no video at all (0x0, 0 fps) for six minutes; every
// viewer fell back to a direct copy and the upload sank under four of them. A link that hasn't encoded a
// single frame after 10 s gets the picture on air put on it again; still nothing 10 s later, it's
// dropped (viewers go direct) and the next one is published as plain baseline, which any encoder takes
// (the hardware "Main" trick needs the GPU encoder free). After that, no more media server this stream.
const sfuWatch = { healedAt: 0 };
async function watchSfuSilence(samples) {
  const s = samples.find(x => x.sfu);
  if (!s || !sfu.pc || s.framesEncoded > 0 || s.ageMs < 10000) return;
  const sender = sfu.pc.getTransceivers().find(t => t.receiver.track.kind === 'video' && t.sender)?.sender;
  const current = localStream?.getVideoTracks()[0];
  if (!sfuWatch.healedAt) {
    sfuWatch.healedAt = Date.now();
    reportError('SFU link sends no video, putting the picture on it again', null, { trackLive: sender?.track?.readyState === 'live', same: sender?.track === current, plain: sfu.plainProfile });
    if (sender && current) await sender.replaceTrack(current).catch(() => {});
    return;
  }
  if (Date.now() - sfuWatch.healedAt < 10000) return;
  sfu.silentFailures++;
  reportError('SFU link still sends no video, dropping it', null, { failures: sfu.silentFailures, plain: sfu.plainProfile });
  sfu.plainProfile = true;
  sfu.cooldownUntil = Date.now() + (sfu.silentFailures >= 2 ? 6 * 3600000 : 60000);
  sfuWatch.healedAt = 0;
  stopSfu();
}

// Viewers answer 'sfu-stop' by re-joining, which brings back one P2P offer each
function stopSfu(notify = true) {
  const pc = sfu.pc;
  if (!pc && !sfu.active) return;
  sfu.active = false;
  sfu.pc = null;
  sfu.sessionId = null;
  sfu.tracks = [];
  sfu.lowSince = 0;
  if (notify && socket) socket.emit('sfu-stop');
  if (pc) pc.close();
}

async function updateSfuMode() {
  if (!isStreaming || !localStream) return;
  if (sfu.active) {
    if (!(await refreshSfuEnabled())) { stopSfu(); return; }
    if (roomViewerCount < SFU_MIN_VIEWERS) {
      // Wait out someone refreshing the page before paying for another switch
      if (!sfu.lowSince) sfu.lowSince = Date.now();
      else if (Date.now() - sfu.lowSince > 30000) stopSfu();
    } else {
      sfu.lowSince = 0;
    }
  } else if (!sfu.starting && roomViewerCount >= SFU_MIN_VIEWERS && Date.now() > sfu.cooldownUntil) {
    if (await refreshSfuEnabled()) startSfu();
  }
}

// ======== Upload sharing ========
// Every viewer gets its own encode and its own copy of the upload. Measured: with two viewers
// one held 11 Mbps while the other sat at 960x540/4 Mbps, summing to a steady ~16 Mbps.
// A throttled viewer is either behind the host's saturated uplink (fixable by sharing evenly)
// or behind its own slow downlink (sharing would only hurt the others). A 10s trial of an even
// split tells them apart: if the throttled viewer climbs, keep sharing; if not, exclude it.
const share = { mode: 'off', budget: Infinity, trialStart: 0, trialIds: [], excluded: new Map() };
// Sharing never squeezes a viewer below this. The budget is learned from what the encoders send, so
// a cap below what a stream needs reads as "uplink full" on the next pass and ratchets down: seen
// live in 1.6.3, 2 Mbps -> 63 kbps in two minutes, 320x180 on the CPU encoder until a reconnect.
const MIN_SHARE_BPS = 1200000;

function isExcluded(viewerId) {
  const until = share.excluded.get(viewerId);
  if (until && until > Date.now()) return true;
  share.excluded.delete(viewerId);
  return false;
}

// "Economizar dados": a viewer on a phone plan asked for a lighter copy, at most 540p30 and 1.2 Mbps
// (~0.5 GB an hour instead of up to ~5). Direct connections only; through the SFU everyone shares one copy.
const lowViewers = new Set();
const LOW_VIEWER_BPS = 1200000;
// About 540 lines, on a size the GPU encoders take: WebRTC rounds each side of the picture / s, and an odd
// side sends the link to OpenH264 on the CPU (1920x1032 at 1.911 gave 1005x540 and did, measured 2026-12-24)
function lowScale(viewerId) {
  if (!lowViewers.has(viewerId)) return 1;
  const h = pipe.outH || 1080, w = pipe.outW || Math.round(h * 16 / 9);
  if (h <= 540) return 1;
  for (let th = 540; th >= 360; th -= 2) {
    const s = +(h / th).toFixed(3);
    if (Math.round(w / s) % 2 === 0 && Math.round(h / s) % 2 === 0) return s;
  }
  return +(h / 540).toFixed(3);
}
const viewerFps = (viewerId) => (lowViewers.has(viewerId) ? Math.min(30, effFps()) : effFps());

function viewerBitrateCap(viewerId) {
  const preset = liveBitrate();
  if (viewerId && lowViewers.has(viewerId)) return Math.min(LOW_VIEWER_BPS, preset);
  if (share.mode === 'off' || (viewerId && isExcluded(viewerId))) return preset;
  const sharing = [...peerConnections.keys()].filter(id => !isExcluded(id) && viewerWatch.get(id) !== false && !lowViewers.has(id)).length || 1;
  return Math.round(Math.min(preset, Math.max(MIN_SHARE_BPS, share.budget / sharing)));
}

function applySenderLimits() {
  const entries = [...peerConnections];
  if (sfu.pc) entries.push([null, sfu.pc]);
  for (const [viewerId, pc] of entries) {
    // The SFU link carries the one copy everybody watches, so it always gets the whole bitrate
    const isSfu = pc === sfu.pc;
    const cap = isSfu ? liveBitrate() : viewerBitrateCap(viewerId);
    const fps = isSfu ? effFps() : viewerFps(viewerId);
    const scale = isSfu ? 1 : lowScale(viewerId);
    const sender = pc.getSenders().find(s => s.track?.kind === 'video');
    if (!sender) continue;
    const params = sender.getParameters();
    if (!params.encodings?.length) continue;
    const e = params.encodings[0];
    if (e.maxBitrate === cap && e.maxFramerate === fps && (e.scaleResolutionDownBy || 1) === scale) continue;
    e.maxBitrate = cap;
    e.maxFramerate = fps;
    e.scaleResolutionDownBy = scale;
    sender.setParameters(params).catch(() => {});
  }
}

function resetShare() {
  share.mode = 'off';
  share.budget = Infinity;
  share.trialIds = [];
}

function updateUploadBudget(samples, captureSteady) {
  // Viewers on "Economizar dados" have their own small cap and stay out of the sharing
  const eligible = samples.filter(s => !isExcluded(s.id) && !lowViewers.has(s.id));
  // A fresh connection is still ramping up bandwidth estimation, which looks like throttling.
  // So does a capture that stalled (a game hitch, a window switch): fewer frames, lower bitrate,
  // nothing to do with the uplink. Neither may move the budget.
  if (eligible.length < 2 || samples.some(s => s.ageMs < 10000) || !captureSteady) {
    if (eligible.length < 2) resetShare();
    applySenderLimits();
    return;
  }
  // Throttled means WebRTC itself says bandwidth is the limit, not just "sending less than the cap"
  const limited = eligible.filter(s => s.limit === 'bandwidth' && s.targetBitrate < viewerBitrateCap(s.id) * 0.85);
  const total = Math.max(eligible.reduce((sum, s) => sum + s.targetBitrate, 0), MIN_SHARE_BPS * eligible.length);

  if (share.mode === 'off') {
    if (limited.length > 0 && limited.length < eligible.length) {
      share.mode = 'trial';
      share.budget = total;
      share.trialStart = Date.now();
      share.trialIds = limited.map(s => s.id);
    }
  } else if (share.mode === 'trial') {
    if (Date.now() - share.trialStart >= 10000) {
      const stillLow = eligible.filter(s => share.trialIds.includes(s.id) && s.limit === 'bandwidth' && s.targetBitrate < viewerBitrateCap(s.id) * 0.85);
      if (stillLow.length === 0) {
        share.mode = 'on';
      } else {
        for (const s of stillLow) share.excluded.set(s.id, Date.now() + 300000);
        resetShare();
      }
    }
  } else if (limited.length > 0) {
    // Someone is below its share again: the uplink is full at the current total
    share.budget = total;
  } else {
    // Probe back up slowly so a temporary dip doesn't cap the stream forever
    share.budget *= 1.05;
    if (share.budget > presetBitrate() * eligible.length * 1.2) resetShare();
  }
  applySenderLimits();
}

// ======== Stuck encoder recovery ========
// When a link's bitrate drops very low, or the hardware encoder hiccups, WebRTC switches that sender to
// the software encoder (OpenH264) and keeps it there for good, even after things recover: viewers got
// 320x180 at 7 fps until someone reconnected. While the GPU encoder works here, rebuild just that link
// (the viewer swaps to the new one on its own). Not during the standby card, which is software on purpose.
// probed: Chromium has answered (below)
const encoderHeal = { gpuSeen: false, probed: false, softTicks: new Map(), lastAt: new Map(), count: new Map() };
// A link that was on OpenH264 from its very first frame was never rebuilt, since no link had been seen on
// the GPU yet. Chromium says up front whether this PC encodes H264 on the GPU, asked for Main, the profile
// the links prefer (see preferH264): baseline is on the CPU even with an NVIDIA (measured).
navigator.mediaCapabilities?.encodingInfo?.({
  type: 'webrtc',
  video: { contentType: 'video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f', width: 1920, height: 1080, bitrate: 12e6, framerate: 60 }
}).then((info) => {
  if (info.supported && info.powerEfficient) encoderHeal.gpuSeen = true;
  encoderHeal.probed = true;
  // No GPU encoder here: streams start lighter (see cpuEncoder)
  updateCpuPreset();
}).catch(() => {});
function healStuckEncoders(samples) {
  if (!encoderHeal.gpuSeen && samples.some(s => s.gpu)) {
    encoderHeal.gpuSeen = true;
    // A GPU encoder after all: the choice comes back
    updateCpuPreset();
  }
  for (const s of samples) {
    // A link the network holds down would only fall back again on a new one
    // A plain baseline media server link may be on the CPU on purpose (see watchSfuSilence)
    const stuck = encoderHeal.gpuSeen && !s.gpu && !s.idle && !standby.active && !(s.sfu && sfu.plainProfile)
      && s.ageMs > 15000 && s.limit !== 'bandwidth' && /openh264/i.test(s.enc || '');
    const ticks = stuck ? (encoderHeal.softTicks.get(s.id) || 0) + 1 : 0;
    encoderHeal.softTicks.set(s.id, ticks);
    // Each rebuild of the same link waits twice as long as the one before (1, 2, 4, 8, 15 min): an RX 590
    // fell back right after every rebuild and was rebuilt every minute for an hour
    const count = encoderHeal.count.get(s.id) || 0;
    if (ticks < 3 || Date.now() - (encoderHeal.lastAt.get(s.id) || 0) < Math.min(15 * 60000, 60000 * 2 ** count)) continue;
    encoderHeal.count.set(s.id, count + 1);
    encoderHeal.lastAt.set(s.id, Date.now());
    encoderHeal.softTicks.set(s.id, 0);
    reportError('Encoder stuck on software, rebuilding link', null, { viewer: s.viewer, sfu: s.sfu, res: s.res, kbps: Math.round(s.targetBitrate / 1000) });
    if (s.sfu) stopSfu(); // the next stats pass publishes again on a fresh connection
    else createOfferForViewer(s.id).catch(() => {});
  }
}

// ======== Load: a step lower while the PC can't keep up (120 → 60 → 30) ========
// With a game holding the GPU (and a recorder like Medal on the same encoder), 60 fps went out as an
// uneven 35-45 with frames thrown away on the way, which viewers see as stutter. A steady 30 looks smoother
// and halves this app's work (redraw and encode). It tries one step up again a few minutes later; struggling
// again right away keeps it lower longer each time (3, 6, 12 ... 30 min).
let loadPipe = { outFrames: 0, pacerDropped: 0, skipped: 0, at: 0 };
function updateAutoFps(samples) {
  const now = performance.now();
  const secs = loadPipe.at ? (now - loadPipe.at) / 1000 : 0;
  const outFps = secs ? (pipe.outFrames - loadPipe.outFrames) / secs : 0;
  // Thrown away by the pacer, or never drawn because the encoder's side was behind
  const lost = (pipe.pacerDropped - loadPipe.pacerDropped) + (pipe.skipped - (loadPipe.skipped ?? pipe.skipped));
  const dropped = secs ? lost / secs : 0;
  loadPipe = { outFrames: pipe.outFrames, pacerDropped: pipe.pacerDropped, skipped: pipe.skipped, at: now };
  // Links capped at 30 on purpose ("Economizar dados") say nothing about the PC
  const links = samples.filter(s => !s.idle && s.ageMs > 10000 && !lowViewers.has(s.id));
  if (!secs || quality.fps <= 30 || standby.active || privacyAway() || !links.length) { autoFps.overTicks = 0; return; }
  // One step back up at a time: from 30 to 60 on a 120 preset, then the preset
  if (autoFps.active && Date.now() >= autoFps.retryAt) {
    setAutoFps(effFps() < 60 && quality.fps > 60 ? 60 : 0);
    return;
  }
  if (effFps() <= 30) return;
  // Frames the pipeline made that the encoder never sent, the pacer or the worker had to throw away (more
  // than 1 in 20), or an encoder that says the processor is what holds it back
  const sent = Math.max(...links.map(s => s.fps || 0));
  const struggling = outFps >= 40 && (dropped > Math.max(3, outFps * 0.05) || sent < outFps * 0.75 || links.some(s => s.limit === 'cpu'));
  autoFps.overTicks = struggling ? autoFps.overTicks + 1 : 0;
  if (autoFps.overTicks >= 5) setAutoFps(effFps() > 60 ? 60 : 30);
}
// cap: the fps to hold (60 or 30), or 0 for the preset's
function setAutoFps(cap) {
  const before = effFps();
  autoFps.active = cap > 0 && cap < quality.fps;
  autoFps.cap = autoFps.active ? cap : 0;
  autoFps.overTicks = 0;
  if (effFps() < before) {
    autoFps.backoffMs = Date.now() - autoFps.lastOffAt < 90000 ? Math.min(30 * 60000, autoFps.backoffMs * 2) : 3 * 60000;
    autoFps.retryAt = Date.now() + autoFps.backoffMs;
  } else {
    autoFps.lastOffAt = Date.now();
    // Still a step below the preset (30 → 60 on the way back to 120): the next step after the same wait
    if (autoFps.active) autoFps.retryAt = Date.now() + autoFps.backoffMs;
  }
  applyFps();
}

// ======== Stats ========
let statsInterval;
let statsTicks = 0;
let lastPipe = { ...pipe, at: performance.now() };

async function collectSenderStats() {
  const samples = [];
  const entries = [...peerConnections];
  if (sfu.active && sfu.pc) entries.push(['sfu', sfu.pc]);
  for (const [viewerId, pc] of entries) {
    const isSfu = pc === sfu.pc;
    try {
      const stats = await pc.getStats();
      for (const r of stats.values()) {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          const pair = [...stats.values()].find(p => p.type === 'candidate-pair' && p.nominated);
          // Each relayed hop (ours and/or the viewer's allocation) is traffic Cloudflare meters
          const relayHops = pair
            ? [pair.localCandidateId, pair.remoteCandidateId].filter(id => stats.get(id)?.candidateType === 'relay').length
            : 0;
          // The SFU bills what it sends out: one copy of our upload per viewer it serves
          const billedCopies = relayHops + (isSfu ? Math.max(0, roomViewerCount - peerConnections.size) : 0);
          if (pair) {
            const sent = pair.bytesSent || 0;
            if (billedCopies > 0) relayBytesPending += Math.max(0, sent - (pc.lastPairBytes || 0)) * billedCopies;
            pc.lastPairBytes = sent;
          }
          samples.push({
            id: viewerId,
            sfu: isSfu,
            // Not watching us right now (group room): no video goes to it on purpose
            idle: !isSfu && viewerWatch.get(viewerId) === false,
            viewer: viewerId.slice(0, 6),
            ageMs: Math.round(performance.now() - (pc.createdAt || 0)),
            enc: r.encoderImplementation,
            gpu: !!r.powerEfficientEncoder,
            fps: r.framesPerSecond || 0,
            framesEncoded: r.framesEncoded || 0,
            // For the minute's report: what the encoder really put out, and how hard it compressed
            bytesSent: r.bytesSent || 0,
            qpSum: r.qpSum ?? null,
            res: `${r.frameWidth || 0}x${r.frameHeight || 0}`,
            targetBitrate: r.targetBitrate || 0,
            limit: r.qualityLimitationReason,
            // Seconds this link has spent limited by CPU / bandwidth since it was created
            limitCpuS: Math.round(r.qualityLimitationDurations?.cpu || 0),
            limitBwS: Math.round(r.qualityLimitationDurations?.bandwidth || 0),
            encMs: r.framesEncoded ? +(1000 * r.totalEncodeTime / r.framesEncoded).toFixed(1) : null,
            rttMs: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
            relay: pair ? relayHops > 0 : null
          });
        }
      }
    } catch {}
  }
  return samples;
}

function pipelineRates() {
  const now = performance.now();
  const secs = (now - lastPipe.at) / 1000 || 1;
  const outDelta = pipe.outFrames - lastPipe.outFrames;
  const rates = {
    srcFps: +((pipe.inFrames - lastPipe.inFrames) / secs).toFixed(1),
    outFps: +(outDelta / secs).toFixed(1),
    drawMs: outDelta ? +((pipe.busyMs - lastPipe.busyMs) / outDelta).toFixed(2) : null,
    src: `${pipe.srcW}x${pipe.srcH}`,
    out: `${pipe.outW}x${pipe.outH}`,
    // Frames that arrived under 8ms after the previous one, and arrival gaps over 100ms
    bursts: pipe.bursts - lastPipe.bursts,
    longGaps: pipe.longGaps - lastPipe.longGaps,
    maxGapMs: Math.round(pipe.maxGapMs),
    pacerDropped: pipe.pacerDropped - lastPipe.pacerDropped,
    maxQueue: pipe.maxQueue,
    repeats: pipe.repeats - lastPipe.repeats,
    // Frames not drawn because the encoder's side was behind, and how long Chromium took to take each
    // frame (its GPU conversion): over one frame's time means the GPU sets the pace
    skipped: pipe.skipped - lastPipe.skipped,
    writeMs: pipe.writes > lastPipe.writes ? +((pipe.writeMs - lastPipe.writeMs) / (pipe.writes - lastPipe.writes)).toFixed(1) : null,
    writeMsMax: Math.round(pipe.writeMsMax),
    slowWrites: pipe.slowWrites - lastPipe.slowWrites
  };
  pipe.maxGapMs = 0;
  pipe.maxQueue = 0;
  pipe.writeMsMax = 0;
  lastPipe = { ...pipe, at: now };
  return rates;
}

let tickPipe = { inFrames: 0, longGaps: 0 };
function captureSteadySinceLastTick() {
  const steady = pipe.inFrames > tickPipe.inFrames && pipe.longGaps === tickPipe.longGaps;
  tickPipe = { inFrames: pipe.inFrames, longGaps: pipe.longGaps };
  return steady;
}

function startStatsUpdate() {
  clearInterval(statsInterval);
  lastPipe = { ...pipe, at: performance.now() };
  tickPipe = { inFrames: pipe.inFrames, longGaps: pipe.longGaps };
  statsInterval = setInterval(async () => {
    statsTicks++;
    const samples = await collectSenderStats();
    if (samples.length === 0) {
      streamStatsEl.textContent = localStream ? 'Transmitindo (aguardando viewers)' : '';
    } else if (samples.every(x => x.idle)) {
      streamStatsEl.textContent = 'Em grupo: quem está na sala está vendo outra tela agora (o seu som continua indo)';
    } else {
      const s = samples.find(x => x.sfu) || samples.find(x => !x.idle) || samples[0];
      const kbps = samples.map(x => (x.targetBitrate / 1e6).toFixed(1)).join('/');
      const mode = sfu.active ? 'servidor (SFU)' : 'direto';
      streamStatsEl.textContent =
        `${s.res} @ ${s.fps}fps${autoFps.active ? ' ~auto' : ''} | ${s.gpu ? 'GPU' : 'CPU'} | ${kbps} Mbps | ${mode} | ${roomViewerCount} viewer(s)`;
    }
    // The encoder a link names says whose it is ("... (AMDh264Encoder)"); the caps below follow it
    const named = samples.map(x => brandOf(String(x.enc || '').match(/\(([^)]*)\)/)?.[1])).find(Boolean);
    if (named) gpuBrand.name = named;
    const steady = captureSteadySinceLastTick() && !standby.active;
    noteLiveFps(steady && !privacyAway());
    updateUploadBudget(samples.filter(x => !x.sfu && !x.idle), steady);
    healStuckEncoders(samples);
    updateAutoFps(samples);
    await watchSfuSilence(samples);
    updateSfuMode();
    if (statsTicks % 3 === 0) reportHealth(samples);
    if (statsTicks % 30 === 0) {
      const pipeline = pipelineRates();
      if (samples.length) reportQuality(samples, pipeline);
      flushRelayUsage();
    }
  }, 2000);
}

// Feeds the server's monthly TURN cap so relayed traffic can't run past the free tier
let relayBytesPending = 0;
function flushRelayUsage() {
  if (relayBytesPending <= 0) return;
  const bytes = Math.round(relayBytesPending);
  relayBytesPending = 0;
  // The key says it's us streaming in a room; the server counts nothing reported without it
  getSignalUrl().then(url => fetch(`${url}/api/relay-usage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Key': clientKey },
    body: JSON.stringify({ bytes })
  })).catch(() => { relayBytesPending += bytes; });
}

// Per link, where the last report left its counters: the bitrate it really sent over the minute against its
// target, and the average QP (an encoder that overshoots its target gets frames left out by WebRTC)
const reportedOut = new Map();
async function reportQuality(samples, pipeline) {
  const health = await window.electronAPI.getAppHealth?.().catch(() => null);
  const now = performance.now();
  const viewers = samples.map(({ id, targetBitrate, ageMs, bytesSent, qpSum, ...rest }) => {
    // Only the same link as last time: a rebuilt one (same viewer, or the media server's) starts over
    const born = now - ageMs;
    const before = reportedOut.get(id);
    reportedOut.set(id, { born, bytes: bytesSent, qpSum, frames: rest.framesEncoded, at: now });
    const fresh = before && Math.abs(born - before.born) < 5000 && bytesSent >= before.bytes && rest.framesEncoded > before.frames;
    return {
      ...rest,
      kbps: Math.round(targetBitrate / 1000),
      capKbps: Math.round((rest.sfu ? liveBitrate() : viewerBitrateCap(id)) / 1000),
      sentKbps: fresh ? Math.round(8 * (bytesSent - before.bytes) / (now - before.at)) : null,
      qp: fresh && qpSum != null && before.qpSum != null ? +((qpSum - before.qpSum) / (rest.framesEncoded - before.frames)).toFixed(1) : null,
      excluded: isExcluded(id)
    };
  });
  for (const id of reportedOut.keys()) if (!samples.some(s => s.id === id)) reportedOut.delete(id);
  const context = {
    viewers,
    pipeline,
    mode: sfu.active ? 'sfu' : 'p2p',
    capture: captureLabel() === 'native' ? 'native' : fastCapture.active ? 'wgc' : 'dxgi',
    source: currentSource.isScreen ? 'screen' : 'window',
    game: gameOnCapture,
    os: health?.os || null,
    appCpu: health?.cpu || null,
    gpu: health?.gpu || null,
    roomViewers: roomViewerCount,
    preset: `${quality.res}p${quality.fps}`,
    autoFps: autoFps.active,
    targetFps: effFps(),
    // The frame rate the bitrate was set for (see liveFps), and whose encoder it was set for
    bitsFps: Math.round(bitsFps()),
    gpuBrand: gpuBrand.name,
    // Whether this PC was seen encoding on its GPU at all (see encoderHeal), and whether a new size gets a
    // new GPU encoder (AMD, see main.js)
    hwEncoder: encoderHeal.gpuSeen,
    newEncoderPerSize: health?.newEncoderPerSize ?? null,
    // Without one, the lighter preset in force and the choice it stands in for, and whether a preset was
    // picked by hand there (see cpuEncoder)
    cpuPreset: cpuEncoder.active ? `${cpuEncoder.saved.res}p${cpuEncoder.saved.fps}` : null,
    cpuChoice: cpuEncoder.chosen,
    share: share.mode,
    budgetKbps: share.budget === Infinity ? null : Math.round(share.budget / 1000)
  };
  getSignalUrl().then(url => fetch(`${url}/api/errors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'host-stats', level: 'info', message: 'quality', context, room_id: roomId, app_version: '1.8.11', user_agent: navigator.userAgent })
  })).catch(() => {});
}

// ======== Hot-swap window + audio switching ========
const btnSwitchSource = document.getElementById('btn-switch-source');
const switchModal = document.getElementById('switch-modal');
const switchSourceGrid = document.getElementById('switch-source-grid');
const switchAudioList = document.getElementById('switch-audio-list');
const btnCloseModal = document.getElementById('btn-close-modal');
// The dialog only collects choices; Aplicar switches the screen, the sound or both
const switchPick = { sourceId: null, sources: [], sessions: [], audio: 'keep', audioByHand: false };
let liveAudio = null;
const btnSwitchApply = document.getElementById('btn-switch-apply');
const switchSummary = document.getElementById('switch-summary');

btnSwitchSource.addEventListener('click', async () => {
  switchModal.style.display = '';
  switchPick.sourceId = selectedSourceId;
  switchPick.audio = 'keep';
  switchPick.audioByHand = false;
  updateSwitchApply();

  switchSourceGrid.innerHTML = '<div class="loading">Procurando janelas…</div>';
  switchAudioList.innerHTML = '<div class="loading">Procurando apps com som…</div>';

  const [sources, audioResult] = await Promise.all([
    window.electronAPI.getSources(),
    window.electronAPI.listAudioSessions()
  ]);
  renderSwitchSources(sources);
  renderSwitchAudio(audioResult);
});

function renderSwitchSources(sources) {
  liveLists.sourceSig = sourceSignature(sources);
  switchPick.sources = sources;
  sources.forEach(s => knownSources.set(s.id, s));
  // The window being picked may have closed: fall back to what's on air
  if (!sources.some(s => s.id === switchPick.sourceId)) switchPick.sourceId = selectedSourceId;
  const screens = sources.filter(s => s.isScreen);
  const windows = sources.filter(s => !s.isScreen);
  switchSourceGrid.innerHTML = '';

  const addItem = (source) => {
    const item = createSourceItem(source, () => pickSwitchSource(source));
    item.classList.toggle('selected', source.id === switchPick.sourceId);
    if (source.id === selectedSourceId) {
      item.querySelector('.source-label').append(Object.assign(document.createElement('span'), { className: 'now-tag', textContent: 'agora' }));
    }
    switchSourceGrid.appendChild(item);
  };

  if (screens.length > 0) {
    switchSourceGrid.appendChild(sourceSectionLabel('Telas inteiras', SCREENS_HINT));
    screens.forEach(addItem);
    switchSourceGrid.appendChild(sourceSectionLabel('Janelas', WINDOWS_HINT));
  }
  windows.forEach(addItem);
  updateSwitchApply();
}

async function pickSwitchSource(source) {
  switchPick.sourceId = source.id;
  switchSourceGrid.querySelectorAll('.source-item').forEach(el => el.classList.toggle('selected', el.dataset.sourceId === source.id));
  // Like on the setup screen, a game's window brings the game's sound along, unless a sound was picked by hand
  // Only while an app's sound is on air: a stream left on "Sem som" or "Todo o PC" stays that way
  if (!switchPick.audioByHand && typeof liveAudio === 'number') {
    let follow = 'keep';
    const owner = source.isScreen ? null : await window.electronAPI.getWindowOwner(source.id);
    if (switchPick.sourceId !== source.id) return;
    const session = owner && matchOwnerSession(owner, switchPick.sessions);
    if (session && session.pid !== liveAudio) follow = session.pid;
    if (follow !== switchPick.audio) {
      switchPick.audio = follow;
      renderSwitchAudio({ sessions: switchPick.sessions });
    }
  }
  updateSwitchApply();
}

function switchAudioLabel(value) {
  if (value === 'system') return systemAudioName();
  if (value === 'none') return 'Sem som';
  const s = switchPick.sessions.find(x => x.pid === value);
  return s ? s.name : 'outro app';
}

function updateSwitchApply() {
  const source = switchPick.sources.find(s => s.id === switchPick.sourceId);
  const videoChanged = !!source && switchPick.sourceId !== selectedSourceId;
  const audioChanged = switchPick.audio !== 'keep' && switchPick.audio !== liveAudio;
  btnSwitchApply.disabled = !(videoChanged || audioChanged);
  btnSwitchApply.textContent = videoChanged && audioChanged ? 'Trocar tela e som' : videoChanged ? 'Trocar tela' : audioChanged ? 'Trocar som' : 'Aplicar';
  const parts = [];
  if (videoChanged) parts.push(`tela: ${source.name}`);
  if (audioChanged) parts.push(`som: ${switchAudioLabel(switchPick.audio)}`);
  switchSummary.textContent = parts.length ? 'Vai trocar ' + parts.join(' e ') : 'Nada mudou ainda';
}

function renderSwitchAudio(audioResult) {
  switchAudioList.innerHTML = '';
  const sessions = (audioResult && audioResult.sessions) || [];
  switchPick.sessions = sessions;
  liveLists.audioSig = audioSignature(sessions);

  // Without an audio track the connections were set up video-only, so a sound can't be added live
  if (liveAudio === null) {
    switchAudioList.append(Object.assign(document.createElement('p'), {
      className: 'switch-note',
      textContent: 'Esta transmissão começou sem som. Para ter som, pare a transmissão e comece de novo escolhendo um som.'
    }));
    switchPick.audio = 'keep';
    updateSwitchApply();
    return;
  }
  // A redraw keeps what was picked, unless that app is gone
  if (typeof switchPick.audio === 'number' && !sessions.some(s => s.pid === switchPick.audio)) switchPick.audio = 'keep';

  const addOption = (value, children) => {
    const item = document.createElement('div');
    item.className = 'session-item' + (value === switchPick.audio ? ' selected' : '');
    item.setAttribute('role', 'button');
    item.append(...children);
    if (value !== 'keep' && value === liveAudio) {
      item.append(Object.assign(document.createElement('span'), { className: 'now-tag', textContent: 'agora' }));
    }
    item.addEventListener('click', () => {
      switchAudioList.querySelectorAll('.session-item.selected').forEach(el => el.classList.remove('selected'));
      item.classList.add('selected');
      switchPick.audio = value;
      switchPick.audioByHand = value !== 'keep';
      updateSwitchApply();
    });
    switchAudioList.appendChild(item);
  };
  const nameSpan = (text) => Object.assign(document.createElement('span'), { className: 'session-name', textContent: text });

  addOption('keep', [nameSpan('Manter o som atual')]);
  addOption('system', [nameSpan(systemAudioName())]);
  addOption('none', [nameSpan('Sem som')]);
  sessions.forEach(s => addOption(s.pid, sessionRow(s)));
  if (sessions.length === 0) {
    switchAudioList.append(Object.assign(document.createElement('div'), { className: 'empty', textContent: 'Nenhum app tocando som agora' }));
  }
  updateSwitchApply();
}

btnSwitchApply.addEventListener('click', applySwitch);

// ======== Silent audio channel ========
let silentAudio = null;
function silentAudioTrack() {
  if (!silentAudio) {
    const ctx = new AudioContext();
    const destination = ctx.createMediaStreamDestination();
    silentAudio = { ctx, track: destination.stream.getAudioTracks()[0] };
  }
  return silentAudio.track;
}
function releaseSilentAudio() {
  if (!silentAudio) return;
  silentAudio.track.stop();
  silentAudio.ctx.close().catch(() => {});
  silentAudio = null;
}

// ======== Video switching ========
// Names and owners of sources, for the "window closed" recovery below
const knownSources = new Map();
const sourceById = (id) => knownSources.get(id) || { id, name: '', isScreen: String(id).startsWith('screen:') };
let currentSource = { id: null, name: '', isScreen: false, owner: '' };

async function rememberSource(source) {
  currentSource = { id: source.id, name: source.name, isScreen: source.isScreen, owner: '' };
  if (source.isScreen) return;
  const owner = await window.electronAPI.getWindowOwner(source.id);
  if (owner && currentSource.id === source.id) currentSource.owner = owner.name;
}

// Puts a track on every live connection. A viewer can leave (its connection closes) while this runs;
// that one is skipped instead of aborting the swap for everybody else.
async function replaceOnAllSenders(kind, track) {
  for (const pc of sendingPcs()) {
    if (pc.signalingState === 'closed') continue;
    const transceiver = pc.getTransceivers().find(t => t.receiver.track.kind === kind && t.sender);
    if (!transceiver) continue;
    try {
      await transceiver.sender.replaceTrack(track);
    } catch (err) {
      if (pc.signalingState !== 'closed') reportError(`replaceTrack (${kind}) failed: ` + err.message, err.stack);
    }
  }
}

async function replaceVideoTrack(newVideoTrack) {
  await replaceOnAllSenders('video', newVideoTrack);
  const oldVideoTrack = localStream.getVideoTracks()[0];
  if (oldVideoTrack) {
    stopVideoTrack(oldVideoTrack);
    localStream.removeTrack(oldVideoTrack);
  }
  localStream.addTrack(newVideoTrack);
  syncPreview();
}

async function switchVideo(source) {
  const newVideoTrack = await captureVideo(source.id);
  captureStartedAt = Date.now();
  stopStandby();
  await replaceVideoTrack(newVideoTrack);
  selectedSourceId = source.id;
  await rememberSource(source);
  (newVideoTrack.sourceTrack || newVideoTrack).addEventListener('ended', (e) => onCaptureEnded(e.target));
  // Another screen or window: the game is found again from it
  sourceChanged();
}

// What was picked in "Trocar janela ou som". A minimized window gets the card until it's back on screen.
// Returns whether the picture changed now.
async function switchOrWait(source) {
  try {
    await switchVideo(source);
    return true;
  } catch (err) {
    // While waiting for a window to come back, a brief refusal is normal and retried (see checkStandby)
    if (await isMinimizedWindow(source.id)) {
      await rememberSource(source);
      await waitForWindow(false);
      sourceChanged();
      return false;
    }
    if (!standby.active) offerOldCapture('switch', err);
    throw err;
  }
}

// ======== Captured window closed or minimized ========
// A game's window closes at the end of every match. Pausing there (as before) dropped every viewer,
// unnoticed with the app minimized. Now the stream stays up with a "be right back" card, the host
// gets a notification, and the program's window is picked up again by itself when it reappears
// (the same window, the same title, or another window of the same program). A screen that goes away
// still pauses. A window picked while minimized waits the same way, until it's back on screen.
const standby = { active: false, timer: null, id: null, name: '', owner: '', lastIds: '', busy: false, failures: 0, retryAt: 0 };

function standbyCardTrack() {
  const canvas = document.createElement('canvas');
  canvas.width = 1280; canvas.height = 720;
  const g = canvas.getContext('2d');
  const draw = (frog) => {
    g.fillStyle = '#0B1A10'; g.fillRect(0, 0, 1280, 720);
    if (frog) g.drawImage(frog, 560, 170, 160, 147);
    g.textAlign = 'center'; g.fillStyle = '#F3F8EC'; g.font = '600 44px Fredoka, sans-serif';
    g.fillText('O host está trocando de janela…', 640, 400);
    g.fillStyle = '#A9C6AC'; g.font = '28px Inter, sans-serif';
    g.fillText('A transmissão volta sozinha em instantes.', 640, 450);
  };
  const frog = new Image();
  frog.src = '/brand/frog-sleep.svg';
  draw(null);
  // A canvas only yields frames when it's drawn, so redraw twice a second: viewers who join during the
  // wait (and keyframe requests) need fresh frames. Identical frames cost almost nothing to encode.
  const timer = setInterval(() => draw(frog.complete ? frog : null), 500);
  const track = canvas.captureStream(2).getVideoTracks()[0];
  track.contentHint = 'detail';
  track.stopCard = () => clearInterval(timer);
  return track;
}

function onCaptureEnded(endedTrack) {
  if (Date.now() - captureStartedAt < 5000) offerOldCapture('ended');
  if (!isStreaming || !localStream) return;
  const live = localStream.getVideoTracks()[0];
  if (!live || (live.sourceTrack || live) !== endedTrack) return; // already switched away
  if (currentSource.isScreen || !currentSource.id) { pauseStreaming(); return; }
  enterStandby();
}

// The card goes on air (unless it already is) and the window is looked for every 2 s
async function beginStandby(cardOnAir) {
  standby.active = true;
  standby.id = currentSource.id;
  standby.name = currentSource.name;
  standby.owner = currentSource.owner;
  standby.lastIds = '';
  standby.failures = 0;
  standby.retryAt = 0;
  if (!cardOnAir) await replaceVideoTrack(standbyCardTrack());
  selectedSourceId = null;
  clearInterval(standby.timer);
  standby.timer = setInterval(checkStandby, 2000);
}

async function enterStandby() {
  await beginStandby(false);
  const name = standby.name || 'A janela';
  showToast(`"${name}" fechou. Seus amigos veem um aviso; a transmissão volta sozinha quando ela abrir de novo.`);
  window.electronAPI.notify('A janela da transmissão fechou',
    `"${name}" fechou. Seus amigos veem um aviso de "já volta". A transmissão volta sozinha quando a janela abrir de novo, ou escolha outra em Trocar janela ou som.`);
}

// The picked window is minimized (currentSource): the card until it's back on screen
async function waitForWindow(cardOnAir) {
  await beginStandby(cardOnAir);
  showToast(`"${standby.name || 'A janela'}" está minimizada. Seus amigos veem "já volta" até você voltar para ela.`);
}

function stopStandby() {
  clearInterval(standby.timer);
  standby.timer = null;
  standby.active = false;
}

async function checkStandby() {
  if (!isStreaming || !standby.active) return stopStandby();
  if (standby.busy || Date.now() < (standby.retryAt || 0)) return;
  standby.busy = true;
  let match = null;
  try {
    // Cheap check first; the full list (thumbnails) only when a window opened, closed, was minimized or came back
    const ids = await window.electronAPI.getSourceIds();
    if (ids === standby.lastIds) return;
    standby.lastIds = ids;
    // Minimized windows are listed without a picture and can't be captured yet
    const windows = (await window.electronAPI.getSources()).filter(s => !s.isScreen && !s.minimized);
    windows.forEach(s => knownSources.set(s.id, s));
    match = windows.find(s => s.id === standby.id) || windows.find(s => s.name === standby.name);
    if (!match && standby.owner) {
      for (const s of windows) {
        const owner = await window.electronAPI.getWindowOwner(s.id);
        if (owner && owner.name === standby.owner) { match = s; break; }
      }
    }
    if (!match || !standby.active) return;
    await switchVideo(match);
    standby.failures = 0;
    standby.retryAt = 0;
    showToast(`Voltou: mostrando ${match.name}`);
    window.electronAPI.notify('A transmissão voltou', `Mostrando "${match.name}" de novo.`);
  } catch (err) {
    // Minimized again before it could be captured: it comes on when it's back (the list changes then)
    if (match && await isMinimizedWindow(match.id)) return;
    // A window that just reappeared can refuse capture for a moment ("Could not start video source",
    // e.g. a game still switching to fullscreen). Forget the window list so the next pass tries again,
    // instead of waiting for some other window to open or close (seen live: stuck on the standby card).
    standby.lastIds = '';
    standby.failures = (standby.failures || 0) + 1;
    standby.retryAt = Date.now() + Math.min(30000, 1000 * 2 ** standby.failures);
    if (standby.failures <= 3) reportError('Standby recovery failed: ' + err.message, err.stack, { attempt: standby.failures });
    // Refused again and again: likely a game the fast capturer can't take (exclusive fullscreen)
    if (standby.failures === 3) offerOldCapture('standby', err);
  } finally {
    standby.busy = false;
  }
}
document.getElementById('btn-switch-cancel').addEventListener('click', () => { switchModal.style.display = 'none'; });

btnCloseModal.addEventListener('click', () => {
  switchModal.style.display = 'none';
});

switchModal.addEventListener('click', (e) => {
  if (e.target === switchModal) switchModal.style.display = 'none';
});

async function switchAudio(newPid, label = '', { quiet = false } = {}) {
  // Stop old audio
  await window.electronAPI.stopAudioCapture();
  window.electronAPI.removeAudioListeners();
  if (audioWorkletNode) { audioWorkletNode.disconnect(); audioWorkletNode = null; }
  if (audioContext) { audioContext.close(); audioContext = null; }

  // The new sound, or the silent channel for "Sem som" (also the fallback if capture fails)
  let newAudioTrack = silentAudioTrack();
  if (newPid !== 'none') {
    const result = await window.electronAPI.startAudioCapture(newPid === 'system' ? await systemAudioTarget() : newPid);
    if (result.error) {
      showToast('Não deu para trocar o som: ' + result.error);
      newPid = 'none';
      label = 'Sem som';
    } else {
      newAudioTrack = await createAudioTrackFromProcess(result.sampleRate || 48000, result.channels || 2);
    }
  }

  const oldAudioTrack = localStream.getAudioTracks()[0];
  if (oldAudioTrack && oldAudioTrack !== newAudioTrack) {
    localStream.removeTrack(oldAudioTrack);
    if (oldAudioTrack !== silentAudio?.track) oldAudioTrack.stop();
  }
  if (!localStream.getAudioTracks().includes(newAudioTrack)) localStream.addTrack(newAudioTrack);

  // Same audio sender on every connection (and the SFU), so no renegotiation
  await replaceOnAllSenders('audio', newAudioTrack);

  if (typeof newPid === 'number') selectedPid = newPid;
  liveAudio = newPid;
  if (newPid !== 'system') excludedRoots = {};
  renderExcludeDiscord();
  if (!quiet) showToast(`Som trocado para ${label || 'o app escolhido'}`);
}

// ======== "Todo o PC" without the programs friends already hear ========
// Discord (they'd hear the call twice) and FrogPad, the soundboard that plays into the microphone (they'd
// hear each sound through the mic and again through the stream). Each on by default, remembered, and
// switchable live. Windows leaves out one program natively; two go through the helper's mix.
// FrogPad started from its project runs as electron.exe, so it's also found by its window's title.
const EXCLUDABLE = [
  { key: 'discord', name: 'Discord', exe: 'Discord.exe', storage: 'fs-exclude-discord' },
  { key: 'frogpad', name: 'FrogPad', exe: 'FrogPad.exe', title: 'FrogPad', storage: 'fs-exclude-frogpad', onlyWhenOpen: true }
].map(a => Object.assign(a, {
  input: document.getElementById(`exclude-${a.key}`),
  row: document.getElementById(`exclude-${a.key}-row`),
  liveInput: document.getElementById(`exclude-${a.key}-live`),
  liveRow: document.getElementById(`exclude-${a.key}-live-row`),
  open: false
}));
let excludeSupported = false;
let excludedRoots = {}; // key -> top process left out of the live sound
function excludeWanted(a) {
  try { return localStorage.getItem(a.storage) !== '0'; } catch { return true; }
}

async function appRoot(a) {
  const byExe = await window.electronAPI.findAppRoot(a.exe).catch(() => 0);
  if (byExe || !a.title || !window.electronAPI.findWindowRoot) return byExe || 0;
  return window.electronAPI.findWindowRoot(a.title).catch(() => 0);
}

// Which of them are running, and their top processes (the ones wanted out only)
async function wantedRoots() {
  const roots = {};
  for (const a of EXCLUDABLE) {
    const root = await appRoot(a);
    a.open = !!root;
    if (root && excludeWanted(a)) roots[a.key] = root;
  }
  return roots;
}

// On macOS a process tap leaves out the audio processes an app has when the capture starts; one it opens
// later (Discord joining a call) would slip in. So the check below also notices such an app starting to
// play, which restarts the capture with it left out. Windows leaves out the whole program tree by itself.
let excludeIsMac = false;
let excludeAudioSeen = '';
async function excludedPlaying(roots) {
  if (!excludeIsMac || !Object.keys(roots).length) return '';
  const { sessions } = await window.electronAPI.listAudioSessions().catch(() => ({}));
  const pids = new Set((sessions || []).map(s => s.pid));
  return Object.entries(roots).filter(([, pid]) => pids.has(pid)).map(([key]) => key).sort().join(',');
}

// What to ask the capture helper for when "Todo o PC" is picked
async function systemAudioTarget() {
  excludedRoots = {};
  excludeAudioSeen = '';
  if (!excludeSupported) return 'system';
  excludedRoots = await wantedRoots();
  excludeAudioSeen = await excludedPlaying(excludedRoots);
  renderExcludeDiscord();
  const pids = Object.values(excludedRoots);
  return pids.length ? `system-except:${pids.join(',')}` : 'system';
}

const systemAudioName = () => {
  const out = excludeSupported ? EXCLUDABLE.filter(a => excludeWanted(a) && (a.open || !a.onlyWhenOpen)).map(a => a.name) : [];
  return out.length ? `Todo o PC, menos o ${out.join(' e o ')}` : 'Todo o PC';
};

// FrogPad's switch only shows where FrogPad is (or was) open: most people don't have it
function renderExcludeDiscord() {
  for (const a of EXCLUDABLE) {
    const wanted = excludeWanted(a);
    const relevant = excludeSupported && (a.open || !a.onlyWhenOpen);
    a.input.checked = wanted;
    a.liveInput.checked = wanted;
    a.row.hidden = !relevant || getAudioMode() !== 'system';
    a.liveRow.hidden = !relevant || !isStreaming || liveAudio !== 'system';
  }
}

async function setExclude(a, on) {
  try { localStorage.setItem(a.storage, on ? '1' : '0'); } catch {}
  renderExcludeDiscord();
  // Live with the whole PC's sound: apply right away
  if (isStreaming && liveAudio === 'system') {
    await switchAudio('system', '', { quiet: true });
    showToast(on ? `O som do ${a.name} saiu da transmissão` : `O som do ${a.name} voltou para a transmissão`);
  }
}
for (const a of EXCLUDABLE) {
  a.input.addEventListener('change', () => setExclude(a, a.input.checked));
  a.liveInput.addEventListener('change', () => setExclude(a, a.liveInput.checked));
}

// One of them opened after the stream started, or restarted (updates do that): its new process isn't
// excluded yet, so pick it up. Cheap helper calls every 8 s; before going live they only tell whether
// FrogPad is open, so its switch can show.
let excludeWatchBusy = false;
setInterval(async () => {
  if (!excludeSupported || excludeWatchBusy) return;
  const liveSystem = isStreaming && liveAudio === 'system';
  if (!liveSystem && (isStreaming || getAudioMode() !== 'system')) return;
  excludeWatchBusy = true;
  try {
    const roots = await wantedRoots();
    renderExcludeDiscord();
    const liveNow = isStreaming && liveAudio === 'system';
    const changed = JSON.stringify(roots) !== JSON.stringify(excludedRoots)
      || (liveNow && (await excludedPlaying(roots)) !== excludeAudioSeen);
    if (changed && isStreaming && liveAudio === 'system') await switchAudio('system', '', { quiet: true });
  } finally {
    excludeWatchBusy = false;
  }
}, 8000);

window.electronAPI.getPlatform().then(async p => {
  // Windows process loopback and macOS process taps (14.2+) can both leave programs out
  excludeIsMac = p === 'darwin';
  excludeSupported = (p === 'win32' || p === 'darwin') && typeof window.electronAPI.findAppRoot === 'function';
  if (excludeSupported) await wantedRoots();
  renderExcludeDiscord();
});

async function applySwitch() {
  const source = switchPick.sources.find(s => s.id === switchPick.sourceId);
  const videoChanged = !!source && source.id !== selectedSourceId;
  const newAudio = switchPick.audio;
  const audioChanged = newAudio !== 'keep' && newAudio !== liveAudio;
  const audioName = audioChanged ? switchAudioLabel(newAudio) : '';
  switchModal.style.display = 'none';
  if (!videoChanged && !audioChanged) return;

  try {
    // Switch video (a minimized window: the card until it's back, with its own message)
    const shown = videoChanged ? await switchOrWait(source) : true;

    // Switch audio
    if (audioChanged) {
      await switchAudio(newAudio, audioName);
    }

    if (!shown) return;
    if (videoChanged && audioChanged) showToast(`Agora mostrando: ${source.name}, com o som de ${audioName}`);
    else if (videoChanged) showToast(`Agora mostrando: ${source.name}`);
  } catch (err) {
    showToast('Não deu para trocar: ' + err.message);
    reportError('Switch source failed: ' + err.message, err.stack);
  }
}

// ======== Refresh buttons ========
btnRefreshSources.addEventListener('click', () => loadSources());
btnRefreshAudio.addEventListener('click', () => loadAudioSessions());

// ======== Update check ========
// Old builds stutter badly (CPU encoding per viewer) and nothing ever told the host to update
let appVersion = null;

function versionOlder(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

// Downloads in the background and checks the file against the hash the server publishes. It installs when
// the app is closed, or at the next launch on the splash, before the app opens: the app never restarts by
// itself while open. "Reiniciar agora" installs it right away. Without a published hash it falls back to the
// browser download.
const updateText = document.getElementById('update-text');
const updateProgress = document.getElementById('update-progress');
const btnUpdate = document.getElementById('btn-update');

let updateStarted = false;
let latestUpdate = null;
let readyVersion = null;

function offerBrowserDownload(latest, message) {
  readyVersion = null;
  updateText.textContent = message;
  updateProgress.hidden = true;
  btnUpdate.disabled = false;
  btnUpdate.textContent = 'Baixar pelo navegador';
  btnUpdate.onclick = () => window.electronAPI.openDownload(latest.url);
}

function showUpdateReady() {
  updateText.textContent = `Versão ${readyVersion} baixada. Ela entra sozinha quando você fechar ou abrir o FrogShare de novo.`;
  btnUpdate.disabled = false;
  btnUpdate.textContent = 'Reiniciar agora';
  btnUpdate.onclick = installUpdateNow;
}

async function installUpdateNow() {
  btnUpdate.disabled = true;
  // A failure in the app's own process still ends in the browser download, never in a stuck button
  const install = await window.electronAPI.installUpdate().catch(() => ({ ok: false, error: 'o instalador não abriu' }));
  if (install.ok) {
    updateText.textContent = `Atualizando para a versão ${readyVersion}. O FrogShare abre de novo sozinho.`;
    btnUpdate.textContent = 'Instalando…';
  } else if (install.cancelled) {
    showUpdateReady();
  } else {
    offerBrowserDownload(latestUpdate, `Não deu para instalar por aqui (${install.error}).`);
  }
}

async function startUpdate(latest) {
  latestUpdate = latest;
  updateStarted = true;
  btnUpdate.disabled = true;
  btnUpdate.textContent = 'Baixando…';
  updateText.textContent = `Baixando a versão ${latest.version} em segundo plano…`;
  updateProgress.value = 0;
  updateProgress.hidden = false;
  const result = await window.electronAPI.downloadUpdate();
  if (!result.ok) {
    updateStarted = false;
    offerBrowserDownload(latest, `Não deu para atualizar por aqui (${result.error}).`);
    return;
  }
  updateProgress.hidden = true;
  readyVersion = result.version;
  showUpdateReady();
}

window.electronAPI.onUpdateProgress(({ received, total }) => {
  if (total) updateProgress.value = Math.round((received / total) * 100);
  btnUpdate.textContent = `Baixando… ${updateProgress.value}%`;
});

async function checkForUpdate() {
  try {
    appVersion = await window.electronAPI.getAppVersion();
    const url = await getSignalUrl();
    const latest = await (await fetch(`${url}/api/app-version`)).json();
    if (!latest.version || !versionOlder(appVersion, latest.version)) return;
    // Already downloading or downloaded: the banner already says so
    if (updateStarted) return;
    const platform = await window.electronAPI.getPlatform();
    const downloadUrl = platform === 'darwin' ? latest.macUrl : latest.url;
    if (!downloadUrl) return;
    updateText.textContent = `Versão ${latest.version} disponível (você está na ${appVersion}).`;
    // The silent installer (and its published hash) is the Windows build; the Mac .dmg goes through the browser
    if (platform === 'win32' && latest.sha512) {
      // Downloads right away; it installs on its own when the app is closed
      document.getElementById('update-banner').style.display = '';
      startUpdate(latest);
      return;
    } else {
      btnUpdate.textContent = 'Baixar';
      btnUpdate.onclick = () => window.electronAPI.openDownload(downloadUrl);
    }
    document.getElementById('update-banner').style.display = '';
  } catch {}
}

// ======== macOS permissions ========
// Screen and system-audio recording each need a macOS permission that nothing else asks for:
// without them the stream is blank or silent. Walk the host through both on first launch.
const panelPermissions = document.getElementById('panel-permissions');
const btnPermContinue = document.getElementById('btn-perm-continue');
const btnPermRelaunch = document.getElementById('btn-perm-relaunch');
const requestedPermissions = new Set();
let permissionPoll = null;

const audioMissing = (p) => p.audio === 'denied' || p.audio === 'not-determined';
const permissionsMissing = (p) => p.screen !== 'granted' || audioMissing(p);

function renderPermissions(p) {
  for (const row of panelPermissions.querySelectorAll('[data-perm]')) {
    const kind = row.dataset.perm;
    const status = p[kind];
    const granted = status === 'granted';
    // "unknown": the check itself isn't available, so there is nothing useful to ask
    row.hidden = status === 'unknown';
    row.querySelector('.perm-done').hidden = !granted;
    const unsupported = row.querySelector('.perm-unsupported');
    if (unsupported) unsupported.hidden = status !== 'unsupported';
    row.querySelector('.perm-btn').hidden = granted || status === 'unsupported';
    row.querySelector('.perm-hint').hidden = granted || !requestedPermissions.has(kind);
  }
  // Screen access only applies after a relaunch, so after asking that becomes the next step
  const needsRelaunch = p.screen !== 'granted' && requestedPermissions.has('screen');
  btnPermRelaunch.hidden = !needsRelaunch;
  btnPermContinue.hidden = needsRelaunch;
  btnPermContinue.disabled = p.screen !== 'granted';
  document.getElementById('permission-banner').style.display =
    permissionsMissing(p) && panelPermissions.style.display === 'none' ? '' : 'none';
}

async function refreshPermissions() {
  const p = await window.electronAPI.getPermissions();
  renderPermissions(p);
  return p;
}

function showPermissions(show) {
  panelPermissions.style.display = show ? '' : 'none';
  panelSetup.style.display = show ? 'none' : '';
  clearInterval(permissionPoll);
  // Picks up the switch being flipped in System Settings
  if (show) permissionPoll = setInterval(refreshPermissions, 2000);
  refreshPermissions();
}

panelPermissions.querySelectorAll('.perm-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const kind = btn.closest('[data-perm]').dataset.perm;
    btn.disabled = true;
    requestedPermissions.add(kind);
    try {
      renderPermissions(await window.electronAPI.requestPermission(kind));
    } finally {
      btn.disabled = false;
    }
  });
});
btnPermContinue.addEventListener('click', () => { showPermissions(false); loadSources(); });
document.getElementById('btn-perm-skip').addEventListener('click', () => showPermissions(false));
btnPermRelaunch.addEventListener('click', () => window.electronAPI.relaunchApp());
document.getElementById('btn-permission-banner').addEventListener('click', () => showPermissions(true));

async function initPermissions() {
  if (await window.electronAPI.getPlatform() !== 'darwin') return;
  if (permissionsMissing(await refreshPermissions())) showPermissions(true);
}

// ======== Live lists ========
// A game opened while the app is up shows its window and its sound without pressing Atualizar.
// Every few seconds: a cheap id-only window check (thumbnails only when the set changes) and the
// audio session list. Nothing runs while streaming with the modal closed or while minimized.
// windowSig is only ever compared with itself: it says "the set of windows changed", nothing more
const liveLists = { sourceSig: '', windowSig: '', audioSig: '', busy: false, minimized: false, ticks: 0, isMac: false };
window.electronAPI.getPlatform().then(p => { liveLists.isMac = p === 'darwin'; });

async function refreshLiveLists() {
  const modalOpen = switchModal.style.display !== 'none';
  const setupOpen = panelSetup.style.display !== 'none' && !isStreaming;
  if (liveLists.busy || liveLists.minimized || !(modalOpen || setupOpen)) return;
  liveLists.busy = true;
  try {
    // On macOS the window check is Electron's own (expensive), so it runs on every 4th pass only
    const checkWindows = !liveLists.isMac || liveLists.ticks % 4 === 0;
    const [ids, audio] = await Promise.all([
      checkWindows ? window.electronAPI.getSourceIds() : Promise.resolve(''),
      window.electronAPI.listAudioSessions()
    ]);
    if (ids) {
      const changed = liveLists.windowSig && ids !== liveLists.windowSig;
      liveLists.windowSig = ids;
      if (changed) {
        if (modalOpen) renderSwitchSources(await window.electronAPI.getSources());
        else await loadSources({ silent: true });
      }
    }
    if (!audio.error && audioSignature(audio.sessions) !== liveLists.audioSig) {
      const scroll = (modalOpen ? switchAudioList : sessionList).scrollTop;
      if (modalOpen) renderSwitchAudio(audio);
      else await loadAudioSessions({ silent: true, result: audio });
      (modalOpen ? switchAudioList : sessionList).scrollTop = scroll;
    }
  } catch {} finally {
    liveLists.busy = false;
  }
}

// Every 3s while the window has focus, every 6s while it's open behind something else
setInterval(() => {
  liveLists.ticks++;
  if (windowFocused || liveLists.ticks % 2 === 0) refreshLiveLists();
}, 3000);
window.electronAPI.onWindowFocus((focused) => { if (focused) refreshLiveLists(); });
window.electronAPI.onWindowMinimized((minimized) => {
  liveLists.minimized = minimized;
  if (!minimized) refreshLiveLists();
});

// ======== Fast capture switch ========
// Windows Graphics Capture instead of Chromium's default capturer (see main.js). Takes effect on launch.
const fastCapture = { supported: false, active: false, wanted: false };
const fastCaptureRow = document.getElementById('fast-capture-row');
const fastCaptureInput = document.getElementById('fast-capture');
let captureStartedAt = 0;
const captureFallbackBanner = document.getElementById('capture-fallback-banner');

// Windows Graphics Capture failed on what was picked. The 1.0 era saw it fail on exclusive fullscreen
// games (error -2147467259) and 1.6.6 turned it on without testing that mode, so offer the old capturer
// (applied on relaunch) instead of leaving the person stuck. Reported so the field shows how often.
function offerOldCapture(when, err) {
  if (!fastCapture.active || captureFallbackBanner.style.display !== 'none') return;
  reportError('Fast capture failed (' + when + '): ' + (err?.message || 'track ended'), err?.stack, { source: currentSource?.isScreen ? 'screen' : 'window' });
  captureFallbackBanner.style.display = '';
}
document.getElementById('btn-capture-fallback').addEventListener('click', () => {
  fastCapture.wanted = false;
  showToast('Reiniciando o FrogShare com a captura antiga…');
  setTimeout(() => window.electronAPI.setFastCapture(false, true), 900);
});

window.electronAPI.getFastCapture?.().then(state => {
  Object.assign(fastCapture, state);
  captureModeLabel = state.active ? 'wgc' : 'dxgi';
  fastCaptureRow.hidden = !state.supported;
  fastCaptureInput.checked = state.wanted;
}).catch(() => {});
fastCaptureInput.addEventListener('change', async () => {
  const on = fastCaptureInput.checked;
  fastCapture.wanted = on;
  if (isStreaming) {
    await window.electronAPI.setFastCapture(on, false);
    showToast('Vale na próxima vez que você abrir o FrogShare.');
  } else {
    showToast('Reiniciando o FrogShare para trocar a captura…');
    setTimeout(() => window.electronAPI.setFastCapture(on, true), 900);
  }
});

// ======== Direct capture switch ========
// Shown only where it helps (see main.js): on by default there, and switching it while live captures the
// screen again the new way
const nativeCaptureRow = document.getElementById('native-capture-row');
const nativeCaptureInput = document.getElementById('native-capture');
window.electronAPI.getNativeCapture?.().then((state) => {
  Object.assign(nativeCapture, { supported: state.supported, recommended: state.recommended, forced: state.forced });
  nativeCaptureRow.hidden = !(state.supported && (state.recommended || state.forced));
  nativeCaptureInput.checked = nativeCapture.wanted;
  document.getElementById('native-capture-why').textContent = state.build && state.build < 26100
    ? 'nesta versão do Windows' : 'com a captura rápida desligada';
}).catch(() => {});
nativeCaptureInput.addEventListener('change', async () => {
  nativeCapture.wanted = nativeCaptureInput.checked;
  // Turned on by hand: another chance, even after it was lost three times
  if (nativeCapture.wanted) Object.assign(nativeCapture, { off: false, losses: 0 });
  try { localStorage.setItem(NATIVE_CAPTURE_KEY, nativeCapture.wanted ? '1' : '0'); } catch {}
  if (!isStreaming || !currentSource.isScreen || standby.active) return;
  try {
    await switchVideo(sourceById(currentSource.id));
  } catch (err) {
    showToast('Não deu para trocar a captura: ' + err.message);
  }
});

// ======== The room's fixed link ========
// The app keeps one room for good (its id and owner key), so the link friends saved keeps working.
// It can also get a name of its own (frogshare.onrender.com/s/igor); the server keeps that bond.
const ROOM_KEY = 'fs-room';
const OWNED_KEY = 'fs-owned-rooms';
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};
function savedRoom() {
  const r = store.get(ROOM_KEY);
  return r && /^[A-Za-z0-9_-]{1,64}$/.test(r.roomId || '') && typeof r.hostKey === 'string' ? r : null;
}
function keepRoom(r) {
  store.set(ROOM_KEY, { roomId: r.roomId, hostKey: r.hostKey });
  // The keys of rooms used before, so a name you had can be taken back
  const owned = store.get(OWNED_KEY) || {};
  delete owned[r.roomId];
  owned[r.roomId] = r.hostKey;
  store.set(OWNED_KEY, Object.fromEntries(Object.entries(owned).slice(-10)));
}
async function createRoom() {
  const url = await getSignalUrl();
  const res = await fetch(`${url}/api/room/create`);
  if (!res.ok) throw new Error(`o servidor respondeu ${res.status}`);
  const r = await res.json();
  keepRoom(r);
  return r;
}
let roomPromise = null;
function fixedRoom() {
  const r = savedRoom();
  if (r) return Promise.resolve(r);
  roomPromise = roomPromise || createRoom().finally(() => { roomPromise = null; });
  return roomPromise;
}
async function roomLink(id = roomId || savedRoom()?.roomId) {
  const url = await getSignalUrl();
  return id ? `${url}/s/${encodeURIComponent(id)}` : '';
}

const linkText = document.getElementById('room-link-text');
const btnCopyFixed = document.getElementById('btn-copy-fixed-link');
const btnEditLink = document.getElementById('btn-edit-link');
const linkForm = document.getElementById('link-form');
const linkName = document.getElementById('link-name');

async function renderLinkCard() {
  const link = await roomLink(group.guestRoom ? savedRoom()?.roomId : undefined).catch(() => '');
  linkText.textContent = link ? link.replace(/^https?:\/\//, '') : 'O link aparece aqui quando o servidor responder.';
  btnCopyFixed.disabled = !link;
  const url = await getSignalUrl();
  document.getElementById('link-prefix').textContent = url.replace(/^https?:\/\//, '') + '/s/';
  btnEditLink.disabled = isStreaming;
  btnEditLink.title = isStreaming ? 'Pare a transmissão para mudar o link' : '';
}
btnCopyFixed.addEventListener('click', async () => {
  const link = await roomLink(savedRoom()?.roomId);
  navigator.clipboard.writeText(link).then(() => showToast('Link copiado. É só mandar para os amigos.'));
});
btnEditLink.addEventListener('click', () => {
  const open = linkForm.hidden;
  linkForm.hidden = !open;
  btnEditLink.setAttribute('aria-expanded', String(open));
  if (!open) return;
  const current = savedRoom()?.roomId || '';
  linkName.value = /^[0-9a-f]{8}$/.test(current) ? '' : current;
  linkName.focus();
});

// A new room while not live: drop the old connection so the next start joins the new one
function moveToRoom(r) {
  keepRoom(r);
  if (!group.guestRoom && socket) leaveRoomConnection();
  roomLocked = false;
  lockToggle.checked = false;
  linkForm.hidden = true;
  btnEditLink.setAttribute('aria-expanded', 'false');
  btnStart.textContent = startLabel();
  renderLinkCard();
}

linkForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (isStreaming) { showToast('Pare a transmissão para mudar o link.'); return; }
  const name = linkName.value.trim().toLowerCase();
  if (!name) { linkName.focus(); return; }
  try {
    const url = await getSignalUrl();
    const owned = store.get(OWNED_KEY) || {};
    const res = await fetch(`${url}/api/room/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, hostKey: owned[name] || undefined })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showToast(data.error || 'Não deu para usar esse nome.'); linkName.focus(); return; }
    moveToRoom(data);
    showToast('Pronto! Seu link agora é ' + (await roomLink(data.roomId)).replace(/^https?:\/\//, ''));
  } catch (err) {
    showToast('Não deu para mudar o link: ' + err.message);
  }
});
document.getElementById('btn-random-link').addEventListener('click', async () => {
  if (isStreaming) { showToast('Pare a transmissão para mudar o link.'); return; }
  try {
    const url = await getSignalUrl();
    const res = await fetch(`${url}/api/room/create`);
    if (!res.ok) throw new Error(`o servidor respondeu ${res.status}`);
    moveToRoom(await res.json());
    showToast('Link novo pronto. O antigo não leva mais à sua sala.');
  } catch (err) {
    showToast('Não deu para gerar outro link: ' + err.message);
  }
});

// ======== Who's watching ========
const viewerListEl = document.getElementById('viewer-list');
const lockToggle = document.getElementById('lock-toggle');
let viewerList = [];
let viewerListPrimed = false;
let roomLocked = false;
let kickConfirm = { id: null, until: 0 };
// How long someone removed stays out (the owner's pick, remembered), and how many are out right now
const KICK_TIME_KEY = 'fs-kick-minutes';
const kickTime = document.getElementById('kick-time');
const btnClearBans = document.getElementById('btn-clear-bans');
let bannedCount = 0;
try {
  const saved = localStorage.getItem(KICK_TIME_KEY);
  if (saved && [...kickTime.options].some(o => o.value === saved)) kickTime.value = saved;
} catch {}
kickTime.addEventListener('change', () => { try { localStorage.setItem(KICK_TIME_KEY, kickTime.value); } catch {} });
btnClearBans.addEventListener('click', () => {
  socket?.emit('clear-bans');
  showToast('Pronto: quem você expulsou já pode voltar.');
});

function renderViewerList() {
  const owner = !group.guestRoom;
  document.getElementById('lock-row').hidden = !owner;
  document.getElementById('kick-row').hidden = !owner || !viewerList.length;
  btnClearBans.hidden = !owner || !bannedCount;
  btnClearBans.textContent = bannedCount > 1 ? `Deixar voltar as ${bannedCount} pessoas que eu expulsei` : 'Deixar voltar quem eu expulsei';
  const shown = viewerList.slice(0, 30);
  const items = shown.map(v => {
    const li = document.createElement('li');
    li.append(Object.assign(document.createElement('span'), { className: 'viewer-name', textContent: v.name, title: v.name }));
    // Only the room's owner removes people; two clicks, so a slip of the mouse doesn't. The pending
    // confirmation survives the list being redrawn (someone arriving or leaving in between).
    if (owner) {
      const confirming = kickConfirm.id === v.id && Date.now() < kickConfirm.until;
      const kick = document.createElement('button');
      kick.type = 'button';
      kick.className = 'btn btn-ghost viewer-kick' + (confirming ? ' confirm' : '');
      kick.textContent = confirming ? 'Expulsar mesmo?' : 'Expulsar';
      kick.title = `Expulsar ${v.name} da sala`;
      kick.addEventListener('click', () => {
        if (!(kickConfirm.id === v.id && Date.now() < kickConfirm.until)) {
          kickConfirm = { id: v.id, until: Date.now() + 3500 };
          renderViewerList();
          setTimeout(() => { if (kickConfirm.id === v.id && Date.now() >= kickConfirm.until) renderViewerList(); }, 3600);
          return;
        }
        kickConfirm = { id: null, until: 0 };
        socket?.emit('kick-viewer', { viewerId: v.id, minutes: Number(kickTime.value) });
        showToast(`${v.name} foi expulso da sala e fica fora por ${kickTime.selectedOptions[0].textContent}. Para ninguém novo entrar, tranque a sala.`);
      });
      li.append(kick);
    }
    return li;
  });
  if (viewerList.length > shown.length) items.push(Object.assign(document.createElement('li'), { className: 'viewer-more', textContent: `e mais ${viewerList.length - shown.length}` }));
  viewerListEl.replaceChildren(...items);
}

lockToggle.addEventListener('change', () => {
  roomLocked = lockToggle.checked;
  socket?.emit('lock-room', { locked: roomLocked });
  showToast(roomLocked ? 'Sala trancada: quem já está continua, ninguém novo entra.' : 'Sala aberta de novo.');
});

const listNames = (names) => (names.length > 2 ? `${names.slice(0, 2).join(', ')} e mais ${names.length - 2}` : names.join(' e '));
function announceViewers(previous, next) {
  if (!isStreaming) return;
  const before = new Set(previous.map(v => v.id));
  const after = new Set(next.map(v => v.id));
  const joined = next.filter(v => !before.has(v.id)).map(v => v.name);
  const left = previous.filter(v => !after.has(v.id)).map(v => v.name);
  if (joined.length) overlayEvent({ text: `${listNames(joined)} ${joined.length > 1 ? 'entraram' : 'entrou'}`, expand: true });
  else if (left.length) overlayEvent({ text: `${listNames(left)} ${left.length > 1 ? 'saíram' : 'saiu'}` });
}

// ======== Reactions ========
const reactionCounts = new Map();
function renderReactions() {
  const el = document.getElementById('reaction-counts');
  el.hidden = !reactionCounts.size;
  el.replaceChildren(...[...reactionCounts].sort((a, b) => b[1] - a[1]).map(([emoji, n]) => {
    const s = document.createElement('span');
    s.title = `${n}× ${emoji}`;
    s.append(emoji, Object.assign(document.createElement('small'), { textContent: String(n) }));
    return s;
  }));
}

// The "ao vivo" notice over the game shows who arrived and the reactions (see overlay.js)
function overlayEvent(ev) {
  window.electronAPI.overlayEvent?.(ev);
}

// ======== What viewers see when their picture stutters ========
// Every ~6 s: how many frames the capture really delivers, against the target, and what (if anything)
// limits the encoders. The room page uses it to say whether the problem is here or on their side.
let healthPipe = { inFrames: 0, at: 0 };
function reportHealth(samples) {
  if (!socket?.connected || !isStreaming) return;
  const now = performance.now();
  const secs = healthPipe.at ? (now - healthPipe.at) / 1000 : 0;
  const fps = secs > 0 ? (pipe.inFrames - healthPipe.inFrames) / secs : null;
  healthPipe = { inFrames: pipe.inFrames, at: now };
  if (fps == null) return;
  const limits = samples.filter(s => !s.idle).map(s => s.limit).filter(l => l && l !== 'none');
  const limit = limits.includes('cpu') ? 'cpu' : limits.includes('bandwidth') ? 'bandwidth' : limits.length ? 'other' : 'none';
  socket.emit('host-health', { fps: Math.round(fps), target: effFps(), limit, away: privacyAway() || standby.active });
}

// ======== Privacy: the quick pause ========
// A "já volto" card instead of the picture, from the app or from a global shortcut (with a game in
// front). The card is drawn by the pipeline worker, so it takes effect on the very next frame.
const HOTKEY_KEY = 'fs-hotkey';
const GAME_NAME_KEY = 'fs-game-name';
const camSection = document.getElementById('cam-section');
const privacySection = document.getElementById('privacy-section');
const hotkeySelect = document.getElementById('hotkey-select');
const btnQuickPause = document.getElementById('btn-quick-pause');
const privacyStatus = document.getElementById('privacy-status');
const gameNameToggle = document.getElementById('game-name-toggle');
const privacy = { manual: false };
try {
  gameNameToggle.checked = localStorage.getItem(GAME_NAME_KEY) !== '0';
  const savedHotkey = localStorage.getItem(HOTKEY_KEY);
  if (savedHotkey !== null && [...hotkeySelect.options].some(o => o.value === savedHotkey)) hotkeySelect.value = savedHotkey;
} catch {}
// "CommandOrControl" is ⌘ on a Mac, and Alt is ⌥ there: the labels say what to press
const IS_MAC_HOST = /Macintosh|Mac OS X/.test(navigator.userAgent);
if (IS_MAC_HOST) {
  for (const o of hotkeySelect.options) o.textContent = o.textContent.replace('Ctrl', '⌘').replace('Alt', '⌥');
}

const privacyAway = () => privacy.manual;
const currentWorker = () => localStream?.getVideoTracks()[0]?.pipelineWorker || null;

const cardFrog = new Image();
cardFrog.src = '/brand/frog-sleep.svg';
function awayCardCanvas() {
  const c = document.createElement('canvas');
  c.width = 1280; c.height = 720;
  const g = c.getContext('2d');
  g.fillStyle = '#0B1A10';
  g.fillRect(0, 0, 1280, 720);
  if (cardFrog.complete && cardFrog.naturalWidth) g.drawImage(cardFrog, 560, 160, 160, 147);
  g.textAlign = 'center';
  g.fillStyle = '#F3F8EC';
  g.font = '600 46px Fredoka, sans-serif';
  const who = nickname();
  g.fillText(who ? `${who} já volta` : 'Já volto!', 640, 400);
  g.fillStyle = '#A9C6AC';
  g.font = '28px Inter, sans-serif';
  g.fillText('A transmissão continua sozinha em instantes.', 640, 452);
  return c;
}
async function sendAwayState(worker) {
  if (!worker) return;
  if (privacyAway()) {
    try {
      const bitmap = await createImageBitmap(awayCardCanvas());
      worker.postMessage({ card: bitmap, away: privacyAway() }, [bitmap]);
      return;
    } catch {}
  }
  worker.postMessage({ away: privacyAway() });
}
function setAway() {
  sendAwayState(currentWorker());
  renderPrivacy();
  window.electronAPI.setAway?.(privacyAway());
  // Viewers hear about it at once: a still card mustn't read as a frozen stream
  if (socket?.connected && isStreaming) socket.emit('host-health', { fps: null, target: effFps(), limit: 'none', away: privacyAway() || standby.active });
}

function renderPrivacy() {
  const live = isStreaming;
  btnQuickPause.hidden = !live;
  btnQuickPause.setAttribute('aria-pressed', String(privacy.manual));
  const key = hotkeySelect.value ? ` (${hotkeySelect.selectedOptions[0].textContent})` : '';
  document.getElementById('quick-pause-label').textContent = privacy.manual ? 'Voltar a mostrar a tela' : `Pausa rápida${key}`;
  const away = live && privacy.manual;
  privacyStatus.hidden = !away;
  privacyStatus.classList.toggle('is-away', away);
  privacyStatus.textContent = away ? 'Pausa rápida ligada: seus amigos veem "já volto".' : '';
}

// The quick pause from anywhere, a game in front included (a global shortcut, registered while live)
async function applyHotkey() {
  const accelerator = isStreaming ? hotkeySelect.value : '';
  const result = await window.electronAPI.setHotkey?.(accelerator).catch(() => null);
  if (accelerator && result && !result.ok) {
    showToast(`O atalho ${hotkeySelect.selectedOptions[0].textContent} já é usado por outro programa. Escolha outro em Privacidade.`);
  }
}
hotkeySelect.addEventListener('change', () => {
  try { localStorage.setItem(HOTKEY_KEY, hotkeySelect.value); } catch {}
  applyHotkey();
  renderPrivacy();
});
function toggleQuickPause() {
  if (!isStreaming) return;
  privacy.manual = !privacy.manual;
  setAway();
  overlayEvent({ text: privacy.manual ? 'Pausa rápida: seus amigos veem "já volto"' : 'Sua tela voltou para a transmissão', expand: true });
}
btnQuickPause.addEventListener('click', toggleQuickPause);
window.electronAPI.onPrivacyHotkey?.(toggleQuickPause);

// ======== The game's name, for viewers ========
// A window: the program it belongs to. A whole screen: the last known game seen in front on it, from
// the capture helper's foreground watcher (which runs only then).
let currentGame = null;
const fgWatch = { source: null, supported: false };
// Whether a known game is what's being captured: its window, or on a whole screen the game last seen in
// front on it. A game draws all the time, so the pipeline's still-screen repeats stay off for it (a gap
// there is a stall that viewers really see, and the numbers must keep showing it).
let gameOnCapture = false;
function setGameOnCapture(on) {
  if (gameOnCapture === !!on) return;
  gameOnCapture = !!on;
  currentWorker()?.postMessage({ keepAlive: !gameOnCapture });
}
function setGame(name) {
  if (currentGame === name) return;
  currentGame = name;
  sendGame();
}
function sendGame() {
  if (socket?.connected && isStreaming) socket.emit('set-game', { game: gameNameToggle.checked ? currentGame : null });
}

function onForeground(fg) {
  if (!isStreaming || !fgWatch.source || !fg?.onCaptured) return;
  const name = gameNameFor(fg.exe);
  if (name) setGame(name);
  setGameOnCapture(!!name);
}
window.electronAPI.onForeground?.(onForeground);

function syncForegroundWatch() {
  const want = fgWatch.supported && isStreaming && currentSource.isScreen;
  const source = want ? currentSource.id : null;
  if (source === fgWatch.source) return;
  fgWatch.source = source;
  window.electronAPI.watchForeground?.(source)?.catch?.(() => {});
}

gameNameToggle.addEventListener('change', () => {
  try { localStorage.setItem(GAME_NAME_KEY, gameNameToggle.checked ? '1' : '0'); } catch {}
  sendGame();
  syncForegroundWatch();
});
async function updateGameFromSource() {
  // A whole screen: named once the watcher sees a known game in front
  if (currentSource.isScreen) { setGame(null); setGameOnCapture(false); return; }
  const id = currentSource.id;
  const owner = id ? await window.electronAPI.getWindowOwner(id).catch(() => null) : null;
  if (currentSource.id !== id) return;
  setGame(owner ? gameNameFor(owner.name) : null);
  setGameOnCapture(!!(owner && gameNameFor(owner.name)));
}

// ======== Camera in a corner ========
// Composited into the stream by the pipeline worker (one drawImage per frame), so it costs little and
// follows any change of window. Hidden while "já volto" is up.
const CAM_KEY = 'fs-cam';
// Anywhere and any size, like in OBS: dragged on the preview while live, or from the corner and size
// shortcuts. w is the camera's width as a share of the picture's; x and y place it between the edges
// (0 = left or top, 1 = right or bottom). 1.7.0 saved a corner and a size instead.
const CAM_SIZES = { s: 0.2, m: 0.28, l: 0.38 };
const CAM_CORNERS = { tl: [0, 0], tr: [1, 0], bl: [0, 1], br: [1, 1] };
const cam = (() => {
  const saved = store.get(CAM_KEY) || {};
  const corner = CAM_CORNERS[saved.pos] || CAM_CORNERS.br;
  const num = (v, fallback) => Number.isFinite(v) ? v : fallback;
  return {
    enabled: !!saved.enabled, deviceId: saved.deviceId || '', track: null,
    x: num(saved.x, corner[0]), y: num(saved.y, corner[1]), w: num(saved.w, CAM_SIZES[saved.size] || CAM_SIZES.m)
  };
})();
const camToggle = document.getElementById('cam-toggle');
const camOptions = document.getElementById('cam-options');
const camDevice = document.getElementById('cam-device');
const camNote = document.getElementById('cam-note');
const camLayout = () => ({ x: cam.x, y: cam.y, w: cam.w });
function saveCam() { store.set(CAM_KEY, { enabled: cam.enabled, deviceId: cam.deviceId, x: cam.x, y: cam.y, w: cam.w }); }
function setCamLayout(next, save = true) {
  Object.assign(cam, next);
  cam.x = Math.min(1, Math.max(0, cam.x));
  cam.y = Math.min(1, Math.max(0, cam.y));
  cam.w = Math.min(0.6, Math.max(0.1, cam.w));
  currentWorker()?.postMessage({ camLayout: camLayout() });
  if (save) { saveCam(); renderCam(); }
}

function attachCam(worker) {
  if (!worker || !cam.track || cam.track.readyState !== 'live') return;
  try {
    // A clone per worker: each one reads (and ends) its own
    const clone = cam.track.clone();
    const processor = new MediaStreamTrackProcessor({ track: clone, maxBufferSize: 1 });
    for (const t of worker.camClones || []) t.stop();
    worker.camClones = [clone];
    worker.postMessage({ cam: processor.readable, camLayout: camLayout() }, [processor.readable]);
  } catch (err) {
    reportError('Camera attach failed: ' + err.message, err.stack);
  }
}
function attachWorkerExtras(worker) {
  worker.postMessage({ keepAlive: !gameOnCapture });
  if (privacyAway()) sendAwayState(worker);
  if (cam.track) attachCam(worker);
}

const camConstraints = (deviceId) => ({
  video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30, max: 30 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
  audio: false
});
async function openCamera() {
  try {
    return await navigator.mediaDevices.getUserMedia(camConstraints(cam.deviceId));
  } catch (err) {
    // The saved camera was unplugged: any camera will do
    if (cam.deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      cam.deviceId = '';
      return navigator.mediaDevices.getUserMedia(camConstraints(''));
    }
    throw err;
  }
}
function camError(err) {
  camNote.textContent = err.name === 'NotAllowedError'
    ? (IS_MAC_HOST
      ? 'O macOS bloqueou a câmera. Libere em Ajustes do Sistema > Privacidade e Segurança > Câmera e abra o FrogShare de novo.'
      : 'O Windows bloqueou a câmera. Libere em Configurações > Privacidade e segurança > Câmera.')
    : err.name === 'NotReadableError' ? 'A câmera está sendo usada por outro programa.' : 'Não deu para abrir a câmera: ' + err.message;
}
async function startCam() {
  if (cam.track) return;
  try {
    const stream = await openCamera();
    cam.track = stream.getVideoTracks()[0];
    cam.deviceId = cam.track.getSettings().deviceId || cam.deviceId;
    camNote.textContent = '';
    cam.track.addEventListener('ended', () => { if (cam.track?.readyState === 'ended') { cam.track = null; camNote.textContent = 'A câmera foi desligada.'; } });
    if (!isStreaming) { stopCam(); return; }
    attachCam(currentWorker());
    loadCamDevices();
  } catch (err) {
    camError(err);
  }
}
function stopCam() {
  if (cam.track) { cam.track.stop(); cam.track = null; }
  const worker = currentWorker();
  if (worker) {
    worker.postMessage({ cam: null });
    for (const t of worker.camClones || []) t.stop();
    worker.camClones = [];
  }
}
async function loadCamDevices() {
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    camDevice.replaceChildren(...devices.map((d, i) => Object.assign(document.createElement('option'), {
      value: d.deviceId, textContent: d.label || `Câmera ${i + 1}`, selected: d.deviceId === cam.deviceId
    })));
    if (!devices.length) camNote.textContent = 'Nenhuma câmera encontrada.';
  } catch {}
}
function renderCam() {
  camToggle.checked = cam.enabled;
  camOptions.hidden = !cam.enabled;
  // A shortcut stays lit only while the camera is exactly there (a drag puts it somewhere in between)
  document.querySelectorAll('input[name="cam-pos"]').forEach(r => { r.checked = CAM_CORNERS[r.value][0] === cam.x && CAM_CORNERS[r.value][1] === cam.y; });
  document.querySelectorAll('input[name="cam-size"]').forEach(r => { r.checked = Math.abs(CAM_SIZES[r.value] - cam.w) < 0.005; });
}
camToggle.addEventListener('change', async () => {
  cam.enabled = camToggle.checked;
  saveCam();
  renderCam();
  if (!cam.enabled) { stopCam(); return; }
  if (isStreaming) { await startCam(); return; }
  // Not live yet: open it once, to ask for permission and to learn the cameras' names
  try {
    const stream = await openCamera();
    stream.getTracks().forEach(t => t.stop());
    camNote.textContent = 'A câmera aparece quando você começar a transmitir.';
    loadCamDevices();
  } catch (err) {
    camError(err);
  }
});
camDevice.addEventListener('change', () => {
  cam.deviceId = camDevice.value;
  saveCam();
  if (isStreaming && cam.enabled) { stopCam(); startCam(); }
});
document.querySelectorAll('input[name="cam-pos"], input[name="cam-size"]').forEach(input => {
  input.addEventListener('change', () => {
    if (input.name === 'cam-pos') setCamLayout({ x: CAM_CORNERS[input.value][0], y: CAM_CORNERS[input.value][1] });
    else setCamLayout({ w: CAM_SIZES[input.value] });
  });
});
renderCam();

// ---- Moving it on the preview ----
// A frame over the camera in the preview: drag it anywhere, pull its corner to change the size. It
// follows where the pipeline really drew the camera (camRect, as shares of the picture).
const camHandle = document.getElementById('cam-handle');
const camDrag = { active: null, startX: 0, startY: 0, start: null, rect: null, box: null };
// Where the picture sits inside the preview element (object-fit: contain leaves bars on two sides)
function previewBox() {
  const r = localPreview.getBoundingClientRect();
  const vw = localPreview.videoWidth, vh = localPreview.videoHeight;
  if (!vw || !vh || !r.width || !r.height) return null;
  const s = Math.min(r.width / vw, r.height / vh);
  const w = vw * s, h = vh * s;
  return { left: (r.width - w) / 2, top: (r.height - h) / 2, w, h };
}
function placeCamHandle(rect, force = false) {
  camDrag.rect = rect || null;
  if (camDrag.active) return;
  const box = rect && localPreview.srcObject && previewBox();
  // Called for every frame: only touch the page when something moved
  const key = box ? `${rect.join()}|${box.left}|${box.top}|${box.w}` : '';
  if (key === camDrag.placed && !force) return;
  camDrag.placed = key;
  camHandle.hidden = !box;
  if (!box) return;
  camHandle.style.left = `${box.left + rect[0] * box.w}px`;
  camHandle.style.top = `${box.top + rect[1] * box.h}px`;
  camHandle.style.width = `${rect[2] * box.w}px`;
  camHandle.style.height = `${rect[3] * box.h}px`;
}
camHandle.addEventListener('pointerdown', (e) => {
  const box = previewBox();
  if (!box || !camDrag.rect || e.button !== 0) return;
  e.preventDefault();
  camHandle.setPointerCapture(e.pointerId);
  camDrag.active = e.target.closest('.cam-resize') ? 'resize' : 'move';
  camDrag.startX = e.clientX;
  camDrag.startY = e.clientY;
  camDrag.start = camDrag.rect.slice();
  camDrag.box = box;
  camHandle.classList.add('dragging');
});
camHandle.addEventListener('pointermove', (e) => {
  if (!camDrag.active) return;
  const { box, start } = camDrag;
  const dx = (e.clientX - camDrag.startX) / box.w, dy = (e.clientY - camDrag.startY) / box.h;
  // The margin the pipeline keeps around the camera, as shares of the picture
  const mx = 0.025 * box.h / box.w, my = 0.025;
  let [x, y, w, h] = start;
  if (camDrag.active === 'resize') {
    // The corner follows the pointer whichever way it goes more, keeping the camera's shape
    const dw = Math.abs(dx) >= Math.abs(dy * w / h) ? dx : dy * w / h;
    const k = Math.max(0.1, Math.min(0.6, w + dw)) / w;
    w *= k; h *= k;
  } else {
    x += dx; y += dy;
  }
  x = Math.min(Math.max(x, mx), Math.max(mx, 1 - mx - w));
  y = Math.min(Math.max(y, my), Math.max(my, 1 - my - h));
  camHandle.style.left = `${box.left + x * box.w}px`;
  camHandle.style.top = `${box.top + y * box.h}px`;
  camHandle.style.width = `${w * box.w}px`;
  camHandle.style.height = `${h * box.h}px`;
  // The same placement in the pipeline's terms: between the edges, minus the margins
  const freeX = 1 - 2 * mx - w, freeY = 1 - 2 * my - h;
  setCamLayout({ w, x: freeX > 0 ? (x - mx) / freeX : 0, y: freeY > 0 ? (y - my) / freeY : 0 }, false);
});
function endCamDrag() {
  if (!camDrag.active) return;
  camDrag.active = null;
  camHandle.classList.remove('dragging');
  saveCam();
  renderCam();
}
camHandle.addEventListener('pointerup', endCamDrag);
camHandle.addEventListener('pointercancel', endCamDrag);
window.addEventListener('resize', () => placeCamHandle(camDrag.rect, true));
if (cam.enabled) loadCamDevices();

// ======== Live extras on and off ========
function startLiveExtras() {
  Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000, lastOffAt: 0 });
  // The capture was made before this: it gets the preset's fps too. A stream that ended on 30 fps used to
  // hand the next one a worker kept at 30 while everything else said 60, for the whole stream (a week of
  // streams to 2026-12-15: 107 of 240 minutes on one PC, 91 of 144 on another).
  applyFps();
  loadPipe = { outFrames: pipe.outFrames, pacerDropped: pipe.pacerDropped, skipped: pipe.skipped, at: 0 };
  reactionCounts.clear();
  renderReactions();
  lowViewers.clear();
  privacy.manual = false;
  // A new stream gets the hardware encoder trick again (see watchSfuSilence)
  sfu.plainProfile = false;
  sfu.silentFailures = 0;
  healthPipe = { inFrames: pipe.inFrames, at: performance.now() };
  syncForegroundWatch();
  applyHotkey();
  if (cam.enabled) startCam();
  updateGameFromSource();
  sendGame();
  renderPrivacy();
  renderLinkCard();
  renderViewerList();
}
function stopLiveExtras() {
  stopCam();
  // The next stream starts at the preset, and so does its capture (see startLiveExtras)
  Object.assign(autoFps, { active: false, cap: 0, overTicks: 0 });
  renderQualityControls();
  privacy.manual = false;
  syncForegroundWatch();
  applyHotkey();
  window.electronAPI.setAway?.(false);
  currentGame = null;
  gameOnCapture = false;
  lowViewers.clear();
  viewerList = [];
  renderViewerList();
  renderPrivacy();
  setTimeout(renderLinkCard);
}
function sourceChanged() {
  syncForegroundWatch();
  updateGameFromSource();
}

window.electronAPI.getPlatform().then(p => {
  // The foreground watcher is part of the Windows capture helper
  fgWatch.supported = p === 'win32' && typeof window.electronAPI.watchForeground === 'function';
});
renderPrivacy();
fixedRoom().then(renderLinkCard).catch(() => renderLinkCard());

// ======== Init ========
// The window's frame takes this page's theme: the title bar is drawn here, and Windows paints its buttons
// and border to match (src/main.js). null: following the system.
function syncWindowTheme() {
  window.electronAPI.setWindowTheme?.(document.documentElement.getAttribute('data-theme'));
}
new MutationObserver(syncWindowTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
syncWindowTheme();
initPermissions();
loadSources();
loadAudioSessions();
renderQualityControls();
checkForUpdate();
// For sessions left open for days: look again every few hours
setInterval(checkForUpdate, 6 * 3600 * 1000);

// Wake the Render free-tier server early so "Iniciar" doesn't wait on a cold start. It sleeps after
// 15 idle minutes and the app can stay open for days, so also wake it when the window gets focus
// (someone about to start), at most every 10 minutes. While live, Socket.IO's pings keep it awake.
let lastWarmAt = 0;
function warmServer() {
  if (Date.now() - lastWarmAt < 10 * 60 * 1000) return;
  lastWarmAt = Date.now();
  // (The relay's credentials come only after joining a room: see 'room-update')
  getSignalUrl().then(url => {
    fetch(`${url}/health`).catch(() => {});
  });
}
warmServer();
window.electronAPI.onWindowFocus((focused) => { if (focused && !isStreaming) warmServer(); });
