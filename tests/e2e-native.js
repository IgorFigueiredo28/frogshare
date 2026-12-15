// 1.8.4 direct screen capture: the dev app (hidden, its own profile, pointed at the local server) streams a
// "whole screen" through the helper's screen-capture in its test-card mode (FS_NATIVE_PATTERN=1: an orange
// card drawn on the GPU, never the real screen). Chromium's own capture is replaced by a blue canvas, so
// nothing here can capture the real screen either, and blue on air means the direct capture wasn't used.
// Also: a start that fails after the capture began leaves nothing running. Viewers are hidden, muted windows.
// Usage: npx electron tests/e2e-native.js [base url]
const { app, BrowserWindow } = require('electron');
const { spawn, execSync, execFileSync } = require('child_process');
const path = require('path');
const BASE = process.argv.find(a => /^https?:\/\//.test(a)) || 'http://127.0.0.1:3041';
const REPO = path.resolve(__dirname, '..');
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9335;
// Chromium's own test screen (DesktopMediaID::kFakeId = -3): capturing it draws a picture instead of
// opening a screen capturer, so the real capture path runs without the real screen
const TEST_SCREEN = 'screen:-3:0';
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
function viewer(partition) {
  const w = new BrowserWindow({ show: false, width: 1280, height: 760, webPreferences: { offscreen: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', partition } });
  w.webContents.setAudioMuted(true);
  return w;
}
// Average colour of a small area of what the viewer receives, from its video element
const SAMPLE = (fx, fy) => `(() => { const v = remoteVideo; if (!v.videoWidth) return null; const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; const g = c.getContext('2d'); g.drawImage(v, 0, 0); const d = g.getImageData(Math.floor(c.width * ${fx}), Math.floor(c.height * ${fy}), 8, 8).data; let r = 0, gg = 0, b = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; } const n = d.length / 4; return [Math.round(r / n), Math.round(gg / n), Math.round(b / n)]; })()`;
const near = (c, ref, tol = 40) => c && Math.abs(c[0] - ref[0]) <= tol && Math.abs(c[1] - ref[1]) <= tol && Math.abs(c[2] - ref[2]) <= tol;
// The test card is orange with a green that sways between 115 and 140; the stand-in for Chromium is blue
const ORANGE = [255, 128, 0], BLUE = [0, 102, 255];

// The helper's captures running under the app's main process (its quick one-off runs, like the window
// list, left out): the command each one runs, and its pid
function helpers(appPid) {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='AudioCapture.exe' AND ParentProcessId=${appPid}" | ForEach-Object { ($_.CommandLine -split ' ')[1] + ':' + $_.ProcessId }`],
    { windowsHide: true, encoding: 'utf8' });
  return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => { const [command, pid] = s.split(':'); return { command, pid: Number(pid) }; })
    .filter(h => /^(screen-capture|capture)/.test(h.command));
}
const screenHelpers = (appPid) => helpers(appPid).filter(h => h.command === 'screen-capture');
// Frames the app's pipeline sent to the encoder per second, over 2 s
const pipelineFps = () => evalApp(`(async () => { const a = pipe.outFrames; await new Promise(r => setTimeout(r, 2000)); return (pipe.outFrames - a) / 2; })()`);

app.whenReady().then(async () => {
  let devApp = null;
  try {
    devApp = spawn(ELECTRON, [REPO, '--hidden', `--remote-debugging-port=${PORT}`, '--use-fake-device-for-media-stream'], {
      env: { ...process.env, SIGNAL_SERVER: BASE, FROGSHARE_MULTI: '1', FS_NATIVE_CAPTURE: '1', FS_NATIVE_PATTERN: '1' }, stdio: 'ignore'
    });
    await connectApp();
    await wait(2000);
    check('o app prepara o link fixo ao abrir', await untilApp(`!!savedRoom() && !document.getElementById('btn-copy-fixed-link').disabled`, 10000));
    const name = await evalApp(`savedRoom().roomId`);

    // Chromium's capture of the screen never runs here: a blue canvas in its place, recorded so the test can
    // see it stop. The 1 fps one next to the direct capture really opens, on Chromium's own test source
    // (screen id -3, a drawn picture, never the screen: see TEST_SCREEN), since only a real capture makes
    // Chromium show the encoder.
    await evalApp(`(() => {
      const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async (constraints) => {
        if (constraints?.video?.frameRate?.max === 1) {
          window.fsKeepers = (window.fsKeepers || 0) + 1;
          if (selectedSourceId !== '${TEST_SCREEN}') throw new Error('test: only the test source');
          window.fsKeeper = await real(constraints);
          return window.fsKeeper;
        }
        const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d');
        setInterval(() => { g.fillStyle = '#0066FF'; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#0066FE'; g.fillRect((Date.now() / 10) % 1200, 10, 4, 4); }, 33);
        window.fsStub = c.captureStream(30);
        window.fsStubs = (window.fsStubs || 0) + 1;
        return window.fsStub;
      };
      return true;
    })()`);

    check('a captura direta aparece em Qualidade, ligada', await untilApp(`nativeCapture.supported && nativeCapture.forced && !document.getElementById('native-capture-row').hidden && document.getElementById('native-capture').checked`, 5000),
      JSON.stringify(await evalApp(`({ ...nativeCapture })`)));
    const h264 = await evalApp(`navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', video: { contentType: 'video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f', width: 1920, height: 1080, bitrate: 12e6, framerate: 60 } }).then(i => ({ supported: i.supported, powerEfficient: i.powerEfficient }), e => ({ error: e.message }))`);
    check('o app sabe de antemão que este PC codifica H264 na placa de vídeo', await evalApp(`encoderHeal.gpuSeen === true`), JSON.stringify(h264));

    // A whole screen (the id only: in test-card mode the helper never looks at a screen), no sound, 720p60.
    // Only after the app's first window list: the test screen is never in it, so a list that arrived after
    // the pick dropped it, and the 1 fps capture and the restart then had no screen (1.5-2.3 s with many
    // windows open, against a pick at ~2 s)
    await untilApp(`!!liveLists.sourceSig`, 10000);
    await evalApp(`(() => {
      knownSources.set('${TEST_SCREEN}', { id: '${TEST_SCREEN}', name: 'Tela de teste', isScreen: true, displayId: '0' });
      selectedSourceId = '${TEST_SCREEN}';
      const pick = (sel) => { const el = document.querySelector(sel); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); };
      pick('input[name="audio-mode"][value="none"]'); pick('input[name="q-res"][value="720"]'); pick('input[name="q-fps"][value="60"]');
      updateStartButton();
      return true;
    })()`);
    await evalApp(`btnStart.click(); true`);
    check('vai ao ar com a captura direta', await untilApp(`isStreaming && localStream.getVideoTracks()[0].sourceTrack?.native === true`, 15000),
      JSON.stringify(await evalApp(`({ streaming: isStreaming, native: !!localStream?.getVideoTracks()[0]?.sourceTrack?.native })`)));
    check('um capturador de tela rodando', screenHelpers(devApp.pid).length === 1, JSON.stringify(helpers(devApp.pid)));
    check('os relatórios dizem que a captura é a direta', await evalApp(`captureLabel() === 'native'`));
    check('ao lado dela, a captura de 1 fps que deixa o Chromium mostrar o codificador', await untilApp(`window.fsKeepers === 1 && window.fsKeeper.getVideoTracks()[0].readyState === 'live' && !window.fsStubs`, 5000),
      JSON.stringify(await evalApp(`({ keepers: window.fsKeepers || 0, stubs: window.fsStubs || 0 })`)));

    const v1 = viewer('n1-' + Date.now());
    await v1.loadURL(`${BASE}/s/${name}`);
    check('quem assiste vê a transmissão', await until(v1, `document.body.dataset.state === 'live' && remoteVideo.videoWidth > 0`, 20000));
    // What the stuck-encoder repair and the reports read: hidden by Chromium without a capture of its own
    let senders = [];
    for (let i = 0; i < 20 && !senders.some(s => s.enc); i++) { senders = await evalApp(`collectSenderStats().then(s => s.map(x => ({ enc: x.enc || null, gpu: x.gpu })))`); if (!senders.some(s => s.enc)) await wait(500); }
    check('só com a captura direta, o app enxerga o codificador (na placa de vídeo)', senders.length > 0 && senders.every(s => s.enc && s.gpu), JSON.stringify(senders));
    await wait(2000);
    const centre = await js(v1, SAMPLE(0.5, 0.5));
    check('a imagem é o cartão de teste da captura direta (laranja)', near(centre, ORANGE, 45), JSON.stringify(centre));
    const fps60 = await pipelineFps();
    check('60 fps saindo da captura direta', fps60 >= 50, `${fps60} fps`);
    const shown = () => js(v1, `remoteVideo.getVideoPlaybackQuality().totalVideoFrames`);
    let before = await shown();
    await wait(2000);
    const viewerFps = ((await shown()) - before) / 2;
    check('quem assiste recebe perto de 60 fps', viewerFps >= 45, `${viewerFps} fps`);

    // 30 fps chosen in Qualidade: the helper slows down too
    await evalApp(`(() => { const el = document.querySelector('input[name="q-fps"][value="30"]'); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await wait(1000);
    const fps30 = await pipelineFps();
    check('em 30 fps, a captura direta manda 30', fps30 >= 25 && fps30 <= 35, `${fps30} fps`);

    // The camera over the picture: the frame kept for redrawing under it is a copy, so the helper's six
    // textures keep coming back and the picture keeps moving
    await evalApp(`document.getElementById('cam-toggle').checked = true; document.getElementById('cam-toggle').dispatchEvent(new Event('change')); true`);
    check('a câmera liga', await untilApp(`!!cam.track`, 8000));
    await wait(4000);
    const corner = await js(v1, SAMPLE(0.85, 0.8));
    const centreCam = await js(v1, SAMPLE(0.4, 0.4));
    check('com a câmera: laranja no meio e a câmera no canto', near(centreCam, ORANGE, 45) && corner && !near(corner, ORANGE, 45), JSON.stringify({ centreCam, corner }));
    const fpsCam = await pipelineFps();
    check('com a câmera, a captura direta continua em 30 fps (texturas voltam ao capturador)', fpsCam >= 25, `${fpsCam} fps`);
    await evalApp(`document.getElementById('cam-toggle').checked = false; document.getElementById('cam-toggle').dispatchEvent(new Event('change')); true`);

    // The capturer dies (here: killed): the same screen is captured again by itself
    const firstId = await evalApp(`localStream.getVideoTracks()[0].sourceTrack.id`);
    const victim = screenHelpers(devApp.pid)[0];
    if (victim) execSync(`taskkill /PID ${victim.pid} /F`, { stdio: 'ignore' });
    check('o capturador caiu e a tela volta sozinha pela captura direta', await untilApp(`isStreaming && localStream.getVideoTracks()[0].sourceTrack?.native === true && localStream.getVideoTracks()[0].sourceTrack.id !== ${firstId}`, 10000));
    await wait(2500);
    check('depois de voltar, quem assiste vê o laranja de novo', near(await js(v1, SAMPLE(0.5, 0.5)), ORANGE, 45));
    check('um capturador de tela só', screenHelpers(devApp.pid).length === 1, JSON.stringify(helpers(devApp.pid)));

    // The switch, while live: off goes to Chromium's capture (here the blue canvas), on comes back
    await evalApp(`(() => { const el = document.getElementById('native-capture'); el.checked = false; el.dispatchEvent(new Event('change')); return true; })()`);
    check('desligar a captura direta ao vivo troca para a do Chromium', await untilApp(`isStreaming && !localStream.getVideoTracks()[0].sourceTrack?.native`, 8000));
    // How long the new picture takes to reach the viewer, and what the new pipeline did meanwhile. Usually
    // ~260 ms; one sample 2.5 s later failed now and then on this PC, with 1.8.7 too (one switch took 3.2 s)
    const switchAt = Date.now();
    const pipeAt = await evalApp(`({ ...pipe })`);
    const isBlue = `((c) => !!c && Math.abs(c[0] - ${BLUE[0]}) <= 45 && Math.abs(c[1] - ${BLUE[1]}) <= 45 && Math.abs(c[2] - ${BLUE[2]}) <= 45)(${SAMPLE(0.5, 0.5)})`;
    const blue = await until(v1, isBlue, 8000);
    const switchMs = Date.now() - switchAt;
    const pipeNow = await evalApp(`({ ...pipe })`);
    const moved = ['inFrames', 'outFrames', 'skipped', 'pacerDropped', 'writes'].map(k => `${k} ${(pipeNow[k] || 0) - (pipeAt[k] || 0)}`).join(', ');
    check('quem assiste vê a outra captura (azul)', blue && switchMs <= 5000,
      `${switchMs} ms; ${JSON.stringify(await js(v1, SAMPLE(0.5, 0.5)))} ${await js(v1, `remoteVideo.videoWidth + 'x' + remoteVideo.videoHeight`)}; ${moved}`);
    check('o capturador de tela fecha', await (async () => { for (let i = 0; i < 16; i++) { if (!screenHelpers(devApp.pid).length) return true; await wait(250); } return false; })());
    check('e a captura de 1 fps fecha junto', await untilApp(`window.fsKeeper.getVideoTracks()[0].readyState === 'ended'`, 4000));
    await evalApp(`(() => { const el = document.getElementById('native-capture'); el.checked = true; el.dispatchEvent(new Event('change')); return true; })()`);
    check('religar volta para a captura direta', await untilApp(`isStreaming && localStream.getVideoTracks()[0].sourceTrack?.native === true`, 8000));
    check('a captura do Chromium parou ao trocar de volta', await untilApp(`window.fsStub.getVideoTracks()[0].readyState === 'ended'`, 4000));

    await evalApp(`pauseStreaming(); true`);
    check('pausar fecha o capturador de tela', await (async () => { for (let i = 0; i < 16; i++) { if (!screenHelpers(devApp.pid).length) return true; await wait(250); } return false; })(), JSON.stringify(helpers(devApp.pid)));
    check('pausar fecha a captura de 1 fps', await untilApp(`window.fsKeeper.getVideoTracks()[0].readyState === 'ended'`, 4000));
    v1.destroy();

    // A start that fails after the capture began (here the room never answers): nothing keeps running.
    // "Todo o PC" too, so the sound helper starts (it only listens; nothing is played).
    // Counted, so the test knows the capture and the sound really started before the failure
    await evalApp(`window.fsEnsureRoom = ensureRoom; ensureRoom = async () => { throw new Error('servidor fora do ar (teste)'); };
      const direct = captureScreenDirectly; captureScreenDirectly = async (id) => { const s = await direct(id); if (s) window.fsDirect = (window.fsDirect || 0) + 1; return s; };
      const sound = createAudioTrackFromProcess; createAudioTrackFromProcess = async (...a) => { const t = await sound(...a); window.fsSound = (window.fsSound || 0) + 1; return t; };
      true`);
    await evalApp(`(() => { const el = document.querySelector('input[name="audio-mode"][value="system"]'); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await evalApp(`btnStart.click(); true`);
    check('o início falha (sala não responde)', await untilApp(`!isStreaming && !starting && !btnStart.disabled`, 15000));
    await wait(1500);
    const left = { started: await evalApp(`({ direct: window.fsDirect || 0, sound: window.fsSound || 0 })`), helpers: helpers(devApp.pid), stream: await evalApp(`localStream === null`), sources: await evalApp(`nativeSources.size`), audio: await evalApp(`audioContext === null && audioWorkletNode === null`), keeper: await evalApp(`window.fsKeeper.getVideoTracks()[0].readyState`) };
    check('início que falhou: nada fica rodando (captura, som, imagem)', left.started.direct === 1 && left.started.sound === 1 && !left.helpers.length && left.stream && left.sources === 0 && left.audio && left.keeper === 'ended', JSON.stringify(left));

    // The same with Chromium's capture (the path Windows 10 had in 1.8.3)
    await evalApp(`(() => { const el = document.getElementById('native-capture'); el.checked = false; el.dispatchEvent(new Event('change')); return true; })()`);
    const stubsBefore = await evalApp(`window.fsStubs`);
    await evalApp(`btnStart.click(); true`);
    check('o início falha de novo, com a captura do Chromium', await untilApp(`!isStreaming && !starting && !btnStart.disabled && window.fsStubs === ${stubsBefore + 1}`, 15000));
    await wait(1500);
    const leftChromium = { capture: await evalApp(`window.fsStub.getVideoTracks()[0].readyState`), helpers: helpers(devApp.pid), stream: await evalApp(`localStream === null`) };
    check('início que falhou com a captura do Chromium: ela para também', leftChromium.capture === 'ended' && !leftChromium.helpers.length && leftChromium.stream, JSON.stringify(leftChromium));
    await evalApp(`ensureRoom = window.fsEnsureRoom; true`);
  } catch (err) {
    console.error(err);
    results.push(false);
  } finally {
    try { cdp?.close(); } catch {}
    if (devApp) { try { execSync(`taskkill /PID ${devApp.pid} /T /F`, { stdio: 'ignore' }); } catch {} }
  }
  console.log(`\n${results.filter(Boolean).length} de ${results.length} passaram`);
  app.exit(results.every(Boolean) ? 0 : 1);
});
