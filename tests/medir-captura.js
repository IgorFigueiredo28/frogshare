// Part of the measurement you run (tests/medir-captura.ps1): opens the dev app hidden, streams a whole
// screen at 1080p60 with the chosen capture, and watches it with a hidden, muted viewer on this PC. Every
// 2 s it writes what the stream did to a log, until the stop file appears. Nothing leaves this PC: the
// app and the viewer talk to a local server.
// Usage: npx electron tests/medir-captura.js --modo=chromium|antiga|direta --base=URL --log=FILE --parar=FILE [--tela=0] [--ensaio]
// --ensaio: a test run that never captures the screen (test card for the direct capture, a canvas for Chromium's)
const { app, BrowserWindow } = require('electron');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const arg = (name, fallback = '') => {
  const a = process.argv.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : fallback;
};
const MODO = arg('modo');
const BASE = arg('base', 'http://127.0.0.1:3061');
const LOG = arg('log');
const PARAR = arg('parar');
const TELA = Number(arg('tela', '0')) || 0;
const ENSAIO = process.argv.includes('--ensaio');
const REPO = path.resolve(__dirname, '..');
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9336;
const wait = ms => new Promise(r => setTimeout(r, ms));
const write = (obj) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...obj }) + '\n');
app.on('window-all-closed', () => {});

let cdp = null, cdpId = 0;
const pendingCalls = new Map();
async function connectApp() {
  for (let i = 0; i < 120; i++) {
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
  throw new Error('o app de teste não abriu');
}
async function evalApp(expression) {
  const id = ++cdpId;
  const reply = await new Promise(resolve => { pendingCalls.set(id, resolve); cdp.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
  if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || 'erro no app');
  return reply.result.result.value;
}
async function untilApp(code, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evalApp(code)) return true; } catch {} await wait(250); }
  return false;
}

// Cumulative counters; the analysis turns them into rates over the measured minute
const SNAPSHOT = `(async () => {
  const out = { pipeOut: pipe.outFrames, pipeIn: pipe.inFrames, pacerDropped: pipe.pacerDropped, autoFps: autoFps.active, fps: effFps(),
    captura: captureLabel(), srcW: pipe.srcW, srcH: pipe.srcH };
  const pc = [...peerConnections.values()][0];
  if (pc) {
    const stats = await pc.getStats();
    stats.forEach(r => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') Object.assign(out, { framesEncoded: r.framesEncoded, framesSent: r.framesSent,
        enc: r.encoderImplementation, gpu: r.powerEfficientEncoder, limit: r.qualityLimitationReason, w: r.frameWidth, h: r.frameHeight });
    });
  }
  const health = await window.electronAPI.getAppHealth().catch(() => null);
  if (health) out.cpu = health.cpu;
  return out;
})()`;

app.whenReady().then(async () => {
  let devApp = null, view = null, code = 0;
  try {
    if (!['chromium', 'antiga', 'direta'].includes(MODO) || !LOG || !PARAR) throw new Error('uso: --modo=chromium|antiga|direta --log=arquivo --parar=arquivo');
    devApp = spawn(ELECTRON, [REPO, '--hidden', `--remote-debugging-port=${PORT}`], {
      env: {
        ...process.env, SIGNAL_SERVER: BASE, FROGSHARE_MULTI: '1',
        // The direct capture is only offered where Chromium's own is the old one (Windows before 24H2, or
        // fast capture off): measured the same way, so the 1 fps capture next to it is the old one too
        FS_FAST_CAPTURE: MODO === 'chromium' ? '1' : '0',
        FS_NATIVE_CAPTURE: MODO === 'direta' ? '1' : '0',
        FS_NATIVE_PATTERN: ENSAIO && MODO === 'direta' ? '1' : '0'
      },
      stdio: 'ignore'
    });
    await connectApp();
    // The room, and main's answers about the captures
    if (!await untilApp(`!!savedRoom() && captureModeLabel !== null && (${MODO !== 'direta'} || nativeCapture.forced || nativeCapture.recommended)`, 20000)) throw new Error('o app de teste não ficou pronto (o servidor local está no ar?)');
    await wait(1500);
    if (ENSAIO) {
      // Never the real screen in a test run: a moving canvas in place of Chromium's capture, and Chromium's
      // own test screen (id -3, a drawn picture) for the 1 fps capture next to the direct one
      await evalApp(`(() => {
        const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getDisplayMedia = async (constraints) => {
          if (constraints?.video?.frameRate?.max === 1) {
            if (selectedSourceId !== 'screen:-3:0') throw new Error('ensaio: só a tela de teste');
            return real(constraints);
          }
          const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; const g = c.getContext('2d');
          setInterval(() => { g.fillStyle = '#0066FF'; g.fillRect(0, 0, 1920, 1080); g.fillStyle = '#FFFFFF'; g.fillRect((Date.now() / 5) % 1800, 500, 80, 80); }, 16);
          return c.captureStream(60);
        };
        return true;
      })()`);
    }
    // The capture this measurement is about
    await evalApp(`nativeCapture.wanted = ${MODO === 'direta'}; nativeCapture.off = false; true`);
    const screenId = await evalApp(`(async () => {
      let s;
      if (${ENSAIO}) s = { id: 'screen:-3:0', name: 'Tela de teste', isScreen: true, displayId: '0' };
      else {
        const screens = (await window.electronAPI.getSources()).filter(x => x.isScreen);
        s = screens[${TELA}] || screens[0];
      }
      knownSources.set(s.id, s);
      selectedSourceId = s.id;
      const pick = (sel) => { const el = document.querySelector(sel); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); };
      pick('input[name="audio-mode"][value="none"]'); pick('input[name="q-res"][value="1080"]'); pick('input[name="q-fps"][value="60"]');
      updateStartButton();
      return s.id;
    })()`);
    await evalApp(`btnStart.click(); true`);
    if (!await untilApp(`isStreaming`, 20000)) throw new Error('não entrou ao vivo');
    const label = await evalApp(`captureLabel()`);
    const expected = MODO === 'direta' ? 'native' : MODO === 'antiga' ? 'dxgi' : 'wgc';
    if (label !== expected) throw new Error(`a captura em uso é "${label}", não "${expected}"`);
    const room = await evalApp(`roomId`);

    view = new BrowserWindow({ show: false, width: 1280, height: 760, webPreferences: { offscreen: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', partition: 'medir-' + Date.now() } });
    view.webContents.setAudioMuted(true);
    await view.loadURL(`${BASE}/s/${encodeURIComponent(room)}`);
    const end = Date.now() + 30000;
    let seeing = false;
    while (!seeing && Date.now() < end) {
      seeing = await view.webContents.executeJavaScript(`document.body.dataset.state === 'live' && remoteVideo.videoWidth > 0`).catch(() => false);
      if (!seeing) await wait(500);
    }
    if (!seeing) throw new Error('o espectador de teste não recebeu a imagem');
    write({ evento: 'ao-vivo', modo: MODO, captura: label, tela: screenId, ensaio: ENSAIO });

    // Until the script says stop (at most 10 min)
    const stopAt = Date.now() + 10 * 60000;
    while (!fs.existsSync(PARAR) && Date.now() < stopAt) {
      const snap = await evalApp(SNAPSHOT).catch(e => ({ erro: e.message }));
      snap.viewerFrames = await view.webContents.executeJavaScript(`remoteVideo.getVideoPlaybackQuality().totalVideoFrames`).catch(() => null);
      write({ evento: 'amostra', ...snap });
      await wait(2000);
    }
    await evalApp(`pauseStreaming(); true`).catch(() => {});
    await wait(1500);
    write({ evento: 'fim' });
  } catch (err) {
    write({ evento: 'erro', erro: err.message });
    code = 1;
  } finally {
    try { view?.destroy(); } catch {}
    try { cdp?.close(); } catch {}
    if (devApp) { try { execSync(`taskkill /PID ${devApp.pid} /T /F`, { stdio: 'ignore' }); } catch {} }
  }
  app.exit(code);
});
