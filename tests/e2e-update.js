// Update on launch (1.8.5): the dev app (hidden, a profile made for each case) talks to a stand-in update
// server here, which offers version 9.9.9 with a stand-in installer: a tiny program that only writes down how
// it was started, next to itself. FS_UPDATE_TEST=1 lets the dev app install it; FS_UPDATE_DIR keeps it out of
// the real temp folder, so neither the installed FrogShare nor its downloads are touched.
// Usage: npx electron tests/e2e-update.js
const { app } = require('electron');
const { spawn, execSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const REPO = path.resolve(__dirname, '..');
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const CSC = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
const PORT = 9338;
const WORK = path.join(os.tmpdir(), `frogshare-update-test-${process.pid}`);
const wait = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
app.on('window-all-closed', () => {});

// ---- The stand-in installer: a windowless program, so nothing shows when it runs ----
function buildStub() {
  fs.mkdirSync(WORK, { recursive: true });
  const cs = path.join(WORK, 'stub.cs');
  fs.writeFileSync(cs, 'using System; using System.IO;\nclass Stub { static void Main(string[] args) {\n' +
    '  File.AppendAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ran.txt"), string.Join(" ", args) + Environment.NewLine);\n} }\n');
  const exe = path.join(WORK, 'stub.exe');
  execFileSync(CSC, ['-nologo', '-target:winexe', `-out:${exe}`, cs], { stdio: 'ignore' });
  const bytes = fs.readFileSync(exe);
  return { bytes, size: bytes.length, sha512: crypto.createHash('sha512').update(bytes).digest('base64') };
}

// ---- Stand-in update server: /api/app-version and the installer; everything else is a 404 ----
const server = { offer: '9.9.9', hold: null, asked: 0 };
let stub;
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.url.startsWith('/api/app-version')) {
        server.asked++;
        if (server.hold) await server.hold;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version: server.offer, minimum: '1.6.6', url: `${server.base}/setup.exe`, size: stub.size, sha512: stub.sha512 }));
      } else if (req.url === '/setup.exe') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(stub.bytes);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    srv.listen(0, '127.0.0.1', () => { server.base = `http://127.0.0.1:${srv.address().port}`; resolve(srv); });
  });
}

// ---- The dev app, one case at a time ----
let cdp = null, cdpId = 0;
const pendingCalls = new Map();
function launch(name, { test = true } = {}) {
  const profile = path.join(WORK, name, 'profile');
  const updates = path.join(WORK, name, 'updates');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(updates, { recursive: true });
  const env = { ...process.env, SIGNAL_SERVER: server.base, FS_USERDATA: profile, FS_UPDATE_DIR: updates };
  delete env.FROGSHARE_MULTI;
  if (test) env.FS_UPDATE_TEST = '1';
  else delete env.FS_UPDATE_TEST;
  const proc = spawn(ELECTRON, [REPO, '--hidden', `--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' });
  proc.exited = new Promise(r => proc.once('exit', r));
  return { proc, profile, updates };
}
async function exitedWithin(proc, ms) {
  return Promise.race([proc.exited.then(() => true), wait(ms).then(() => false)]);
}
function kill(proc) {
  try { execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' }); } catch {}
}
async function connectApp() {
  for (let i = 0; i < 80; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const t = targets.find(x => x.type === 'page' && x.url.includes('host.html'));
      if (t) {
        cdp = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((res, rej) => { cdp.addEventListener('open', res); cdp.addEventListener('error', rej); });
        cdp.addEventListener('message', e => { const m = JSON.parse(e.data); const p = pendingCalls.get(m.id); if (p) { pendingCalls.delete(m.id); p(m); } });
        return true;
      }
    } catch {}
    await wait(250);
  }
  return false;
}
async function evalApp(expression) {
  const id = ++cdpId;
  const reply = await new Promise(resolve => { pendingCalls.set(id, resolve); cdp.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
  if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || 'erro no app');
  return reply.result.result.value;
}
async function untilApp(code, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evalApp(code)) return true; } catch {} await wait(200); }
  return false;
}
const ranWith = (dir) => { try { return fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8').trim().split(/\r?\n/); } catch { return []; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function seedReady(c, { version = '9.9.9', sha512 = stub.sha512, file = true } = {}) {
  fs.writeFileSync(path.join(c.profile, 'update-ready.json'), JSON.stringify({ version, size: stub.size, sha512 }));
  if (file) fs.writeFileSync(path.join(c.updates, `FrogShare-Setup-${version}.exe`), stub.bytes);
}
// Prepared before the app starts: launch() makes the folders, so make them here the same way
function prepared(name, seed) {
  const profile = path.join(WORK, name, 'profile');
  const updates = path.join(WORK, name, 'updates');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(updates, { recursive: true });
  seed({ profile, updates });
}

app.whenReady().then(async () => {
  let srv = null;
  const running = [];
  try {
    stub = buildStub();
    srv = await startServer();

    // ===== A: found while the app is open =====
    let release;
    server.hold = new Promise(r => { release = r; });
    server.offer = '9.9.9';
    const a = launch('a');
    running.push(a.proc);
    // The page's script must have run first: assigned before it, windowFocused would be a different variable
    check('o app abre', await connectApp() && await untilApp(`typeof autoInstall === 'object'`, 10000));
    // Hidden test window: the page starts out believing it's in front. Here it starts behind a game.
    await evalApp(`windowFocused = false; true`);
    release();
    server.hold = null;
    check('baixa a versão nova e confere', await untilApp(`autoInstall.version === '9.9.9'`, 15000),
      await evalApp(`document.getElementById('update-text').textContent`).catch(() => ''));
    const ready = readJson(path.join(a.profile, 'update-ready.json'));
    check('guarda que ela está pronta, para instalar ao abrir', ready?.version === '9.9.9' && ready.sha512 === stub.sha512 && fs.existsSync(path.join(a.updates, 'FrogShare-Setup-9.9.9.exe')));
    check('com o jogo na frente, não reinicia', await evalApp(`autoInstall.timer === null && document.getElementById('btn-update-later').hidden`)
      && /fechar ou abrir o FrogShare de novo/.test(await evalApp(`document.getElementById('update-text').textContent`)));

    await evalApp(`windowFocused = true; maybeAutoInstall(); true`);
    const counting = await evalApp(`({ timer: !!autoInstall.timer, text: document.getElementById('update-text').textContent, later: !document.getElementById('btn-update-later').hidden })`);
    check('com o FrogShare na frente, conta 10 s para reiniciar', counting.timer && counting.later && /reinicia para atualizar em 10 s/.test(counting.text), counting.text);

    await evalApp(`document.getElementById('btn-update-later').click(); true`);
    check('"Agora não" para a contagem', await evalApp(`autoInstall.declined && autoInstall.timer === null && document.getElementById('btn-update-later').hidden`));
    await wait(3500);
    check('e ela não volta nesta sessão', await evalApp(`autoInstall.timer === null`));

    await evalApp(`autoInstall.declined = false; maybeAutoInstall(); true`);
    await evalApp(`starting = true; true`);
    check('começar a transmitir cancela a contagem', await untilApp(`autoInstall.timer === null`, 2500));
    await wait(3500);
    check('e ela não volta enquanto transmite', await evalApp(`autoInstall.timer === null`));
    await evalApp(`starting = false; true`);
    check('terminou: a contagem volta sozinha', await untilApp(`!!autoInstall.timer`, 4500));

    check('no fim da contagem o app fecha para instalar', await exitedWithin(a.proc, 16000));
    check('o instalador abriu como atualização, em silêncio, e reabre o app', ranWith(a.updates).join('|') === '--updated /S --force-run', JSON.stringify(ranWith(a.updates)));
    check('conta uma tentativa automática', readJson(path.join(a.profile, 'update-tries.json'))?.count === 1);
    try { cdp?.close(); } catch {}

    // ===== B: already downloaded, installs at launch before any window =====
    prepared('b', (c) => seedReady(c));
    server.asked = 0;
    let b = launch('b');
    running.push(b.proc);
    check('ao abrir, instala a versão já baixada e fecha', await exitedWithin(b.proc, 15000));
    check('o instalador abriu como atualização e reabre o app', ranWith(b.updates).join('|') === '--updated /S --force-run', JSON.stringify(ranWith(b.updates)));
    check('sem janela: a página nem chegou a abrir', server.asked === 0, `${server.asked} pedidos`);
    // As if the install hadn't taken: a second try, then it stops trying on its own
    b = launch('b');
    running.push(b.proc);
    check('se voltou na versão antiga, tenta mais uma vez', await exitedWithin(b.proc, 15000) && ranWith(b.updates).length === 2);
    b = launch('b');
    running.push(b.proc);
    check('depois de duas tentativas, abre normalmente', await connectApp() && !(await exitedWithin(b.proc, 1500)) && ranWith(b.updates).length === 2);
    check('e o aviso fica só com o botão, sem contagem', await untilApp(`autoInstall.version === '9.9.9' && autoInstall.allowed === false`, 15000)
      && await evalApp(`windowFocused = true; maybeAutoInstall(); autoInstall.timer === null`));
    try { cdp?.close(); } catch {}
    kill(b.proc);

    // ===== C: the saved installer changed =====
    server.offer = '0.0.1';
    prepared('c', (c) => seedReady(c, { sha512: crypto.createHash('sha512').update('outro').digest('base64') }));
    const c = launch('c');
    running.push(c.proc);
    check('instalador que não confere: não instala e abre normalmente', await connectApp() && !ranWith(c.updates).length);
    check('e apaga o arquivo e o aviso', !fs.existsSync(path.join(c.profile, 'update-ready.json')) && !fs.existsSync(path.join(c.updates, 'FrogShare-Setup-9.9.9.exe')));
    try { cdp?.close(); } catch {}
    kill(c.proc);

    // ===== D: already on that version (an older one, here) =====
    prepared('d', (c) => { seedReady(c, { version: '0.0.1' }); fs.writeFileSync(path.join(c.updates, 'FrogShare-Setup-9.9.9.exe'), stub.bytes); });
    const d = launch('d');
    running.push(d.proc);
    check('versão já instalada: abre normalmente', await connectApp() && !ranWith(d.updates).length);
    check('e apaga o instalador velho, deixando o mais novo', !fs.existsSync(path.join(d.profile, 'update-ready.json'))
      && !fs.existsSync(path.join(d.updates, 'FrogShare-Setup-0.0.1.exe')) && fs.existsSync(path.join(d.updates, 'FrogShare-Setup-9.9.9.exe')));
    try { cdp?.close(); } catch {}
    kill(d.proc);

    // ===== E: a dev run without FS_UPDATE_TEST never installs =====
    prepared('e', (c) => seedReady(c));
    const e = launch('e', { test: false });
    running.push(e.proc);
    check('rodando do código, sem o modo de teste, nunca instala', await connectApp() && !(await exitedWithin(e.proc, 1500)) && !ranWith(e.updates).length);
    try { cdp?.close(); } catch {}
    kill(e.proc);
  } catch (err) {
    console.error(err);
    results.push(false);
  } finally {
    try { cdp?.close(); } catch {}
    for (const p of running) kill(p);
    try { srv?.close(); } catch {}
    await wait(500);
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${results.filter(Boolean).length} de ${results.length} passaram`);
  app.exit(results.every(Boolean) ? 0 : 1);
});
