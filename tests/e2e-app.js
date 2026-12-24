// 1.7 app checks: the dev app (hidden, its own profile, pointed at the local server) streams a test
// window placed outside every monitor (nothing of the real screen is captured), with Chromium's fake
// camera. Viewers are hidden, muted windows. Usage: npx electron tests/e2e-app.js [base url]
const { app, BrowserWindow, screen } = require('electron');
const { spawn, execSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const BASE = process.argv.find(a => /^https?:\/\//.test(a)) || 'http://127.0.0.1:3041';
const REPO = path.resolve(__dirname, '..');
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9334;
const wait = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
app.on('window-all-closed', () => {});

let cdp = null, cdpId = 0;
const pendingCalls = new Map();
async function connectApp() {
  for (let i = 0; i < 80; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const t = targets.find(x => x.type === 'page' && x.url.includes('host.html'));
      if (t) {
        cdp = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((res, rej) => { cdp.addEventListener('open', res); cdp.addEventListener('error', rej); });
        cdp.addEventListener('message', e => { const m = JSON.parse(e.data); const p = pendingCalls.get(m.id); if (p) { pendingCalls.delete(m.id); p(m); } });
        return;
      }
    } catch {}
    await wait(250);
  }
  throw new Error('app did not open');
}
async function evalApp(expression) {
  const id = ++cdpId;
  const reply = await new Promise(resolve => { pendingCalls.set(id, resolve); cdp.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
  if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || 'app error');
  return reply.result.result.value;
}
async function untilApp(code, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evalApp(code)) return true; } catch {} await wait(250); }
  return false;
}
const js = (w, code) => w.webContents.executeJavaScript(code);
async function until(w, code, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await js(w, code)) return true; } catch {} await wait(250); }
  return false;
}
// The dev app, hidden, with its own profile (FROGSHARE_MULTI: instance-<pid>, deleted again by closeApp)
function launchApp(extra = []) {
  return spawn(ELECTRON, [REPO, '--hidden', `--remote-debugging-port=${PORT}`, '--use-fake-device-for-media-stream', ...extra], {
    env: { ...process.env, SIGNAL_SERVER: BASE, FROGSHARE_MULTI: '1' }, stdio: 'ignore'
  });
}
async function closeApp(child) {
  if (!child) return;
  try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  const profile = path.join(process.env.APPDATA, 'screen-share-app', `instance-${child.pid}`);
  for (let i = 0; i < 10 && fs.existsSync(profile); i++) {
    await wait(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
function viewer(partition) {
  const w = new BrowserWindow({ show: false, width: 1280, height: 760, webPreferences: { offscreen: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', partition } });
  w.webContents.setAudioMuted(true);
  return w;
}
// Average colour of a small area of what the viewer receives, from its video element
const SAMPLE = (fx, fy) => `(() => { const v = remoteVideo; if (!v.videoWidth) return null; const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; const g = c.getContext('2d'); g.drawImage(v, 0, 0); const d = g.getImageData(Math.floor(c.width * ${fx}), Math.floor(c.height * ${fy}), 8, 8).data; let r = 0, gg = 0, b = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; } const n = d.length / 4; return [Math.round(r / n), Math.round(gg / n), Math.round(b / n)]; })()`;
const near = (c, ref, tol = 40) => c && Math.abs(c[0] - ref[0]) <= tol && Math.abs(c[1] - ref[1]) <= tol && Math.abs(c[2] - ref[2]) <= tol;
// Minimizes (7, SW_SHOWMINNOACTIVE) or restores (4, SW_SHOWNOACTIVATE) a window without activating
// anything, so whatever is in front on the PC stays there. The window belongs to this process: a plain
// ShowWindow waits for this thread to answer, so it's the async one, and this side doesn't block either.
function showWindowQuietly(sourceId, cmd) {
  const hwnd = /^window:(\d+):/.exec(sourceId)[1];
  return new Promise(resolve => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);'; [void][W.U]::ShowWindowAsync([IntPtr]${hwnd}, ${cmd})`],
    // windowsHide: this process has no console, so without it each call flashes a terminal window
    { timeout: 60000, windowsHide: true }, () => resolve()));
}

app.whenReady().then(async () => {
  let devApp = null, source = null;
  try {
    // The window the app streams: solid orange, outside every monitor
    const all = screen.getAllDisplays().map(d => d.bounds);
    const minX = Math.min(...all.map(b => b.x)), minY = Math.min(...all.map(b => b.y));
    // Not a tool window (skipTaskbar): Chromium leaves those out of the list of windows to share
    source = new BrowserWindow({ x: minX - 2600, y: minY - 2000, width: 960, height: 540, show: false, frame: false, focusable: false, title: 'FS-TEST-SOURCE', backgroundColor: '#FF8800' });
    await source.loadURL('data:text/html,<title>FS-TEST-SOURCE</title><body style="margin:0;background:%23FF8800"></body>');
    source.showInactive();
    source.setPosition(minX - 2600, minY - 2000);

    devApp = launchApp();
    await connectApp();
    await wait(2000);

    // Fixed link, prepared on launch
    check('o app prepara o link fixo ao abrir', await untilApp(`document.getElementById('room-link-text').textContent.includes('/s/') && !document.getElementById('btn-copy-fixed-link').disabled`, 10000),
      await evalApp(`document.getElementById('room-link-text').textContent`));
    const name = 'teste-' + Math.floor(Math.random() * 1e6);
    await evalApp(`document.getElementById('btn-edit-link').click(); document.getElementById('link-name').value = '${name}'; document.getElementById('link-form').requestSubmit(); true`);
    check('mudar o link para um nome próprio', await untilApp(`savedRoom()?.roomId === '${name}' && document.getElementById('room-link-text').textContent.endsWith('/s/${name}')`, 6000));

    // Pick the test window, no sound, 720p30 (light)
    check('a janela de teste aparece na lista', await untilApp(`(async () => { await loadSources({ silent: true }); return [...document.querySelectorAll('#source-grid .source-item')].some(el => el.textContent.includes('FS-TEST-SOURCE')); })()`, 15000));

    // A known game's window comes picked by itself, with one notice. Only the test window counts as a game here
    // (its program is this test's electron.exe), so a real game open on this PC is never what the test picks
    const autoPick = await evalApp(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      for (let i = 0; i < 150 && gamePick.running; i++) await sleep(100);
      const saved = { ...GAME_NAMES }, show = showToast, toasts = [];
      Object.keys(GAME_NAMES).forEach(k => delete GAME_NAMES[k]);
      GAME_NAMES.electron = 'Jogo de Teste';
      showToast = (m) => toasts.push(m);
      try {
        selectedSourceId = null;
        gamePick.owners.clear();
        await loadSources({ silent: true });
        for (let i = 0; i < 150 && (gamePick.running || !selectedSourceId); i++) await sleep(100);
        await sleep(300);
        return { picked: knownSources.get(selectedSourceId)?.name || null, marked: document.querySelector('#source-grid .source-item.selected')?.textContent || null, toasts };
      } finally {
        Object.keys(GAME_NAMES).forEach(k => delete GAME_NAMES[k]);
        Object.assign(GAME_NAMES, saved);
        showToast = show;
      }
    })()`);
    check('com um jogo aberto, a janela dele já vem escolhida, com um aviso só', autoPick.picked === 'FS-TEST-SOURCE' && !!autoPick.marked?.includes('FS-TEST-SOURCE')
      && autoPick.toasts.length === 1 && autoPick.toasts[0].startsWith('Jogo de Teste está aberto'), JSON.stringify(autoPick));
    await evalApp(`(() => {
      [...document.querySelectorAll('#source-grid .source-item')].find(el => el.textContent.includes('FS-TEST-SOURCE')).click();
      const pick = (sel) => { const el = document.querySelector(sel); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); };
      pick('input[name="audio-mode"][value="none"]'); pick('input[name="q-res"][value="720"]'); pick('input[name="q-fps"][value="30"]');
      document.getElementById('cam-toggle').checked = true; document.getElementById('cam-toggle').dispatchEvent(new Event('change'));
      return true;
    })()`);
    await wait(800);
    const testId = await evalApp(`selectedSourceId`);

    // The real capture path, before any stand-in: a window that can't be captured is never swapped for
    // the whole screen (1.7.0 streamed someone's desktop that way), and nothing picked gives nothing
    const refused = await evalApp(`(async () => {
      const out = {};
      for (const [k, id] of [['gone', 'window:1:0'], ['none', null]]) {
        try {
          await window.electronAPI.setCaptureSource(id);
          const s = await MediaDevices.prototype.getDisplayMedia.call(navigator.mediaDevices, { video: true });
          out[k] = s.getVideoTracks()[0].getSettings().displaySurface || 'track';
          s.getTracks().forEach(t => t.stop());
        } catch (e) { out[k] = 'recusou: ' + e.name; }
      }
      return out;
    })()`);
    check('janela que não dá para capturar nunca vira a tela inteira', /^recusou/.test(refused.gone) && /^recusou/.test(refused.none), JSON.stringify(refused));

    // Windows Graphics Capture refuses a window outside the monitors, so the capture itself is a solid
    // orange canvas here; everything after it (the pipeline, camera, card, connections) is the real code.
    // Like Windows Graphics Capture, it refuses a minimized window.
    await evalApp(`window.fsTestSource = ${JSON.stringify(testId)}; navigator.mediaDevices.getDisplayMedia = async () => {
      if ((await window.electronAPI.getWindowState(window.fsTestSource))?.minimized) throw new DOMException('Could not start video source', 'NotReadableError');
      const c = document.createElement('canvas'); c.width = 960; c.height = 540; const g = c.getContext('2d');
      // fsTestStill: a still screen, which sends no frames at all (like Windows Graphics Capture).
      // fsTestSlow: one small change every 700 ms, like a clock or a caret on a still screen
      let lastSlow = 0;
      setInterval(() => {
        if (window.fsTestStill || (window.fsTestSlow && Date.now() - lastSlow < 700)) return;
        lastSlow = Date.now();
        g.fillStyle = '#FF8800'; g.fillRect(0, 0, 960, 540); g.fillStyle = '#FF8801'; g.fillRect((Date.now() / 10) % 900, 10, 4, 4);
      }, 33);
      return c.captureStream(30);
    }; true`);

    // Minimized, like a game in exclusive fullscreen behind FrogShare: still on the list and still picked,
    // and going live shows the "já volta" card until the window is back on screen
    await showWindowQuietly(testId, 7);
    check('minimizada, a janela continua na lista e escolhida', await untilApp(`(async () => {
      await loadSources({ silent: true });
      const el = [...document.querySelectorAll('#source-grid .source-item')].find(e => e.textContent.includes('FS-TEST-SOURCE'));
      return !!el?.querySelector('.is-minimized') && selectedSourceId === window.fsTestSource;
    })()`, 8000));
    // A frogshare:// invite that arrives while the start is under way can't send the stream elsewhere
    await evalApp(`updateStartButton(); btnStart.click(); handleGroupInvite({ room: 'convite-no-meio' }); true`);
    check('começa a transmitir no próprio link', await untilApp(`isStreaming && roomId === '${name}'`, 15000));
    check('um convite que chega durante o início não muda a sala', await evalApp(`group.guestRoom === null && roomId === '${name}'`));
    check('com a janela minimizada, vai ao ar com o "já volta"', await untilApp(`standby.active && standby.id === window.fsTestSource`, 5000));

    const v1 = viewer('a1-' + Date.now());
    await v1.loadURL(`${BASE}/s/${name}`);
    check('quem assiste vê a transmissão do app', await until(v1, `document.body.dataset.state === 'live' && remoteVideo.videoWidth > 0`, 20000));
    await wait(1500);
    const waitingCard = await js(v1, SAMPLE(0.1, 0.1));
    check('quem assiste vê o "já volta" enquanto a janela está minimizada', near(waitingCard, [11, 26, 16], 25), JSON.stringify(waitingCard));
    await showWindowQuietly(testId, 4);
    check('a janela volta para a transmissão sozinha', await untilApp(`!standby.active && selectedSourceId === window.fsTestSource`, 12000));
    await wait(2500);
    const centre = await js(v1, SAMPLE(0.45, 0.45));
    const corner = await js(v1, SAMPLE(0.85, 0.8));
    check('a imagem é a janela de teste (laranja)', near(centre, [255, 136, 0], 60), JSON.stringify(centre));
    check('a câmera aparece no canto de baixo à direita', corner && !near(corner, [255, 136, 0], 60), JSON.stringify(corner));

    // The camera anywhere (here: top left), and still moving while the screen sends nothing
    await evalApp(`setCamLayout({ x: 0, y: 0, w: 0.28 }); true`);
    await wait(1500);
    const topLeft = await js(v1, SAMPLE(0.12, 0.15));
    const oldCorner = await js(v1, SAMPLE(0.85, 0.8));
    check('a câmera vai para qualquer lugar (em cima à esquerda)', topLeft && !near(topLeft, [255, 136, 0], 60) && near(oldCorner, [255, 136, 0], 60), JSON.stringify({ topLeft, oldCorner }));
    check('o app sabe onde a câmera foi desenhada (para a moldura de arrastar)', await evalApp(`!!camDrag.rect && camDrag.rect[0] < 0.05 && camDrag.rect[1] < 0.05 && Math.abs(camDrag.rect[2] - 0.28) < 0.01`), JSON.stringify(await evalApp(`camDrag.rect`)));
    await evalApp(`window.fsTestStill = true; true`);
    await wait(800);
    const shown = () => js(v1, `remoteVideo.getVideoPlaybackQuality().totalVideoFrames`);
    const before = await shown();
    await wait(1500);
    const still = (await shown()) - before;
    check('tela parada: a câmera continua mexendo para quem assiste', still >= 20, `${still} quadros em 1,5 s`);
    await evalApp(`window.fsTestStill = false; setCamLayout({ x: 1, y: 1, w: 0.28 }); true`);
    await wait(800);

    // A still screen sends no frames. Up to 1.8.5 a viewer who arrived then stayed on a black picture, and a
    // screen that barely moved (a clock, a caret) counted as freezes: "Travando no PC de quem transmite".
    // Without the camera, which redraws the picture by itself
    await evalApp(`camToggle.checked = false; camToggle.dispatchEvent(new Event('change')); true`);
    await untilApp(`!cam.track`, 5000);
    const freezesNow = () => js(v1, `(async () => { let f = null; (await channels.get(selectedId).pc.getStats()).forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'video') f = r.freezeCount || 0; }); return f; })()`);
    await evalApp(`window.fsTestSlow = true; true`);
    await wait(3000);
    const slowBefore = await freezesNow();
    await wait(8000);
    const slowFreezes = (await freezesNow()) - slowBefore;
    const slowDiag = await js(v1, `diag.reason`);
    check('tela que quase não mexe não conta travada para quem assiste', slowFreezes === 0 && slowDiag !== 'host-capture', `${slowFreezes} travadas em 8 s, aviso: ${slowDiag || 'nenhum'}`);
    await evalApp(`window.fsTestSlow = false; window.fsTestStill = true; true`);
    await wait(1500);
    const late = viewer('late-' + Date.now());
    late.loadURL(`${BASE}/s/${name}`).catch(() => {});
    // The page counts as loading until its video has a frame, and until then only the debugger can read it
    late.webContents.debugger.attach('1.3');
    const lateLive = async () => (await late.webContents.debugger.sendCommand('Runtime.evaluate', { expression: `document.body?.dataset.state === 'live' && remoteVideo.videoWidth > 0`, returnByValue: true })).result?.value;
    let lateOk = false;
    for (let i = 0; i < 40 && !lateOk; i++) { await wait(250); lateOk = await lateLive().catch(() => false); }
    check('tela parada: quem chega depois vê a imagem', lateOk);
    late.destroy();
    const repeatsBefore = await evalApp(`pipe.repeats`);
    await wait(1000);
    const repeated = (await evalApp(`pipe.repeats`)) - repeatsBefore;
    await evalApp(`setGameOnCapture(true); true`);
    await wait(600);
    const gameBefore = await evalApp(`pipe.repeats`);
    await wait(1500);
    const gameRepeats = (await evalApp(`pipe.repeats`)) - gameBefore;
    await evalApp(`setGameOnCapture(false); true`);
    check('tela parada repete a imagem, menos com um jogo na captura', repeated >= 1 && gameRepeats === 0, `${repeated} em 1 s; com jogo, ${gameRepeats} em 1,5 s`);
    // The quick pause shows at once on a still screen too, with no new frame to draw it on
    await evalApp(`document.getElementById('btn-quick-pause').click(); true`);
    await wait(1200);
    const stillAway = await js(v1, SAMPLE(0.1, 0.1));
    check('pausa rápida com a tela parada: o "já volto" aparece na hora', near(stillAway, [11, 26, 16], 25), JSON.stringify(stillAway));
    await evalApp(`document.getElementById('btn-quick-pause').click(); true`);
    await wait(1200);
    check('pausa rápida com a tela parada: a imagem volta na hora', near(await js(v1, SAMPLE(0.45, 0.45)), [255, 136, 0], 60));
    await evalApp(`window.fsTestStill = false; true`);
    await wait(1500);

    // With a game holding the GPU, Chromium takes each frame into the encoder's track only after converting
    // it on the GPU (tens of ms). Up to 1.8.7 the frames drawn meanwhile piled up and were thrown away (30-40%
    // live, seen as stutter). Now the worker doesn't draw them, and the picture keeps going at the pace the
    // encoder's side allows. A 70 ms write stands in for the busy GPU.
    const slowEnc = await evalApp(`(async () => {
      const W = WritableStreamDefaultWriter.prototype, real = W.write;
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      W.write = function (chunk) {
        if (!(chunk instanceof VideoFrame)) return real.call(this, chunk);
        return sleep(70).then(() => real.call(this, chunk));
      };
      try {
        await sleep(800);
        const a = { drop: pipe.pacerDropped, skip: pipe.skipped || 0, out: pipe.outFrames };
        pipe.maxQueue = 0;
        await sleep(2500);
        const b = { drop: pipe.pacerDropped, skip: pipe.skipped || 0, out: pipe.outFrames, maxQ: pipe.maxQueue };
        W.write = real;
        await sleep(1500);
        const c = pipe.skipped || 0;
        await sleep(1500);
        return { dropped: b.drop - a.drop, skipped: b.skip - a.skip, out: b.out - a.out, maxQ: b.maxQ, after: (pipe.skipped || 0) - c };
      } finally {
        W.write = real;
      }
    })()`);
    check('encoder lento (GPU ocupada): o app não desenha frames para jogar fora e a imagem segue', slowEnc.dropped === 0 && slowEnc.skipped >= 10 && slowEnc.out >= 20 && slowEnc.maxQ <= 2 && slowEnc.after <= 2, JSON.stringify(slowEnc));

    // A capture faster than the stream (a game at 100 fps, a 60 fps stream): one frame kept per frame time,
    // 60 of every 100. Up to 1.8.7 the worker kept whatever came 85% of a frame time after the last one,
    // every other frame here (50 fps), and Chromium did the same to a game at 64 fps (32 fps live). The frames
    // carry made-up timestamps, so this PC's timers don't matter. A source at 60 fps with jitter keeps them all.
    const grid = await evalApp(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const run = async (stepMs, jitterMs) => {
        const gen = new MediaStreamTrackGenerator({ kind: 'video' });
        const w = gen.writable.getWriter();
        const track = gpuBackedTrack(gen);
        let read = 0, kept = 0;
        track.pipelineWorker.addEventListener('message', e => { if (e.data.frame && !e.data.repeat) { kept++; read += e.data.read || 0; } });
        track.pipelineWorker.postMessage({ quality: { ...quality, fps: 60 } });
        const c = new OffscreenCanvas(320, 180), g = c.getContext('2d');
        for (let i = 0; i < 150; i++) {
          g.fillStyle = i % 2 ? '#203040' : '#402030'; g.fillRect(0, 0, 320, 180);
          const f = new VideoFrame(c, { timestamp: Math.round((1000 + i * stepMs + (Math.random() * 2 - 1) * jitterMs) * 1000) });
          await w.write(f);
          f.close();
          await sleep(40);
        }
        await sleep(300);
        gen.stop(); track.stop();
        await sleep(300);
        return { read, kept, ratio: read ? +(kept / read).toFixed(2) : 0 };
      };
      return { fast: await run(10, 0.5), even: await run(1000 / 60, 2) };
    })()`);
    check('captura mais rápida que a transmissão: um quadro por tempo de quadro, sem pular metade (60 de cada 100)', grid.fast.ratio >= 0.57 && grid.fast.ratio <= 0.63 && grid.even.ratio >= 0.95, JSON.stringify(grid));

    // 120 fps: the pacer lets a frame through every 8.3 ms. Up to 1.8.7 it kept frames at least 9 ms apart,
    // so 120 a second piled up in its queue and some were thrown away.
    const pace120 = await evalApp(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const prev = quality.fps;
      quality.fps = 120;
      let written = 0;
      const pacer = createPacer({ write: async () => { written++; } });
      const dropBefore = pipe.pacerDropped;
      const c = new OffscreenCanvas(64, 36);
      c.getContext('2d').fillRect(0, 0, 64, 36);
      const start = performance.now();
      let pushed = 0;
      try {
        while (performance.now() - start < 2000) {
          const wait = start + pushed * 1000 / 120 - performance.now();
          if (wait > 1) await sleep(wait);
          pacer.push(new VideoFrame(c, { timestamp: pushed * 8333 }));
          pushed++;
        }
        await sleep(300);
      } finally {
        pacer.clear();
        quality.fps = prev;
      }
      return { pushed, written, dropped: pipe.pacerDropped - dropBefore };
    })()`);
    check('120 fps: o ritmo de envio deixa passar 120 quadros por segundo', pace120.pushed >= 200 && pace120.dropped === 0 && pace120.written >= pace120.pushed - 2, JSON.stringify(pace120));

    // Names, removing, locking, reactions, data saver, health
    await js(v1, `setViewerName('Ana'); true`);
    check('o app lista quem assiste pelo nome', await untilApp(`[...document.querySelectorAll('#viewer-list .viewer-name')].some(el => el.textContent === 'Ana')`, 5000));
    await js(v1, `document.getElementById('btn-react').click(); document.querySelectorAll('.react-btn')[2].click(); true`);
    check('reações contadas no app', await untilApp(`document.getElementById('reaction-counts').textContent.includes('👏')`, 4000));
    await js(v1, `document.getElementById('btn-more').click(); document.getElementById('opt-data-saver').click(); true`);
    const lowId = await js(v1, `socket.id`);
    check('economizar dados: o app manda a cópia leve para essa pessoa', await untilApp(`(() => { const pc = peerConnections.get('${lowId}'); const e = pc?.getSenders().find(s => s.track?.kind === 'video')?.getParameters().encodings[0]; return !!e && e.maxBitrate === 1200000; })()`, 5000),
      JSON.stringify(await evalApp(`peerConnections.get('${lowId}')?.getSenders().find(s => s.track?.kind === 'video')?.getParameters().encodings[0]`)));
    check('quem assiste recebe a saúde da transmissão', await until(v1, `(() => { const h = hostHealth.get(selectedId); return !!h && h.target === 30 && typeof h.fps === 'number'; })()`, 12000),
      JSON.stringify(await js(v1, `hostHealth.get(selectedId)`)));
    // The minute's report says, per link, the bitrate that really went out and the average QP, plus the frame
    // rate the bitrate is set for and whose encoder it is (an AMD encoder left frames out with nothing to see why)
    const report = await evalApp(`(async () => {
      const sent = [];
      const realFetch = window.fetch;
      window.fetch = (url, opts) => {
        try { const b = JSON.parse(opts?.body || '{}'); if (b.source === 'host-stats') sent.push(b.context); } catch {}
        return Promise.resolve(new Response('{}'));
      };
      try {
        await reportQuality(await collectSenderStats(), pipelineRates());
        await new Promise(r => setTimeout(r, 2500));
        await reportQuality(await collectSenderStats(), pipelineRates());
        await new Promise(r => setTimeout(r, 500));
      } finally {
        window.fetch = realFetch;
      }
      const last = sent[sent.length - 1];
      const link = last?.viewers?.find(v => !v.sfu);
      // The QP needs the encoder to give it (shown here, not required)
      return { reports: sent.length, sentKbps: link?.sentKbps, kbps: link?.kbps, qp: link && 'qp' in link ? link.qp : 'faltou', bitsFps: last?.bitsFps,
        gpuBrand: last && 'gpuBrand' in last ? last.gpuBrand : 'faltou' };
    })()`);
    check('relatório do minuto: bitrate que saiu de verdade e QP de cada link, fps do bitrate e a marca da placa',
      report.reports >= 2 && report.sentKbps > 0 && report.qp !== 'faltou' && report.bitsFps > 0 && [null, 'amd', 'nvidia', 'intel'].includes(report.gpuBrand), JSON.stringify(report));

    // Quick pause: the "já volto" card replaces the picture, and comes off again
    await evalApp(`document.getElementById('btn-quick-pause').click(); true`);
    await wait(1500);
    const away = await js(v1, SAMPLE(0.1, 0.1));
    check('pausa rápida: quem assiste vê o "já volto"', near(away, [11, 26, 16], 25), JSON.stringify(away));
    check('quem assiste fica sabendo que é pausa, não travamento', await until(v1, `hostHealth.get(selectedId)?.away === true`, 4000));
    await evalApp(`document.getElementById('btn-quick-pause').click(); true`);
    await wait(1500);
    check('desligar a pausa volta a imagem', near(await js(v1, SAMPLE(0.45, 0.45)), [255, 136, 0], 60));

    // A whole screen: the game's name comes from the window in front (the helper's events, here by hand)
    const fgName = await evalApp(`(() => {
      const was = fgWatch.source;
      fgWatch.source = 'screen:test';
      onForeground({ exe: 'brave', onCaptured: true });
      const browser = currentGame;
      onForeground({ exe: 'deadlock', onCaptured: true });
      const game = currentGame;
      // Another program in front, or a game on another monitor, doesn't change it
      onForeground({ exe: 'discord', onCaptured: true });
      onForeground({ exe: 'cs2', onCaptured: false });
      const kept = currentGame;
      fgWatch.source = was;
      return { browser, game, kept };
    })()`);
    check('tela inteira: o nome do jogo vem da janela da frente', fgName.browser === null && fgName.game === 'Deadlock' && fgName.kept === 'Deadlock', JSON.stringify(fgName));
    check('o nome do jogo chega a quem assiste', await until(v1, `infoFor(selectedId)?.game === 'Deadlock'`, 4000));

    // The real helper: one event for the window in front right now (its name stays out of the output)
    const fgReal = await evalApp(`new Promise(resolve => {
      const t = setTimeout(() => resolve(null), 4000);
      window.electronAPI.onForeground(fg => { clearTimeout(t); resolve(fg); });
      window.electronAPI.watchForeground('screen:' + 0 + ':0');
    })`);
    check('o vigia da janela da frente responde', !!fgReal && typeof fgReal.exe === 'string' && typeof fgReal.onCaptured === 'boolean', fgReal ? 'respondeu' : 'nada');
    await evalApp(`window.electronAPI.watchForeground(null); true`);
    const hk = await evalApp(`window.electronAPI.setHotkey('CommandOrControl+Shift+F9')`);
    check('o atalho global de pausa registra', hk && hk.ok === true, JSON.stringify(hk));

    // Lock, then remove the viewer from the app's list (two clicks)
    await evalApp(`document.getElementById('lock-toggle').click(); true`);
    const v2 = viewer('a2-' + Date.now());
    await v2.loadURL(`${BASE}/s/${name}`);
    check('trancar no app barra gente nova', await until(v2, `document.body.dataset.state === 'locked'`, 8000));
    await evalApp(`document.getElementById('lock-toggle').click(); true`);
    v2.destroy();
    await evalApp(`(() => { const li = [...document.querySelectorAll('#viewer-list li')].find(l => l.textContent.includes('Ana')); const b = li.querySelector('.viewer-kick'); b.click(); b.click(); return true; })()`);
    check('tirar alguém pela lista do app', await until(v1, `document.body.dataset.state === 'kicked'`, 6000));
    v1.destroy();

    // A restarted server doesn't know the media server session the app announces again and answers
    // 'sfu-refused' (played out here, the media server can't run): the app drops it and gives whoever is
    // watching a direct link at once, instead of leaving them on a session nobody can be pointed at
    const SID = 'abcdef0123456789abcdef0123456789';
    await evalApp(`(() => { const pc = new RTCPeerConnection(); pc.createdAt = performance.now(); pc.addTransceiver(localStream.getVideoTracks()[0], { direction: 'sendonly' });
      Object.assign(sfu, { pc, active: true, sessionId: '${SID}', tracks: ['video', 'audio'], cooldownUntil: 0, enabled: true, checkedAt: Date.now(), lowSince: 0 }); return true; })()`);
    const v3 = viewer('a3-' + Date.now());
    await v3.loadURL(`${BASE}/s/${name}`);
    const listed = await untilApp(`viewerList.length === 1`, 8000);
    await wait(1000);
    const directBefore = await evalApp(`peerConnections.size`);
    await evalApp(`socket.listeners('sfu-refused').forEach(f => f({ sessionId: '${SID}' })); true`);
    const offered = await untilApp(`peerConnections.size === 1`, 2000);
    const backLive = await until(v3, `document.body.dataset.state === 'live' && remoteVideo.videoWidth > 0`, 12000);
    const sfuAfter = await evalApp(`({ active: sfu.active, cooldown: sfu.cooldownUntil > Date.now() })`);
    check('sessão do servidor de mídia recusada: o app volta ao direto na hora', listed && directBefore === 0 && offered && backLive && !sfuAfter.active && sfuAfter.cooldown,
      JSON.stringify({ listed, directBefore, offered, backLive, ...sfuAfter }));
    v3.destroy();
    await evalApp(`sfu.cooldownUntil = 0; true`);

    // The media server can't run here, so its two failure paths are played out on a local connection.
    // 1) A link still connecting when the picture changes gets the new picture too (1.7.1 left it on
    //    the old track, stopped right after, and it sent nothing for six minutes)
    const race = await evalApp(`(async () => {
      const pc = new RTCPeerConnection();
      const tr = pc.addTransceiver(localStream.getVideoTracks()[0], { direction: 'sendonly' });
      sfu.startingPc = pc;
      const c = document.createElement('canvas'); c.width = 64; c.height = 36;
      const g = c.getContext('2d'); setInterval(() => g.fillRect(0, 0, 64, 36), 200);
      const next = c.captureStream(5).getVideoTracks()[0];
      await replaceVideoTrack(next);
      const ok = tr.sender.track === next && next.readyState === 'live';
      sfu.startingPc = null;
      pc.close();
      return ok;
    })()`);
    check('troca de imagem no meio da conexão com o servidor de mídia chega a ela também', race);
    // 2) A link that never sends a frame: the picture goes on it again, then it's dropped and the next
    //    one is published as plain baseline
    const silence = await evalApp(`(async () => {
      const pc = new RTCPeerConnection();
      pc.addTransceiver(localStream.getVideoTracks()[0], { direction: 'sendonly' });
      Object.assign(sfu, { pc, active: true, sessionId: 'teste', plainProfile: false, silentFailures: 0 });
      const fake = [{ sfu: true, framesEncoded: 0, ageMs: 12000 }];
      await watchSfuSilence(fake);
      const healed = !!sfuWatch.healedAt && sfu.active;
      sfuWatch.healedAt = Date.now() - 11000;
      await watchSfuSilence(fake);
      const out = { healed, dropped: !sfu.active && !sfu.pc, plain: sfu.plainProfile, cooldown: sfu.cooldownUntil > Date.now() };
      sfu.cooldownUntil = 0;
      return out;
    })()`);
    check('servidor de mídia mudo: recoloca a imagem, depois larga e tenta de novo no perfil simples', silence.healed && silence.dropped && silence.plain && silence.cooldown, JSON.stringify(silence));
    const quiet = await evalApp(`(async () => {
      const pc = new RTCPeerConnection();
      Object.assign(sfu, { pc, active: true, sessionId: 'teste2' });
      sfuWatch.healedAt = 0;
      // A still screen: frames were sent before, none now. That's not a broken link
      await watchSfuSilence([{ sfu: true, framesEncoded: 240, fps: 0, ageMs: 60000 }]);
      const ok = sfu.active && !sfuWatch.healedAt;
      stopSfu(false);
      pc.close();
      return ok;
    })()`);
    check('tela parada no servidor de mídia não conta como falha', quiet);

    // Two viewers whose decoder can't take the media server's "Main" picture: publish again as baseline
    const decode = await evalApp(`(async () => {
      const pc = new RTCPeerConnection();
      Object.assign(sfu, { pc, active: true, sessionId: 'teste3', plainProfile: false, cooldownUntil: 0 });
      sfu.decodeFails.clear();
      noteSfuDecodeFailure('a', 'decode');
      noteSfuDecodeFailure('a', 'decode');
      const afterOne = sfu.active && !sfu.plainProfile;
      noteSfuDecodeFailure('b', 'decode');
      const out = { afterOne, afterTwo: !sfu.active && sfu.plainProfile && sfu.cooldownUntil > Date.now() };
      // ...and a plain link on the CPU is on purpose, not an encoder to rebuild
      let stopped = 0;
      const realStop = window.stopSfu;
      window.stopSfu = () => { stopped++; };
      Object.assign(sfu, { active: true, pc });
      encoderHeal.gpuSeen = true;
      for (let i = 0; i < 4; i++) healStuckEncoders([{ id: 'sfu', sfu: true, idle: false, gpu: false, ageMs: 60000, limit: 'none', enc: 'OpenH264', targetBitrate: 3e6, res: '1920x1080' }]);
      window.stopSfu = realStop;
      out.plainLeftAlone = stopped === 0;
      Object.assign(sfu, { active: false, pc: null, plainProfile: false, cooldownUntil: 0 });
      pc.close();
      return out;
    })()`);
    check('servidor de mídia: dois que não decodificam trazem o perfil simples (um só vai direto)', decode.afterOne && decode.afterTwo, JSON.stringify(decode));
    check('perfil simples no processador não é tratado como codificador travado', decode.plainLeftAlone, JSON.stringify(decode));

    // A link stuck on the software encoder: rebuilt after a minute, then 2, 4... and never for a network that's the limit
    const heal = await evalApp(`(async () => {
      let calls = 0;
      const realOffer = window.createOfferForViewer;
      window.createOfferForViewer = async () => { calls++; };
      const s = (limit) => [{ id: 'viewer-x', viewer: 'viewer', sfu: false, idle: false, gpu: false, ageMs: 60000, limit, enc: 'OpenH264', targetBitrate: 5e5, res: '640x270' }];
      encoderHeal.gpuSeen = true;
      for (const m of [encoderHeal.softTicks, encoderHeal.lastAt, encoderHeal.count]) m.delete('viewer-x');
      const tick3 = (limit = 'none') => { for (let i = 0; i < 3; i++) healStuckEncoders(s(limit)); };
      tick3();
      const first = calls;
      encoderHeal.lastAt.set('viewer-x', Date.now() - 61000);
      tick3();
      const notAfterOneMinute = calls === first;
      encoderHeal.lastAt.set('viewer-x', Date.now() - 121000);
      tick3();
      const afterTwo = calls === first + 1;
      encoderHeal.lastAt.set('viewer-x', 0);
      encoderHeal.count.delete('viewer-x');
      const before = calls;
      tick3('bandwidth');
      const network = calls === before;
      window.createOfferForViewer = realOffer;
      for (const m of [encoderHeal.softTicks, encoderHeal.lastAt, encoderHeal.count]) m.delete('viewer-x');
      return { first, notAfterOneMinute, afterTwo, network };
    })()`);
    check('codificador travado: refaz o link cada vez mais espaçado, e nunca quando a rede é o limite', heal.first === 1 && heal.notAfterOneMinute && heal.afterTwo && heal.network, JSON.stringify(heal));

    // Presets fit a 16:9 box (an ultrawide no longer goes whole), and 30 fps while the PC can't keep 60
    const perf = await evalApp(`(async () => {
      const prevRes = quality.res, prevFps = quality.fps;
      quality.res = '1080'; quality.fps = 60;
      const box = [targetSize(2560, 1080), targetSize(3840, 2160), targetSize(1920, 1200), targetSize(1280, 720)].map(x => x.w + 'x' + x.h).join(' ');
      // Always even: the GPU encoders refuse odd sizes (a window 1906x1073 went out on OpenH264), and the data
      // saver's copy, ~540 lines, has even sides too (WebRTC rounds each side of the picture / its scale)
      const evenSizes = [targetSize(1906, 1073), targetSize(1867, 1080)].map(x => x.w + 'x' + x.h);
      quality.res = 'native';
      evenSizes.push(...[targetSize(2561, 1441)].map(x => x.w + 'x' + x.h));
      quality.res = '1080';
      const outSize = [pipe.outW, pipe.outH];
      lowViewers.add('e2e-even');
      const lowSizes = [[1920, 1032], [1898, 1014], [1920, 1048], [1920, 1080]].map(([w, h]) => { pipe.outW = w; pipe.outH = h; const s = lowScale('e2e-even'); return Math.round(w / s) + 'x' + Math.round(h / s); });
      lowViewers.delete('e2e-even');
      pipe.outW = outSize[0]; pipe.outH = outSize[1];
      const even = evenSizes.join(' ') + ' | ' + lowSizes.join(' ');
      Object.assign(autoFps, { active: false, overTicks: 0, backoffMs: 3 * 60000, lastOffAt: 0 });
      const busy = [{ id: 'x', sfu: false, idle: false, ageMs: 60000, fps: 30, limit: 'none' }];
      // The pipeline made ~55 frames a second, the encoder sent 30
      const tick = () => { loadPipe = { outFrames: pipe.outFrames - 110, pacerDropped: pipe.pacerDropped, at: performance.now() - 2000 }; updateAutoFps(busy); };
      const before = presetBitrate();
      for (let i = 0; i < 4; i++) tick();
      const notYet = !autoFps.active;
      tick();
      const on = autoFps.active && effFps() === 30 && presetBitrate() <= before && /30 fps/.test(document.getElementById('quality-hint').textContent);
      autoFps.retryAt = Date.now() - 1;
      tick();
      const back = !autoFps.active && effFps() === 60;
      for (let i = 0; i < 5; i++) tick();
      const longer = autoFps.active && autoFps.backoffMs === 6 * 60000;
      // 120 fps: the capture is asked for 240, 1080p goes at ~17.4 Mbps, and a busy PC steps down one step at
      // a time (60, then 30) and back up the same way
      quality.fps = 120;
      Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000, lastOffAt: 0 });
      const ask = [captureFps(), captureFps({ native: true })].join(' ');
      const size = [pipe.srcW, pipe.srcH];
      pipe.srcW = 1920; pipe.srcH = 1080;
      const mbps120 = +(presetBitrate() / 1e6).toFixed(1);
      pipe.srcW = size[0]; pipe.srcH = size[1];
      const hint = () => document.getElementById('quality-hint').textContent;
      for (let i = 0; i < 5; i++) tick();
      const to60 = autoFps.active && effFps() === 60 && /Em 60 fps/.test(hint()) && /Volta a 120/.test(hint());
      for (let i = 0; i < 5; i++) tick();
      const to30 = autoFps.active && effFps() === 30;
      autoFps.retryAt = Date.now() - 1;
      tick();
      const up60 = autoFps.active && effFps() === 60 && autoFps.retryAt > Date.now();
      autoFps.retryAt = Date.now() - 1;
      tick();
      const up120 = !autoFps.active && effFps() === 120 && /até 120/.test(hint());
      // The links' bitrate follows the frames really sent: a game at 35 on the 60 choice gets about the bits
      // planned per frame (not 60's bitrate in 35 frames), more frames raise it at once, a small dip leaves it.
      // An AMD encoder gets at most 0.075 bits per pixel (it leaves frames out above that).
      quality.fps = 60;
      Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000, lastOffAt: 0 });
      pipe.srcW = 1920; pipe.srcH = 1080;
      const brand = gpuBrand.name;
      gpuBrand.name = 'nvidia';
      const mb = (b) => +(b / 1e6).toFixed(1);
      const sendAt = (fps, steady = true) => { liveFps.outFrames = pipe.outFrames - fps * 2; liveFps.at = performance.now() - 2000; noteLiveFps(steady); return liveBitrate(); };
      liveFps.value = 0;
      const full = presetBitrate();
      const at35 = sendAt(35);
      const perFrame35 = +(at35 / 35 / (1920 * 1080)).toFixed(3);
      const dip = sendAt(33);
      // A still screen (no steady capture) sends a few frames and leaves the cap alone
      const still = sendAt(2, false) === at35;
      const up = sendAt(60);
      gpuBrand.name = 'amd';
      const amd = [presetBitrate(60), presetBitrate(30)].map(mb).join(' ');
      quality.fps = 120;
      const amd120 = mb(presetBitrate());
      const bits = { full: mb(full), at35: mb(at35), perFrame35, dip: dip === at35, still, up: up === full, amd, amd120 };
      gpuBrand.name = brand;
      liveFps.value = 0;
      pipe.srcW = size[0]; pipe.srcH = size[1];
      Object.assign(autoFps, { active: false, cap: 0, overTicks: 0, backoffMs: 3 * 60000, lastOffAt: 0 });
      quality.res = prevRes; quality.fps = prevFps;
      applySenderLimits();
      renderQualityControls();
      return { box, even, notYet, on, back, longer, ask, mbps120, to60, to30, up60, up120, bits };
    })()`);
    check('qualidade cabe numa caixa 16:9 (ultrawide sai 1920x810)', perf.box === '1920x810 1920x1080 1728x1080 1280x720', perf.box);
    check('tamanhos sempre pares (a GPU recusa ímpar): janela 1906x1073 sai 1906x1072, e a cópia leve de 1920x1032 sai 990x532',
      perf.even === '1906x1072 1866x1080 2560x1440 | 990x532 996x532 986x538 960x540', perf.even);
    check('PC ocupado: cai para 30 fps depois de 10 s, volta a tentar 60 e, se apertar de novo, fica mais tempo em 30', perf.notYet && perf.on && perf.back && perf.longer, JSON.stringify(perf));
    check('120 fps: captura pedida a 240, ~17 Mbps em 1080p, e o PC ocupado desce um degrau por vez (60, 30) e sobe do mesmo jeito', perf.ask === '240 120' && perf.mbps120 === 17.4 && perf.to60 && perf.to30 && perf.up60 && perf.up120, JSON.stringify(perf));
    const b = perf.bits;
    check('bitrate pelos quadros que saem: jogo a 35 no 60 recebe o planejado por quadro, sobe na hora e não mexe por pouco',
      b.full === 12.4 && b.at35 < b.full * 0.85 && b.perFrame35 <= 0.14 && b.dip && b.still && b.up, JSON.stringify(b));
    check('placa AMD: no máximo 0,075 bit por pixel (1080p60 9,3 Mbps, 30 fps 4,7, 120 fps 17,4)', b.amd === '9.3 4.7' && b.amd120 === 17.4, JSON.stringify(b));

    // A PC with no GPU encoder (played out here: Chromium's answer, and no link seen on the GPU) starts at 720p and
    // at most 60 fps, with the hint saying why, and the saved choice stays as it was. A PC with one keeps its
    // choice, a link seen on the GPU after all brings the choice back, and a choice by hand stays.
    const cpuPc = await evalApp(`(async () => {
      const prev = { q: { ...quality }, seen: encoderHeal.gpuSeen, probed: encoderHeal.probed, cpu: { ...cpuEncoder }, saved: localStorage.getItem(QUALITY_KEY), choice: localStorage.getItem(CPU_CHOICE_KEY), brand: gpuBrand.name };
      const hint = () => document.getElementById('quality-hint').textContent;
      const shown = () => ['q-res', 'q-fps'].map(n => document.querySelector('input[name="' + n + '"]:checked')?.value).join('p');
      const size = [pipe.srcW, pipe.srcH];
      try {
        gpuBrand.name = null;
        localStorage.removeItem(CPU_CHOICE_KEY);
        Object.assign(cpuEncoder, { active: false, saved: null, chosen: false });
        Object.assign(quality, { res: '1080', fps: 120 });
        localStorage.setItem(QUALITY_KEY, JSON.stringify(quality));
        pipe.srcW = 2560; pipe.srcH = 1440;
        Object.assign(encoderHeal, { probed: true, gpuSeen: true });
        updateCpuPreset();
        const gpuKeeps = quality.res + 'p' + quality.fps + (cpuEncoder.active ? ' leve' : '');
        encoderHeal.gpuSeen = false;
        updateCpuPreset();
        const light = { preset: quality.res + 'p' + quality.fps, shown: shown(), hint: hint(), saved: localStorage.getItem(QUALITY_KEY), ask: captureFps(), worker: workerQuality().res + 'p' + workerQuality().fps,
          size: (({ w, h }) => w + 'x' + h)(targetSize(2560, 1440)), mbps: +(presetBitrate() / 1e6).toFixed(1) };
        healStuckEncoders([{ id: 'e2e-gpu', gpu: true, idle: false, ageMs: 1000, limit: 'none', enc: 'NVIDIA' }]);
        encoderHeal.softTicks.delete('e2e-gpu');
        const back = quality.res + 'p' + quality.fps + (cpuEncoder.active ? ' leve' : '');
        // Without one again, then 1080p by hand: it goes with the 60 fps shown, stays when Chromium is asked again,
        // and is remembered for the next launches
        encoderHeal.gpuSeen = false;
        updateCpuPreset();
        const r = document.querySelector('input[name="q-res"][value="1080"]');
        r.checked = true;
        r.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(res => setTimeout(res, 100));
        updateCpuPreset();
        const kept = { preset: quality.res + 'p' + quality.fps + (cpuEncoder.active ? ' leve' : ''), remembered: localStorage.getItem(CPU_CHOICE_KEY), saved: localStorage.getItem(QUALITY_KEY), hint: hint() };
        return { gpuKeeps, light, back, kept };
      } finally {
        Object.assign(encoderHeal, { gpuSeen: prev.seen, probed: prev.probed });
        Object.assign(cpuEncoder, prev.cpu);
        Object.assign(quality, prev.q);
        gpuBrand.name = prev.brand;
        pipe.srcW = size[0]; pipe.srcH = size[1];
        if (prev.saved === null) localStorage.removeItem(QUALITY_KEY); else localStorage.setItem(QUALITY_KEY, prev.saved);
        if (prev.choice === null) localStorage.removeItem(CPU_CHOICE_KEY); else localStorage.setItem(CPU_CHOICE_KEY, prev.choice);
        applyFps();
      }
    })()`);
    const L = cpuPc.light, K = cpuPc.kept;
    check('PC sem codificador na placa: começa em 720p 60 fps com o aviso, sem mudar a escolha guardada; com placa, nada muda',
      cpuPc.gpuKeeps === '1080p120' && L.preset === '720p60' && L.shown === '720p60' && /720p e 60 fps/.test(L.hint) && /processador/.test(L.hint)
        && L.saved === '{"res":"1080","fps":120}' && L.ask === 120 && L.worker === '720p60' && L.size === '1280x720' && L.mbps === 5.5, JSON.stringify(cpuPc));
    check('PC sem codificador na placa: link visto na GPU devolve a escolha, e a escolhida à mão fica (e é lembrada)',
      cpuPc.back === '1080p120' && K.preset === '1080p60' && K.remembered === '1' && K.saved === '{"res":"1080","fps":60}' && /processador/.test(K.hint) && /720p/.test(K.hint), JSON.stringify(cpuPc));

    // A stream that ends on the automatic 30 fps leaves the next one at the choice's fps, its worker included.
    // Up to 1.8.8 the worker made for the next stream kept 30 while everything else said 60, for the whole stream.
    await evalApp(`quality.fps = 60; setAutoFps(30); true`);
    await evalApp(`pauseStreaming(); true`);
    check('parar: câmera e atalho desligados, cartões de volta à configuração', await untilApp(`!isStreaming && !cam.track && document.getElementById('cam-section').parentElement === panelSetup && document.getElementById('privacy-section').parentElement === panelSetup`, 5000));
    const afterStop = await evalApp(`({ auto: autoFps.active, eff: effFps() })`);
    const restart = await evalApp(`(async () => {
      // As if the stop had kept it: the start itself must put the worker at the choice's fps
      Object.assign(autoFps, { active: true, cap: 30 });
      const realPost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (m, ...rest) { if (m && m.quality) this.fsLastFps = m.quality.fps; return realPost.call(this, m, ...rest); };
      try {
        updateStartButton();
        btnStart.click();
        const t0 = Date.now();
        while (!isStreaming && Date.now() - t0 < 15000) await new Promise(r => setTimeout(r, 200));
        await new Promise(r => setTimeout(r, 500));
        return { streaming: isStreaming, auto: autoFps.active, eff: effFps(), worker: currentWorker()?.fsLastFps ?? null };
      } finally {
        Worker.prototype.postMessage = realPost;
      }
    })()`);
    check('transmissão que acabou em 30 automático: a próxima começa em 60, com o trabalhador de quadros junto',
      !afterStop.auto && afterStop.eff === 60 && restart.streaming && !restart.auto && restart.eff === 60 && restart.worker === 60, JSON.stringify({ afterStop, restart }));
    await evalApp(`pauseStreaming(); quality.fps = 30; renderQualityControls(); true`);
    check('e para de novo', await untilApp(`!isStreaming`, 5000));

    // A PC with no GPU encoder, for real: the app again, with Chromium's hardware encoding off. The choice saved
    // before (1080p at 120 fps) goes out as 720p at 60 on OpenH264, with the hint saying why, and stays saved;
    // 1080p picked by hand goes out at once and is still the choice at the next launch.
    cdp.close();
    await closeApp(devApp);
    devApp = launchApp(['--disable-accelerated-video-encode']);
    await connectApp();
    await untilApp(`typeof quality !== 'undefined' && document.readyState === 'complete'`, 15000);
    await evalApp(`localStorage.setItem('ss-quality', JSON.stringify({ res: '1080', fps: 120 })); setTimeout(() => location.reload(), 50); true`);
    await wait(1500);
    await untilApp(`typeof encoderHeal !== 'undefined' && encoderHeal.probed`, 15000);
    const cpuStart = await evalApp(`({ preset: quality.res + 'p' + quality.fps, shown: ['q-res', 'q-fps'].map(n => document.querySelector('input[name="' + n + '"]:checked')?.value).join('p'),
      hint: document.getElementById('quality-hint').textContent, saved: localStorage.getItem('ss-quality'), gpu: encoderHeal.gpuSeen })`);
    await untilApp(`(async () => { await loadSources({ silent: true }); return [...document.querySelectorAll('#source-grid .source-item')].some(el => el.textContent.includes('FS-TEST-SOURCE')); })()`, 15000);
    await evalApp(`(() => {
      [...document.querySelectorAll('#source-grid .source-item')].find(el => el.textContent.includes('FS-TEST-SOURCE')).click();
      const none = document.querySelector('input[name="audio-mode"][value="none"]'); none.checked = true; none.dispatchEvent(new Event('change', { bubbles: true }));
      // Chromium names the encoder only while the page captures something (see keepEncoderStatsVisible): the
      // fake camera, never sent
      window.fsKeepCam = navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 180, frameRate: 5 } });
      navigator.mediaDevices.getDisplayMedia = async () => {
        const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; const g = c.getContext('2d');
        setInterval(() => { g.fillStyle = '#FF8800'; g.fillRect(0, 0, 1920, 1080); g.fillStyle = '#204060'; g.fillRect((Date.now() / 5) % 1800, 300, 120, 120); }, 33);
        return c.captureStream(30);
      };
      updateStartButton(); btnStart.click();
      return true;
    })()`);
    const cpuLive = await untilApp(`isStreaming && !!roomId`, 15000);
    const v4 = viewer('a4-' + Date.now());
    await v4.loadURL(`${BASE}/s/${await evalApp(`roomId`)}`);
    // OpenH264 starts small and grows as the picture allows
    const cpuSeen = await until(v4, `document.body.dataset.state === 'live' && remoteVideo.videoWidth === 1280 && remoteVideo.videoHeight === 720`, 25000);
    const cpuSent = await evalApp(`(async () => {
      let enc = null;
      for (const pc of peerConnections.values()) (await pc.getStats()).forEach(r => { if (r.type === 'outbound-rtp' && r.kind === 'video') enc = r.encoderImplementation || enc; });
      return { enc, out: pipe.outW + 'x' + pipe.outH, eff: effFps(), ask: captureFps() };
    })()`);
    cpuSent.viewer = await js(v4, `remoteVideo.videoWidth + 'x' + remoteVideo.videoHeight`);
    check('PC sem codificador na placa, de verdade: o 1080p 120 guardado sai em 720p 60 no OpenH264, com o aviso, e continua guardado',
      cpuStart.preset === '720p60' && cpuStart.shown === '720p60' && /processador/.test(cpuStart.hint) && cpuStart.saved === '{"res":"1080","fps":120}' && cpuStart.gpu === false
        && cpuLive && cpuSeen && /openh264/i.test(cpuSent.enc || '') && cpuSent.out === '1280x720' && cpuSent.eff === 60 && cpuSent.ask === 120, JSON.stringify({ cpuStart, cpuLive, cpuSeen, cpuSent }));
    await evalApp(`(() => { const r = document.querySelector('input[name="q-res"][value="1080"]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const cpuBigger = await untilApp(`pipe.outW === 1920 && pipe.outH === 1080`, 8000);
    const cpuPicked = await evalApp(`({ preset: quality.res + 'p' + quality.fps, remembered: localStorage.getItem('ss-quality-cpu'), saved: localStorage.getItem('ss-quality') })`);
    v4.destroy();
    await evalApp(`pauseStreaming(); true`);
    await untilApp(`!isStreaming`, 5000);
    // The next launch: a fresh page reads what was kept
    await evalApp(`setTimeout(() => location.reload(), 50); true`);
    await wait(1500);
    await untilApp(`typeof encoderHeal !== 'undefined' && encoderHeal.probed`, 15000);
    const cpuNext = await evalApp(`({ preset: quality.res + 'p' + quality.fps, light: cpuEncoder.active, hint: document.getElementById('quality-hint').textContent })`);
    check('PC sem codificador na placa: 1080p escolhido à mão sai na hora e continua na próxima vez que o app abre',
      cpuBigger && cpuPicked.preset === '1080p60' && cpuPicked.remembered === '1' && cpuPicked.saved === '{"res":"1080","fps":60}'
        && cpuNext.preset === '1080p60' && !cpuNext.light && /processador/.test(cpuNext.hint), JSON.stringify({ cpuBigger, cpuPicked, cpuNext }));
  } catch (err) {
    console.error(err);
    results.push(false);
  } finally {
    try { cdp?.close(); } catch {}
    await closeApp(devApp);
    source?.destroy();
  }
  console.log(`\n${results.filter(Boolean).length} de ${results.length} passaram`);
  app.exit(results.every(Boolean) ? 0 : 1);
});
