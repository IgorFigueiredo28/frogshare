// Updates (1.8.7): like Discord, a splash looks for a new version, downloads it and installs it before the app
// opens; with the app open nothing restarts by itself. The dev app (hidden, a profile made for each case)
// talks to a stand-in update server here, which offers version 9.9.9 with a stand-in installer: a tiny
// program that only writes down how it was started, next to itself. FS_UPDATE_TEST=1 lets the dev app install
// it; FS_UPDATE_DIR keeps it out of the real temp folder, so neither the installed FrogShare nor its
// downloads are touched.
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
// holdVersion: the answer waits (a server waking up). holdSetup: half the installer, then a wait (a slow download).
const server = { offer: '9.9.9', holdVersion: null, holdSetup: null, asked: 0 };
let stub;
function hold(key) {
  let release;
  server[key] = new Promise(r => { release = () => { server[key] = null; r(); }; });
  return release;
}
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.url.startsWith('/api/app-version')) {
        server.asked++;
        if (server.holdVersion) await server.holdVersion;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version: server.offer, minimum: '1.6.6', url: `${server.base}/setup.exe`, size: stub.size, sha512: stub.sha512 }));
      } else if (req.url === '/setup.exe') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', stub.size);
        const held = server.holdSetup;
        if (held) {
          const half = Math.floor(stub.size / 2);
          res.write(stub.bytes.subarray(0, half));
          await held;
          res.end(stub.bytes.subarray(half));
        } else {
          res.end(stub.bytes);
        }
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    srv.listen(0, '127.0.0.1', () => { server.base = `http://127.0.0.1:${srv.address().port}`; resolve(srv); });
  });
}

// ---- The dev app, one case at a time ----
function launch(name, { test = true, args = [] } = {}) {
  const profile = path.join(WORK, name, 'profile');
  const updates = path.join(WORK, name, 'updates');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(updates, { recursive: true });
  const env = { ...process.env, SIGNAL_SERVER: server.base, FS_USERDATA: profile, FS_UPDATE_DIR: updates };
  delete env.FROGSHARE_MULTI;
  if (test) env.FS_UPDATE_TEST = '1';
  else delete env.FS_UPDATE_TEST;
  const proc = spawn(ELECTRON, [REPO, '--hidden', `--remote-debugging-port=${PORT}`, ...args], { env, stdio: 'ignore' });
  proc.exited = new Promise(r => proc.once('exit', r));
  return { proc, profile, updates };
}
async function exitedWithin(proc, ms) {
  return Promise.race([proc.exited.then(() => true), wait(ms).then(() => false)]);
}
function kill(proc) {
  try { execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' }); } catch {}
}
async function pages() {
  try {
    return (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter(t => t.type === 'page');
  } catch {
    return null;
  }
}
// ms 0: just a look, no waiting
async function findPage(match, ms) {
  const end = Date.now() + ms;
  do {
    const t = (await pages())?.find(x => x.url.includes(match));
    if (t) return t;
    if (ms) await wait(100);
  } while (Date.now() < end);
  return null;
}
async function pageGone(match, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const list = await pages();
    if (!list || !list.some(x => x.url.includes(match))) return true;
    await wait(100);
  }
  return false;
}
// A page of the app (splash.html or host.html), read and driven through the DevTools protocol
const open = [];
async function connect(match, ms = 20000) {
  const t = await findPage(match, ms);
  if (!t) return null;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const pending = new Map();
  let id = 0;
  ws.addEventListener('message', e => { const m = JSON.parse(e.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m); } });
  const page = {
    async eval(expression) {
      const myId = ++id;
      // A page that closes (the splash going, the app quitting) never answers
      const reply = await Promise.race([
        new Promise(resolve => { pending.set(myId, resolve); ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }),
        wait(4000).then(() => { throw new Error('a página não respondeu'); })
      ]);
      if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || 'erro na página');
      return reply.result.result.value;
    },
    async until(code, ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { if (await page.eval(code)) return true; } catch {} await wait(100); }
      return false;
    },
    close() { try { ws.close(); } catch {} }
  };
  open.push(page);
  return page;
}
const closeAll = () => { while (open.length) open.pop().close(); };
const ranWith = (dir) => { try { return fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8').trim().split(/\r?\n/); } catch { return []; } };
// The installer is started just before the app quits: give it a moment to write down how it ran
async function ranWithin(dir, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !ranWith(dir).length) await wait(100);
  return ranWith(dir);
}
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
const status = `document.getElementById('status').textContent`;
const bannerText = `document.getElementById('update-text').textContent`;

app.whenReady().then(async () => {
  let srv = null;
  const running = [];
  try {
    stub = buildStub();
    srv = await startServer();

    // ===== A: a new version, downloaded and installed on the splash before the app opens =====
    const releaseVersionA = hold('holdVersion');
    const releaseSetupA = hold('holdSetup');
    server.asked = 0;
    const a = launch('a');
    running.push(a.proc);
    const sa = await connect('splash.html');
    check('abre a tela de carregamento procurando atualização', !!sa && await sa.until(`${status} === 'Procurando atualizações'`, 8000));
    releaseVersionA();
    check('baixa a versão nova mostrando o progresso', !!sa && await sa.until(`${status} === 'Baixando a versão 9.9.9' && !document.getElementById('bar').hidden && document.getElementById('bar').value >= 40`, 8000),
      await sa?.eval(`${status} + ' ' + document.getElementById('bar').value + '% ' + document.getElementById('detail').textContent`).catch(() => ''));
    check('a janela do app não abre antes', !(await findPage('host.html', 0)));
    releaseSetupA();
    check('mostra "Instalando" antes de fechar', !!sa && await sa.until(`${status} === 'Instalando a versão 9.9.9'`, 5000));
    check('instala e fecha para a versão nova abrir', await exitedWithin(a.proc, 15000));
    check('o instalador abriu como atualização, em silêncio, e reabre o app', (await ranWithin(a.updates, 3000)).join('|') === '--updated /S --force-run', JSON.stringify(ranWith(a.updates)));
    check('conta uma tentativa automática', readJson(path.join(a.profile, 'update-tries.json'))?.count === 1);
    check('o app nem chegou a abrir', server.asked === 1, `${server.asked} pedidos ao servidor`);
    closeAll();

    // ===== B: a slow download: the app can open meanwhile, and never restarts by itself =====
    const releaseSetupB = hold('holdSetup');
    const b = launch('b');
    running.push(b.proc);
    const sb = await connect('splash.html');
    check('download demorado: aparece "Abrir e atualizar depois"', !!sb && await sb.until(`!document.getElementById('skip').hidden`, 16000));
    await sb?.eval(`document.getElementById('skip').click(); true`).catch(() => {});
    const hb = await connect('host.html', 10000);
    check('o app abre na hora', !!hb && await hb.until(`typeof readyVersion !== 'undefined'`, 10000));
    check('e a tela de carregamento fecha', await pageGone('splash.html', 5000));
    check('o aviso mostra o download que continua', !!hb && await hb.until(`/Baixando a versão 9.9.9/.test(${bannerText}) && document.getElementById('update-banner').style.display !== 'none'`, 10000),
      await hb?.eval(bannerText).catch(() => ''));
    releaseSetupB();
    check('terminou: entra ao fechar ou abrir de novo', !!hb && await hb.until(`readyVersion === '9.9.9' && /fechar ou abrir o FrogShare de novo/.test(${bannerText})`, 10000),
      await hb?.eval(bannerText).catch(() => ''));
    await wait(3000);
    check('e o app não reinicia sozinho', !(await exitedWithin(b.proc, 100)) && !ranWith(b.updates).length);
    await hb?.eval(`window.close(); true`).catch(() => {});
    check('fechar o app instala sem abrir de novo', await exitedWithin(b.proc, 10000) && (await ranWithin(b.updates, 3000)).join('|') === '--updated /S', JSON.stringify(ranWith(b.updates)));
    closeAll();

    // ===== C: the server takes long to answer (waking up): the app opens without waiting =====
    const releaseVersionC = hold('holdVersion');
    const c = launch('c');
    running.push(c.proc);
    const splashC = await findPage('splash.html', 20000);
    const startedC = Date.now();
    const hc = await connect('host.html', 20000);
    const tookC = (Date.now() - startedC) / 1000;
    check('servidor demorando: o app abre sem esperar a resposta', !!splashC && !!hc && tookC < 9, `${tookC.toFixed(1)} s na tela de carregamento`);
    releaseVersionC();
    check('a resposta chega: baixa em segundo plano', !!hc && await hc.until(`readyVersion === '9.9.9'`, 15000), await hc?.eval(bannerText).catch(() => ''));
    await wait(3000);
    check('e também não reinicia sozinho', !(await exitedWithin(c.proc, 100)) && !ranWith(c.updates).length);
    closeAll();
    kill(c.proc);

    // ===== D: already downloaded: installs at launch, without asking the server =====
    prepared('d', (p) => seedReady(p));
    server.asked = 0;
    let d = launch('d');
    running.push(d.proc);
    check('já baixada: instala ao abrir e fecha', await exitedWithin(d.proc, 15000));
    check('o instalador abriu como atualização e reabre o app', (await ranWithin(d.updates, 3000)).join('|') === '--updated /S --force-run', JSON.stringify(ranWith(d.updates)));
    check('sem perguntar ao servidor nem abrir o app', server.asked === 0, `${server.asked} pedidos`);
    // As if the install hadn't taken: a second try, then it stops trying on its own
    d = launch('d');
    running.push(d.proc);
    check('se voltou na versão antiga, tenta mais uma vez', await exitedWithin(d.proc, 15000) && (await ranWithin(d.updates, 3000)).length === 2);
    d = launch('d');
    running.push(d.proc);
    const hd = await connect('host.html');
    check('depois de duas tentativas, abre normalmente', !!hd && !(await exitedWithin(d.proc, 1500)) && ranWith(d.updates).length === 2);
    check('e o aviso fica com o botão "Reiniciar agora"', !!hd && await hd.until(`readyVersion === '9.9.9' && document.getElementById('btn-update').textContent === 'Reiniciar agora'`, 15000),
      await hd?.eval(bannerText).catch(() => ''));
    closeAll();
    kill(d.proc);

    // ===== E: the saved installer changed =====
    server.offer = '0.0.1';
    prepared('e', (p) => seedReady(p, { sha512: crypto.createHash('sha512').update('outro').digest('base64') }));
    const e = launch('e');
    running.push(e.proc);
    check('instalador que não confere: não instala e abre normalmente', !!(await connect('host.html')) && !ranWith(e.updates).length);
    check('e apaga o arquivo e o aviso', !fs.existsSync(path.join(e.profile, 'update-ready.json')) && !fs.existsSync(path.join(e.updates, 'FrogShare-Setup-9.9.9.exe')));
    closeAll();
    kill(e.proc);

    // ===== F: already on that version (an older one, here) =====
    prepared('f', (p) => { seedReady(p, { version: '0.0.1' }); fs.writeFileSync(path.join(p.updates, 'FrogShare-Setup-9.9.9.exe'), stub.bytes); });
    const f = launch('f');
    running.push(f.proc);
    check('versão já instalada: abre normalmente', !!(await connect('host.html')) && !ranWith(f.updates).length);
    check('e apaga o instalador velho, deixando o mais novo', !fs.existsSync(path.join(f.profile, 'update-ready.json'))
      && !fs.existsSync(path.join(f.updates, 'FrogShare-Setup-0.0.1.exe')) && fs.existsSync(path.join(f.updates, 'FrogShare-Setup-9.9.9.exe')));
    closeAll();
    kill(f.proc);

    // ===== G: a dev run without FS_UPDATE_TEST: no splash, never installs =====
    server.offer = '9.9.9';
    prepared('g', (p) => seedReady(p));
    const g = launch('g', { test: false });
    running.push(g.proc);
    check('rodando do código, sem o modo de teste, abre direto e nunca instala', !!(await connect('host.html')) && !(await findPage('splash.html', 0))
      && !(await exitedWithin(g.proc, 1500)) && !ranWith(g.updates).length);
    closeAll();
    kill(g.proc);

    // ===== H: opened from a group invite: the app opens at once; the update waits =====
    prepared('h', (p) => seedReady(p));
    const h = launch('h', { args: ['frogshare://share?room=teste123'] });
    running.push(h.proc);
    check('aberto por convite: abre direto, sem instalar', !!(await connect('host.html')) && !(await findPage('splash.html', 0))
      && !(await exitedWithin(h.proc, 1500)) && !ranWith(h.updates).length);
    closeAll();
    kill(h.proc);
  } catch (err) {
    console.error(err);
    results.push(false);
  } finally {
    closeAll();
    for (const p of running) kill(p);
    try { srv?.close(); } catch {}
    await wait(500);
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${results.filter(Boolean).length} de ${results.length} passaram`);
  app.exit(results.every(Boolean) ? 0 : 1);
});
