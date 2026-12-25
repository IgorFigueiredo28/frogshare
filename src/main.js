const { app, BrowserWindow, ipcMain, desktopCapturer, session, shell, nativeTheme, systemPreferences, screen, nativeImage, dialog, Notification, globalShortcut, sharedTexture } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, execFile } = require('child_process');
const { createServer } = require('./server');

const isDev = !app.isPackaged;
const isMac = process.platform === 'darwin';
// Same protocol on both: WASAPI (C#) on Windows, Core Audio process taps (Swift) on macOS
const AUDIO_CAPTURE_BIN = isMac ? 'AudioCapture-mac' : 'AudioCapture.exe';
const AUDIO_CAPTURE_EXE = isDev
  ? path.join(__dirname, '..', 'native', AUDIO_CAPTURE_BIN)
  : path.join(process.resourcesPath, 'native', AUDIO_CAPTURE_BIN);

// Every run of the helper goes through here. It's a console program: without windowsHide, Windows may
// give it a console window. And Windows refusing to start it (an antivirus, Smart App Control) throws
// from spawn for some errors instead of emitting 'error': that comes back as null, never as an
// exception in the middle of an IPC handler.
function spawnHelper(args) {
  try {
    return spawn(AUDIO_CAPTURE_EXE, args, { windowsHide: true });
  } catch (err) {
    reportMainError('Helper spawn failed: ' + err.message, err.stack, { command: args[0] });
    return null;
  }
}

const SIGNAL_SERVER = process.env.SIGNAL_SERVER || 'https://frogshare.onrender.com';

function reportMainError(message, stack, context) {
  try {
    fetch(`${SIGNAL_SERVER}/api/errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'main',
        level: 'error',
        message: String(message).slice(0, 2000),
        stack: stack ? String(stack).slice(0, 5000) : null,
        context: context || null,
        app_version: '1.8.12'
      })
    }).catch(() => {});
  } catch {}
}

process.on('uncaughtException', (err) => {
  reportMainError('uncaughtException: ' + err.message, err.stack);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : null;
  reportMainError('unhandledRejection: ' + msg, stack);
});

app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// Group invites from the site: frogshare://share?room=<id> opens this app in that room's group.
// Only one copy of the app runs; a link clicked while it's open reaches it as a second instance.
const PROTOCOL = 'frogshare';
let pendingInvite = null;
let inviteReady = false; // the page has asked for invites, so it is listening
function inviteFrom(argv) {
  const link = (argv || []).find(a => typeof a === 'string' && a.toLowerCase().startsWith(`${PROTOCOL}://`));
  if (!link) return null;
  try {
    const room = new URL(link).searchParams.get('room') || '';
    return /^[A-Za-z0-9_-]{1,64}$/.test(room) ? { room } : null;
  } catch {
    return null;
  }
}
function deliverInvite(invite) {
  if (!invite) return;
  if (!mainWindow || mainWindow.isDestroyed() || !inviteReady) {
    pendingInvite = invite;
    // Clicked while the splash downloads an update: the app opens now and the update waits
    skipSplashDownload?.();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('group-invite', invite);
}
// FROGSHARE_MULTI=1 (dev only) runs a second copy with its own profile, to test a group on one PC.
// FS_USERDATA=<folder> (dev only) runs with that profile, so a test can prepare it first (tests/e2e-update.js).
if (isDev && process.env.FROGSHARE_MULTI === '1') {
  app.setPath('userData', path.join(app.getPath('userData'), `instance-${process.pid}`));
} else if (isDev && process.env.FS_USERDATA) {
  app.setPath('userData', process.env.FS_USERDATA);
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', (event, argv) => {
    const invite = inviteFrom(argv);
    if (invite) deliverInvite(invite);
    else if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (splash && !splash.isDestroyed() && splash.isVisible()) {
      // Still on the splash: it comes to the front
      splash.focus();
    }
  });
}
pendingInvite = inviteFrom(process.argv);
app.on('open-url', (event, url) => {
  event.preventDefault();
  deliverInvite(inviteFrom([url]));
});
if (!isDev) app.setAsDefaultProtocolClient(PROTOCOL);
// ======== Fast capture (Windows Graphics Capture) ========
// Chromium's default screen capturer (DXGI) copies every frame from the GPU to memory and limits itself
// to half of a core, which settles at ~32 fps, and the copies cost the game ~12% of its FPS. Windows
// Graphics Capture keeps frames on the GPU. Measured with a GPU-heavy stand-in game: game FPS loss
// ~12% -> ~0, cursor still hidden, no capture border. Chromium only reads these flags at startup,
// so the choice is stored here and applied on the next launch.
const CAPTURE_PREFS = path.join(app.getPath('userData'), 'capture.json');
function loadCapturePrefs() {
  try { return { fast: true, ...JSON.parse(fs.readFileSync(CAPTURE_PREFS, 'utf8')) }; } catch { return { fast: true }; }
}
const capturePrefs = loadCapturePrefs();
// Development: FS_FAST_CAPTURE=0 starts with Chromium's default capturer, like a PC with fast capture off
// (the measurement in tests/medir-captura.ps1); the saved choice isn't touched
const fastCaptureActive = process.platform === 'win32' && capturePrefs.fast !== false && !(isDev && process.env.FS_FAST_CAPTURE === '0');
if (fastCaptureActive) {
  app.commandLine.appendSwitch('enable-features', 'AllowWgcScreenCapturer,AllowWgcWindowCapturer,WebRtcAllowWgcUsingTexture');
}
ipcMain.handle('get-fast-capture', () => ({
  supported: process.platform === 'win32',
  active: fastCaptureActive,
  wanted: capturePrefs.fast !== false
}));
ipcMain.handle('set-fast-capture', (event, { on, relaunch } = {}) => {
  capturePrefs.fast = !!on;
  try { fs.writeFileSync(CAPTURE_PREFS, JSON.stringify(capturePrefs)); } catch {}
  if (relaunch) {
    app.relaunch();
    app.quit();
  }
  return true;
});

// ======== GPU encoder: AMD and new frame sizes ========
// WebRTC changes a link's frame size when it scales the picture down (a slow connection, a busy CPU) or back
// up, and Chromium then resizes the GPU's H.264 encoder in place. AMD's encoder doesn't stay on the GPU
// through that: in host-stats (2026-12-23/24) an RX 7600 went to OpenH264 on the CPU at every smaller size
// (1422x756, 948x506, 708x378...) and back to its GPU only at its full size, 119 of its 652 link-minutes.
// Chromium has a workaround, which its GPU bug list turns on for one AMD GPU only: a new encoder for every
// new size. Measured with it (RTX 3060 Ti, 12 size changes, 2026-12-24): the link stayed on the GPU, each
// change a ~0.23 s pause for whoever watches (in place: none). Chromium reads it only at startup, before
// the GPU is known, so the GPU's maker is kept from the last launch.
const ENCODER_PREFS = path.join(app.getPath('userData'), 'encoder.json');
const encoderPrefs = (() => { try { return JSON.parse(fs.readFileSync(ENCODER_PREFS, 'utf8')) || {}; } catch { return {}; } })();
// Development: FS_GPU_VENDOR=amd starts as if the last launch had seen an AMD GPU (the saved maker isn't touched)
const lastGpuVendor = (isDev && process.env.FS_GPU_VENDOR) || encoderPrefs.vendor || null;
const newEncoderPerSize = process.platform === 'win32' && lastGpuVendor === 'amd';
if (newEncoderPerSize) app.commandLine.appendSwitch('disable_media_foundation_frame_size_change');
const GPU_VENDORS = { 0x1002: 'amd', 0x10de: 'nvidia', 0x8086: 'intel' };
function rememberGpuVendor(dev) {
  if (typeof dev.vendorId !== 'number') return;
  const vendor = GPU_VENDORS[dev.vendorId] || 'other';
  if (vendor === encoderPrefs.vendor) return;
  encoderPrefs.vendor = vendor;
  try { fs.writeFileSync(ENCODER_PREFS, JSON.stringify(encoderPrefs)); } catch {}
}

// For host-stats: CPU of the app's processes by type (percent of one core since the last call) and,
// once, the GPU model and driver. No personal data. Measured: getAppMetrics ~0.01 ms, basic GPU info 18 ms.
let activeGpu = null;
function getActiveGpu() {
  activeGpu = activeGpu || app.getGPUInfo('basic')
    .then((info) => {
      const devices = info.gpuDevice || [];
      const dev = devices.find(d => d.active) || devices[0] || {};
      rememberGpuVendor(dev);
      return dev;
    })
    .catch(() => ({}));
  return activeGpu;
}
ipcMain.handle('get-app-health', async () => {
  const cpu = {};
  for (const m of app.getAppMetrics()) cpu[m.type] = +((cpu[m.type] || 0) + (m.cpu?.percentCPUUsage || 0)).toFixed(1);
  const dev = await getActiveGpu();
  return { cpu, gpu: { model: dev.deviceString || null, driver: dev.driverVersion || null }, os: os.release(), newEncoderPerSize };
});

ipcMain.handle('take-group-invite', () => {
  inviteReady = true;
  const invite = pendingInvite;
  pendingInvite = null;
  return invite;
});

let mainWindow;
let tray;
let serverInstance;
let audioCaptureProcess = null;
let pendingCaptureSourceId = null;
// macOS takes the icon from the app bundle
const APP_ICON = isMac ? undefined : path.join(__dirname, '..', 'server', 'public', 'brand', 'icon.ico');
// --hidden runs the app without a window, for automated checks that must not steal focus
const runHidden = process.argv.includes('--hidden');

// ======== Window frame in the theme's colors ========
// Windows: the page draws the title bar (.title-bar in host.html) and Windows keeps its buttons, painted in
// the page's background and text colors, with the border in the theme's green, like FrogAgenda's. The page
// says which theme the person picked (or none: the system's), kept for the next launch so the window opens
// in the right colors. Same values as /brand/frog-theme.css.
const FRAME_COLORS = {
  dark: { bg: '#0B1A10', text: '#E7F5E3', border: '#3B6545' },
  light: { bg: '#F3F8EC', text: '#14301C', border: '#A9CB8D' }
};
const TITLE_BAR_HEIGHT = 32;
const windowThemeFile = () => path.join(app.getPath('userData'), 'window-theme.json');
let themeOverride = null;
try {
  const saved = JSON.parse(fs.readFileSync(windowThemeFile(), 'utf8')).override;
  if (saved === 'dark' || saved === 'light') themeOverride = saved;
} catch {}
const frameColors = () => FRAME_COLORS[themeOverride || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')];

function titleBarOptions() {
  if (process.platform !== 'win32') return {};
  const c = frameColors();
  return { titleBarStyle: 'hidden', titleBarOverlay: { color: c.bg, symbolColor: c.text, height: TITLE_BAR_HEIGHT }, accentColor: c.border };
}

function paintFrame() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const c = frameColors();
  mainWindow.setBackgroundColor(c.bg);
  if (process.platform === 'win32') {
    mainWindow.setTitleBarOverlay({ color: c.bg, symbolColor: c.text, height: TITLE_BAR_HEIGHT });
    mainWindow.setAccentColor(c.border);
  }
}

// override: 'dark', 'light' or null (following the system)
ipcMain.handle('set-window-theme', (event, override) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  if (override !== null && override !== 'dark' && override !== 'light') return false;
  if (override !== themeOverride) {
    themeOverride = override;
    try { fs.writeFileSync(windowThemeFile(), JSON.stringify({ override })); } catch {}
  }
  paintFrame();
  return true;
});

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 600,
    minHeight: 500,
    title: 'FrogShare',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    },
    // Matches the theme's page background so the window doesn't flash before the page paints
    backgroundColor: frameColors().bg,
    ...titleBarOptions(),
    autoHideMenuBar: true,
    // Shown once the page has painted, already in its colors; then the splash goes
    show: false
  });
  let shown = false;
  let showFallback = null;
  const showMain = () => {
    if (shown || mainWindow.isDestroyed()) return;
    shown = true;
    clearTimeout(showFallback);
    if (!runHidden) mainWindow.show();
    closeSplash();
  };
  mainWindow.once('ready-to-show', showMain);
  // A page that never paints still gets its window
  showFallback = setTimeout(showMain, 10000);

  const sendFocus = () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-focus', mainWindow.isFocused() && !mainWindow.isMinimized());
    }
  };
  for (const evt of ['focus', 'blur', 'minimize', 'restore']) mainWindow.on(evt, sendFocus);
  // The source and audio lists stop refreshing while minimized
  for (const evt of ['minimize', 'restore']) {
    mainWindow.on(evt, () => mainWindow.webContents.send('window-minimized', mainWindow.isMinimized()));
  }

  // While streaming, minimizing shows a small floating notice so it's obvious the screen is shared
  mainWindow.on('minimize', showOverlay);
  for (const evt of ['restore', 'show', 'focus']) mainWindow.on(evt, hideOverlay);
  mainWindow.on('closed', () => {
    stopAllNativeCaptures();
    if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy();
  });
  // A reloaded or crashed page can't take the frames any more
  mainWindow.webContents.on('render-process-gone', stopAllNativeCaptures);
  mainWindow.webContents.on('did-start-navigation', (details, url, isInPlace, isMainFrame) => {
    const main = details?.isMainFrame ?? isMainFrame;
    const sameDocument = details?.isSameDocument ?? isInPlace;
    if (main && !sameDocument) stopAllNativeCaptures();
  });

  mainWindow.loadURL(`http://127.0.0.1:${serverInstance.port}/host.html`);
}

// ======== "You're live" overlay ========
let overlayWindow = null;
// away: the "já volto" card is on the stream (quick pause, or the streamer left the game)
const streamStatus = { streaming: false, viewers: 0, mode: 'direto', away: false };
// x/y is where the full notice sits; anchor says which side the compact chip hugs
const overlayPrefs = { enabled: true, x: null, y: null, anchor: 'right' };
const OVERLAY_SIZE = { width: 340, height: 76 };
// Room for "Ao vivo · 12" and a reaction next to it
const OVERLAY_COMPACT_SIZE = { width: 172, height: 44 };
const OVERLAY_COMPACT_AFTER_MS = 30000;
let overlayCompact = false;
let overlayCompactTimer = null;

function overlayPrefsFile() {
  return path.join(app.getPath('userData'), 'overlay.json');
}

function loadOverlayPrefs() {
  try { Object.assign(overlayPrefs, JSON.parse(fs.readFileSync(overlayPrefsFile(), 'utf8'))); } catch {}
}

function saveOverlayPrefs() {
  try { fs.writeFileSync(overlayPrefsFile(), JSON.stringify(overlayPrefs)); } catch {}
}

// A saved spot can end up off-screen after a monitor is unplugged; fall back to the corner
function overlayPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  const corner = {
    x: workArea.x + workArea.width - OVERLAY_SIZE.width - 16,
    y: workArea.y + workArea.height - OVERLAY_SIZE.height - 16
  };
  if (overlayPrefs.x == null || overlayPrefs.y == null) return corner;
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) =>
    overlayPrefs.x >= a.x && overlayPrefs.y >= a.y &&
    overlayPrefs.x + OVERLAY_SIZE.width <= a.x + a.width && overlayPrefs.y + OVERLAY_SIZE.height <= a.y + a.height);
  return onScreen ? { x: overlayPrefs.x, y: overlayPrefs.y } : corner;
}

// The chip keeps the full notice's vertical centre and the edge on its anchor side
function compactBounds(full) {
  const { width, height } = OVERLAY_COMPACT_SIZE;
  return {
    x: overlayPrefs.anchor === 'left' ? full.x : full.x + OVERLAY_SIZE.width - width,
    y: Math.round(full.y + (OVERLAY_SIZE.height - height) / 2),
    width, height
  };
}

// Kept inside the chip's screen so the full notice doesn't fall back to the default corner
function fullPositionFromCompact(chip) {
  const { workArea: a } = screen.getDisplayMatching(chip);
  const x = overlayPrefs.anchor === 'left' ? chip.x : chip.x + chip.width - OVERLAY_SIZE.width;
  const y = Math.round(chip.y - (OVERLAY_SIZE.height - chip.height) / 2);
  return {
    x: Math.min(Math.max(x, a.x), a.x + a.width - OVERLAY_SIZE.width),
    y: Math.min(Math.max(y, a.y), a.y + a.height - OVERLAY_SIZE.height)
  };
}

function anchorFor(bounds) {
  const { workArea } = screen.getDisplayMatching(bounds);
  return bounds.x + bounds.width / 2 < workArea.x + workArea.width / 2 ? 'left' : 'right';
}

function setOverlayCompact(compact) {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  clearTimeout(overlayCompactTimer);
  overlayCompact = compact;
  const full = { ...overlayPosition(), ...OVERLAY_SIZE };
  overlayWindow.webContents.send('overlay-compact', { compact, anchor: overlayPrefs.anchor });
  const bounds = compact ? compactBounds(full) : full;
  overlayWindow.setBounds(bounds);
  // Windows won't make the window shorter than 64px, so the chip would leave an invisible
  // strip below it that swallows clicks; clipping the window region to the chip removes it
  // (setShape exists on Windows and Linux only; macOS has no minimum window height to work around)
  if (!isMac) overlayWindow.setShape([{ x: 0, y: 0, width: bounds.width, height: bounds.height }]);
  // Expanded again: shrink back after another stretch so it stays out of the way
  if (!compact) overlayCompactTimer = setTimeout(() => setOverlayCompact(true), OVERLAY_COMPACT_AFTER_MS);
}

function createOverlay() {
  overlayWindow = new BrowserWindow({
    ...OVERLAY_SIZE,
    ...overlayPosition(),
    title: 'FrogShare: ao vivo',
    // An NSPanel can float over another app's full-screen Space without changing how FrogShare shows in the Dock
    type: isMac ? 'panel' : undefined,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Never take focus away from the game
    focusable: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  // A full-screen game on macOS gets its own Space, and a plain always-on-top window stays behind on the desktop.
  // Electron's default here turns the app into a background agent, which drops its Dock icon for good.
  if (isMac) overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  overlayWindow.on('moved', () => {
    // The chip is dragged by hand (it also needs clicks), see overlay-drag-end
    if (overlayCompact) return;
    const [x, y] = overlayWindow.getPosition();
    overlayPrefs.anchor = anchorFor(overlayWindow.getBounds());
    overlayPrefs.x = x;
    overlayPrefs.y = y;
    saveOverlayPrefs();
  });
  overlayWindow.on('closed', () => { overlayWindow = null; });
  overlayWindow.webContents.on('did-finish-load', () => sendOverlayStatus());
  overlayWindow.loadURL(`http://127.0.0.1:${serverInstance.port}/overlay.html`);
}

function sendOverlayStatus() {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.webContents.send('overlay-status', streamStatus);
}

function showOverlay() {
  if (!streamStatus.streaming || !overlayPrefs.enabled) return;
  if (!overlayWindow) createOverlay();
  sendOverlayStatus();
  // Every minimize starts with the full notice, then it shrinks to a small chip
  setOverlayCompact(false);
  overlayWindow.showInactive();
  // Keeps the notice out of the stream itself. Windows only honours this once the window is
  // visible and drops it on every hide, so it has to be re-applied after each show (measured).
  overlayWindow.setContentProtection(true);
}

function hideOverlay() {
  clearTimeout(overlayCompactTimer);
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) overlayWindow.hide();
}

// Pink dot on the taskbar button while live, visible even with the window minimized
function liveBadge() {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      const i = (y * size + x) * 4;
      if (d <= 7.5) {
        const ring = d > 6;
        pixels[i] = ring ? 0xFF : 0x6C;     // B
        pixels[i + 1] = ring ? 0xFF : 0x33; // G
        pixels[i + 2] = ring ? 0xFF : 0xD6; // R
        pixels[i + 3] = 0xFF;
      }
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

ipcMain.handle('set-stream-status', (event, status) => {
  const wasStreaming = streamStatus.streaming;
  streamStatus.streaming = !!status.streaming;
  streamStatus.viewers = Number(status.viewers) || 0;
  streamStatus.mode = status.mode === 'sfu' ? 'sfu' : 'direto';
  // The taskbar badge is a Windows feature (setOverlayIcon doesn't exist on macOS)
  if (!isMac && streamStatus.streaming !== wasStreaming && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setOverlayIcon(streamStatus.streaming ? liveBadge() : null, streamStatus.streaming ? 'Transmitindo' : '');
  }
  if (!streamStatus.streaming) { streamStatus.away = false; hideOverlay(); }
  else if (mainWindow && mainWindow.isMinimized() && !wasStreaming) showOverlay();
  sendOverlayStatus();
  return true;
});

ipcMain.handle('set-away', (event, away) => {
  streamStatus.away = !!away && streamStatus.streaming;
  sendOverlayStatus();
  return true;
});

// Someone arrived or left, a reaction, the quick pause: a line on the notice for a moment. Arrivals
// open the full notice for a few seconds, then it goes back to the small chip.
ipcMain.handle('overlay-event', (event, ev = {}) => {
  if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) return false;
  const text = String(ev.text || '').slice(0, 80);
  const emoji = typeof ev.emoji === 'string' ? ev.emoji.slice(0, 8) : '';
  overlayWindow.webContents.send('overlay-event', { text, emoji });
  if (ev.expand && overlayCompact) {
    setOverlayCompact(false);
    clearTimeout(overlayCompactTimer);
    overlayCompactTimer = setTimeout(() => setOverlayCompact(true), 6000);
  }
  return true;
});

// ======== Quick pause shortcut ========
// A global shortcut, so it works with a game in front. Registered only while live; one at a time.
let hotkey = '';
ipcMain.handle('set-hotkey', (event, accelerator) => {
  if (hotkey) {
    try { globalShortcut.unregister(hotkey); } catch {}
    hotkey = '';
  }
  const accel = typeof accelerator === 'string' && /^[A-Za-z0-9+]{1,40}$/.test(accelerator) ? accelerator : '';
  if (!accel) return { ok: true };
  let ok = false;
  try {
    ok = globalShortcut.register(accel, () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('privacy-hotkey');
    });
  } catch {}
  if (ok) hotkey = accel;
  return { ok };
});
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch {} });

// ======== Window in front (the game's name while a whole screen is shared) ========
// The capture helper reports each change of the foreground window; the page names the game from it
// when that window sits on the screen being shared.
let foregroundProc = null;
let capturedDisplay = null; // bounds (DIP) of the screen being shared

function stopForegroundWatch() {
  const proc = foregroundProc;
  foregroundProc = null;
  if (!proc) return;
  try { proc.stdin.write('stop\n'); } catch {}
  setTimeout(() => { try { proc.kill(); } catch {} }, 800);
}

function describeForeground(ev) {
  // The helper measures windows in physical pixels; displays are in DIP
  const r = screen.screenToDipRect(null, { x: ev.x, y: ev.y, width: ev.w, height: ev.h });
  const d = capturedDisplay;
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  return {
    exe: String(ev.exe || '').toLowerCase(),
    onCaptured: !!d && cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
  };
}

ipcMain.handle('watch-foreground', async (event, sourceId) => {
  stopForegroundWatch();
  if (isMac || typeof sourceId !== 'string' || !sourceId.startsWith('screen:')) return false;
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
  const source = sources.find(s => s.id === sourceId);
  const display = screen.getAllDisplays().find(d => String(d.id) === String(source?.display_id)) || screen.getPrimaryDisplay();
  capturedDisplay = display.bounds;
  const proc = spawnHelper(['watch-foreground']);
  if (!proc) return false;
  proc.stdin.on('error', () => {});
  foregroundProc = proc;
  let buffer = '';
  proc.stderr.on('data', (data) => {
    buffer += data.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line || foregroundProc !== proc || !mainWindow || mainWindow.isDestroyed()) continue;
      try { mainWindow.webContents.send('foreground', describeForeground(JSON.parse(line))); } catch {}
    }
  });
  proc.on('close', () => { if (foregroundProc === proc) foregroundProc = null; });
  proc.on('error', () => { if (foregroundProc === proc) foregroundProc = null; });
  return true;
});

ipcMain.handle('get-overlay-enabled', () => overlayPrefs.enabled);

ipcMain.handle('set-overlay-enabled', (event, enabled) => {
  overlayPrefs.enabled = !!enabled;
  saveOverlayPrefs();
  if (!overlayPrefs.enabled) hideOverlay();
  return overlayPrefs.enabled;
});

ipcMain.handle('overlay-open-app', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  return true;
});

ipcMain.handle('overlay-expand', () => {
  setOverlayCompact(false);
  return true;
});

ipcMain.on('overlay-drag', (event, { dx, dy }) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const [x, y] = overlayWindow.getPosition();
  overlayWindow.setPosition(Math.round(x + dx), Math.round(y + dy));
});

ipcMain.handle('overlay-drag-end', () => {
  if (!overlayWindow || overlayWindow.isDestroyed() || !overlayCompact) return false;
  const chip = overlayWindow.getBounds();
  overlayPrefs.anchor = anchorFor(chip);
  Object.assign(overlayPrefs, fullPositionFromCompact(chip));
  saveOverlayPrefs();
  return true;
});

ipcMain.handle('overlay-hide', () => {
  hideOverlay();
  return true;
});

// ======== Web content lockdown ========
// The app only ever shows its own pages from the local server. Anything that tries to open a new
// window or navigate elsewhere (a link, or injected content) is stopped; https links go to the browser.
const isOwnPage = (url) => {
  try { return new URL(url).origin === `http://127.0.0.1:${serverInstance?.port}`; } catch { return false; }
};
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => { if (!isOwnPage(url)) e.preventDefault(); });
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

// Windows shows notifications under the installer shortcut's identity, which electron-builder sets to appId.
// A dev run gets its own identity: Electron stamps it on a Start menu "Electron" shortcut, and sharing the
// real one made the installed app's taskbar button show Electron's icon.
if (process.platform === 'win32') app.setAppUserModelId(isDev ? 'com.screenshare.app.dev' : 'com.screenshare.app');

app.whenReady().then(async () => {
  // Following the system's theme: a change there repaints the frame too
  nativeTheme.on('updated', paintFrame);
  loadOverlayPrefs();
  // Only what the app uses: screen capture and the clipboard (copy link). Everything else is refused.
  const allowed = new Set(['media', 'display-capture', 'clipboard-sanitized-write', 'clipboard-read']);
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(allowed.has(permission) && isOwnPage(details.requestingUrl || wc.getURL()));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => allowed.has(permission) && (!origin || isOwnPage(origin)));
  serverInstance = await createServer(3030);

  // Only ever what was picked. Chromium's list leaves minimized windows out (a game in exclusive
  // fullscreen sits minimized behind FrogShare), and falling back to its first entry, the whole screen,
  // streamed someone's entire desktop instead of their game (1.7.0). Something not listed is asked for
  // by its id: if it can't be captured, getDisplayMedia fails ("Could not start video source") and the
  // page waits for the window to be back on screen.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const wanted = pendingCaptureSourceId;
    pendingCaptureSourceId = null;
    const sources = wanted
      ? await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => [])
      : [];
    const source = sources.find(s => s.id === wanted) || (wanted ? { id: wanted, name: '' } : null);
    // Refusing throws here ("no video stream was provided") and rejects getDisplayMedia, as intended
    try { callback(source ? { video: source } : {}); } catch {}
  }, { useSystemPicker: false });

  // Windows: the splash looks for a new version first and installs it before the app opens
  const ended = await updateBeforeOpening().catch((err) => {
    reportMainError('Update before opening failed: ' + err.message, err.stack);
    return false;
  });
  if (ended || appQuitting) return;
  splashStatus({ step: 'opening' });
  await createWindow();
});

ipcMain.handle('set-capture-source', (event, sourceId) => {
  pendingCaptureSourceId = sourceId;
  return true;
});

app.on('before-quit', () => {
  stopAudioCapture();
  stopForegroundWatch();
  stopAllNativeCaptures();
});

app.on('window-all-closed', () => {
  app.quit();
});

// ======== IPC: Window/Screen Sources ========
// Cheap check for "did a window open, close, get minimized or come back?". The page only asks for the
// full list (with thumbnails) when this changes. Electron's own list costs ~400 ms of this process even
// without thumbnails (17% of a core when polled every 3 s), so on Windows the helper enumerates instead (~70 ms).
ipcMain.handle('get-source-ids', async () => {
  if (!isMac) {
    const { windows } = await runHelperJson(['windows']);
    if (Array.isArray(windows)) return windows.map(String).sort().join('|');
  }
  try {
    const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } });
    const overlayId = overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow.getMediaSourceId() : null;
    return sources.filter(s => s.id !== overlayId).map(s => s.id).sort().join('|');
  } catch {
    return '';
  }
});

// Whether a window still exists and is minimized ("window:<hwnd>:0"). A minimized window can't be
// captured, so the page goes live with the "be right back" card and picks it up once it's back on screen.
ipcMain.handle('get-window-state', async (event, sourceId) => {
  const hwnd = /^window:(\d+):/.exec(String(sourceId))?.[1];
  if (isMac || !hwnd) return { exists: false, minimized: false };
  const { windows } = await runHelperJson(['windows']);
  const entry = Array.isArray(windows) ? windows.map(String).find(w => w.replace(/m$/, '') === hwnd) : null;
  return { exists: !!entry, minimized: !!entry && entry.endsWith('m') };
});

// The program behind a window ("window:<hwnd>:0" on Windows, "window:<CGWindowID>:0" on macOS), so the
// page can pre-pick its sound and name the game
ipcMain.handle('get-window-owner', async (event, sourceId) => {
  const id = /^window:(\d+):/.exec(String(sourceId))?.[1];
  if (!id) return null;
  const owner = await runHelperJson(['window-owner', id]);
  return owner.pid ? owner : null;
});

// The top process of a program (Discord runs as several Discord.exe), to leave its sound out of
// "all of the PC"; 0 when it isn't running. On macOS the app's main process, which Core Audio counts
// its helpers under ("Discord.exe" -> the process named "Discord").
ipcMain.handle('find-app-root', async (event, exeName) => {
  if (!/^[\w .-]{1,64}\.exe$/i.test(String(exeName))) return 0;
  if (isMac) return macAppPid(String(exeName).replace(/\.exe$/i, ''));
  const out = await runHelperJson(['proc-root', exeName]);
  return Array.isArray(out.roots) && out.roots.length ? out.roots[0] : 0;
});

function macAppPid(name) {
  return new Promise((resolve) => {
    execFile('pgrep', ['-x', name], { timeout: 3000 }, (err, stdout) => {
      const pid = parseInt(String(stdout || '').split('\n')[0], 10);
      resolve(Number.isFinite(pid) && pid > 0 ? pid : 0);
    });
  });
}

// The same, by the title of the program's window, for one that doesn't run under its own name (an
// Electron app started from its project runs as electron.exe). Windows only; 0 when it isn't open.
ipcMain.handle('find-window-root', async (event, title) => {
  if (isMac || !/^[\w .-]{1,40}$/.test(String(title))) return 0;
  const out = await runHelperJson(['title-root', String(title)]);
  return Array.isArray(out.roots) && out.roots.length ? out.roots[0] : 0;
});

ipcMain.handle('get-sources', async () => {
  // Chromium leaves minimized windows out, and a game in exclusive fullscreen minimizes itself the
  // moment FrogShare is clicked. The helper's list brings them back (no picture) so the game can be picked.
  const helperList = isMac ? Promise.resolve({}) : runHelperJson(['windows']);
  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true
    });
  } catch (err) {
    // macOS rejects outright until Screen Recording is allowed; the page shows how to fix that
    if (isMac) return [];
    throw err;
  }

  // The "you're live" notice is our own window; it shouldn't be offered as something to share
  const overlayId = overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow.getMediaSourceId() : null;
  const list = sources.filter(s => s.id !== overlayId).map(s => ({
    id: s.id,
    name: s.name,
    thumbnail: s.thumbnail.toDataURL(),
    appIcon: s.appIcon ? s.appIcon.toDataURL() : null,
    isScreen: s.id.startsWith('screen:'),
    displayId: s.display_id || null
  }));
  const { minimized } = await helperList;
  if (Array.isArray(minimized)) {
    const own = new Set(app.getAppMetrics().map(m => m.pid));
    for (const w of minimized) {
      const id = `window:${w.id}:0`;
      if (own.has(w.pid) || list.some(s => s.id === id)) continue;
      list.push({ id, name: String(w.title || ''), thumbnail: '', appIcon: null, isScreen: false, minimized: true });
    }
  }
  return list;
});

// ======== IPC: macOS permissions ========
// Screen Recording and System Audio Recording are separate macOS permissions. Missing the first
// makes every capture blank, missing the second makes the sound silent, and neither says so itself.
const PRIVACY_PANES = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  audio: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture'
};

function runHelperJson(args) {
  return new Promise((resolve) => {
    const proc = spawnHelper(args);
    if (!proc) return resolve({});
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', () => { try { resolve(JSON.parse(stderr.trim())); } catch { resolve({}); } });
    proc.on('error', () => resolve({}));
  });
}

async function getPermissions() {
  if (!isMac) return { screen: 'granted', audio: 'granted' };
  const { status } = await runHelperJson(['audio-permission']);
  return { screen: systemPreferences.getMediaAccessStatus('screen'), audio: status || 'unknown' };
}

ipcMain.handle('get-permissions', getPermissions);

ipcMain.handle('request-permission', async (event, kind) => {
  if (!isMac || !PRIVACY_PANES[kind]) return getPermissions();
  if (kind === 'screen') {
    // A capture attempt is what puts FrogShare in the Settings list (and shows the prompt the first time).
    // Granting only takes effect after a relaunch, so Settings is always where this ends up.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') shell.openExternal(PRIVACY_PANES.screen);
  } else {
    // Waits on the system prompt if undecided; after a "no" only Settings can change it
    const { status } = await runHelperJson(['audio-permission', 'request']);
    if (status === 'denied') shell.openExternal(PRIVACY_PANES.audio);
  }
  return getPermissions();
});

ipcMain.handle('relaunch-app', () => {
  app.relaunch();
  app.exit(0);
});

ipcMain.handle('get-platform', () => process.platform);

// ======== IPC: Audio Sessions ========
ipcMain.handle('list-audio-sessions', () => {
  return new Promise((resolve) => {
    const proc = spawnHelper(['list']);
    if (!proc) return resolve({ sessions: [], error: 'helper unavailable' });
    let stderr = '';

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('close', () => {
      try {
        const result = JSON.parse(stderr.trim());
        resolve(result);
      } catch {
        resolve({ sessions: [], error: stderr });
      }
    });

    proc.on('error', (err) => {
      resolve({ sessions: [], error: err.message });
    });
  });
});

// ======== IPC: Start/Stop Audio Capture ========
ipcMain.handle('start-audio-capture', (event, pidOrMode) => {
  return new Promise((resolve) => {
    if (audioCaptureProcess) {
      stopAudioCapture();
    }

    // 'system', 'system-except:<pid>[,<pid>...]' (all of the PC but those programs) or an app's pid.
    // On Windows one program out is the system's own exclusion and more go through the helper's mix of
    // everything else; a macOS process tap leaves out any number by itself. On Windows "all of the PC" is
    // every program on every playback device but FrogShare itself (the default device alone missed a game
    // playing on a monitor's speakers or a second headset).
    const except = /^system-except:(\d+(?:,\d+){0,7})$/.exec(String(pidOrMode));
    const args = pidOrMode === 'system'
      ? (isMac ? ['capture-system'] : ['capture-all', String(process.pid)])
      : except ? (except[1].includes(',') && !isMac ? ['capture-exclude-many', except[1]] : ['capture-exclude', except[1]])
      : ['capture', String(parseInt(pidOrMode, 10))];

    const proc = spawnHelper(args);
    if (!proc) {
      resolve({ error: 'o Windows não deixou o capturador de som abrir' });
      return;
    }
    audioCaptureProcess = proc;
    proc.stdin.on('error', () => {});
    // Audio glitches are far more noticeable than a dropped video frame
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_HIGH); } catch {}

    let started = false;

    proc.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      try {
        const json = JSON.parse(msg);
        if (json.started && !started) {
          started = true;
          resolve(json);
        }
        if (json.error) {
          if (!started) resolve(json);
          reportHelperError('Audio capture error', json.error, { command: args[0], started: !!started });
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('audio-capture-error', json.error);
          }
        }
      } catch {}
    });

    // Framing: [uint32 LE length][float32 PCM]
    let pending = Buffer.alloc(0);

    proc.stdout.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;

      while (pending.length - offset >= 4) {
        const len = pending.readUInt32LE(offset);
        if (pending.length - offset - 4 < len) break;
        const start = pending.byteOffset + offset + 4;
        // Copy into a fresh aligned ArrayBuffer (pooled Buffers can have unaligned offsets)
        const samples = new Float32Array(pending.buffer.slice(start, start + len));
        offset += 4 + len;
        if (audioCaptureProcess === proc && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('audio-data', samples);
        }
      }

      pending = pending.subarray(offset);
    });

    proc.on('close', (code) => {
      if (audioCaptureProcess !== proc) return;
      audioCaptureProcess = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('audio-capture-stopped');
      }
      if (!started) {
        reportMainError('Audio capture process exited', null, { code, args });
        resolve({ error: 'Process exited' });
      }
    });

    proc.on('error', (err) => {
      reportMainError('Audio capture spawn error: ' + err.message, err.stack, { args });
      if (!started) resolve({ error: err.message });
    });

    setTimeout(() => {
      if (!started) resolve({ error: 'Timeout starting capture' });
    }, 5000);
  });
});

// Desktop capture runs in the browser process and encoding in the GPU process; without a boost
// a GPU-bound game starves both and the stream drops to ~30fps.
let streamingPriorityOn = false;
function setStreamingPriority(on) {
  streamingPriorityOn = on;
  // The screen capture helper copies frames on the GPU for the stream: it goes with the app's processes
  setProcessPriority([...app.getAppMetrics().map(m => m.pid), ...nativeCapturePids()], on);
}

function setProcessPriority(pids, on) {
  const cpu = on ? os.constants.priority.PRIORITY_ABOVE_NORMAL : os.constants.priority.PRIORITY_NORMAL;
  for (const pid of pids) {
    try { os.setPriority(pid, cpu); } catch {}
  }
  // GPU scheduling priority (D3DKMT) is Windows-only
  if (isMac || !pids.length) return;
  const proc = spawnHelper(['gpu-priority', ...pids.map(String), on ? '4' : '2']);
  if (!proc) return;
  let out = '';
  proc.stderr.on('data', d => { out += d; });
  proc.on('close', () => {
    if (on && !out.includes('"class":4')) reportMainError('GPU priority boost failed', null, { out: out.slice(0, 500) });
  });
  proc.on('error', () => {});
}

// The helper's own messages ("Process loopback activation 0x...") never reached the field before: once
// each per run, so a PC where the sound or the picture doesn't come shows why
const reportedHelperErrors = new Set();
function reportHelperError(what, error, context) {
  const key = what + ':' + error;
  if (reportedHelperErrors.has(key) || reportedHelperErrors.size > 30) return;
  reportedHelperErrors.add(key);
  reportMainError(what + ': ' + String(error).slice(0, 300), null, context);
}

ipcMain.handle('set-streaming-priority', (event, on) => {
  setStreamingPriority(!!on);
  return true;
});

ipcMain.handle('stop-audio-capture', () => {
  stopAudioCapture();
  return { stopped: true };
});

function stopAudioCapture() {
  const proc = audioCaptureProcess;
  if (!proc) return;
  audioCaptureProcess = null;
  try {
    proc.stdin.write('stop\n');
    setTimeout(() => { try { proc.kill(); } catch {} }, 1000);
  } catch {
    try { proc.kill(); } catch {}
  }
}

// ======== Direct screen capture (Windows) ========
// Before Windows 11 24H2 Chromium captures a whole screen with Desktop Duplication, copies every frame
// to memory and caps itself at half a core: ~32 fps whatever the stream asks for. The helper's
// screen-capture copies each new picture on the GPU into one of six shared textures; this process imports
// it (sharedTexture) and sends it to the page, where it arrives as a VideoFrame for the same redraw
// pipeline a captured track feeds. Nothing leaves the GPU. A texture goes back to the helper once every
// process let go of it (allReferencesReleased), and the page lets go once the frame was drawn or dropped.
const osBuild = Number((/^\d+\.\d+\.(\d+)/.exec(os.release()) || [])[1]) || 0;
const nativeCaptureSupported = process.platform === 'win32' && typeof sharedTexture?.importSharedTexture === 'function';
const nativeCaptures = new Map();
let nativeCaptureSeq = 0;
const clampFps = (fps) => Math.max(1, Math.min(120, Math.round(Number(fps) || 60)));

function nativeCapturePids() {
  return [...nativeCaptures.values()].map(c => c.proc.pid).filter(Boolean);
}

ipcMain.handle('get-native-capture', () => ({
  supported: nativeCaptureSupported,
  // Chromium is only slow where it can't use Windows Graphics Capture for a whole screen. On 24H2 with
  // fast capture on, its own capture measured lighter on the game for nearly the same fps.
  recommended: nativeCaptureSupported && (osBuild < 26100 || !fastCaptureActive),
  // Development: FS_NATIVE_CAPTURE=1 uses it anyway, FS_NATIVE_PATTERN=1 sends a test card, never the screen
  forced: nativeCaptureSupported && isDev && process.env.FS_NATIVE_CAPTURE === '1',
  build: osBuild
}));

ipcMain.handle('start-native-capture', async (event, { displayId, fps } = {}) => {
  if (!nativeCaptureSupported) return { error: 'unsupported' };
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return { error: 'not the app window' };
  const pattern = isDev && process.env.FS_NATIVE_PATTERN === '1';
  let origin = { x: 0, y: 0 };
  if (!pattern) {
    const display = screen.getAllDisplays().find(d => String(d.id) === String(displayId));
    if (!display) return { error: 'no display ' + displayId };
    // The helper finds the screen by its corner in physical pixels
    origin = display.nativeOrigin || screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y });
  }
  // Its textures only open on the GPU Chromium draws with: another one (a laptop's other GPU) is refused
  const gpu = await getActiveGpu();
  const id = ++nativeCaptureSeq;
  const proc = spawnHelper(['screen-capture', String(Math.round(origin.x)), String(Math.round(origin.y)), String(clampFps(fps)),
    String(process.pid), String(gpu.vendorId || 0), String(gpu.deviceId || 0), ...(pattern ? ['pattern'] : [])]);
  if (!proc) return { error: 'helper blocked' };
  const cap = { id, proc, wc: event.sender, handles: [], width: 0, height: 0, stopped: false, importFailures: 0 };
  nativeCaptures.set(id, cap);
  proc.stdin.on('error', () => {});
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-1000); });

  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.error) {
        endNativeCapture(cap, null);
        reportHelperError('Direct capture failed to start', result.error, { pattern });
      }
      resolve(result);
    };
    const timer = setTimeout(() => settle({ error: 'no answer from the helper' }), 5000);
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      if (line.startsWith('f ')) { deliverNativeFrame(cap, line); return; }
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.ready) {
        if (settled) return;
        cap.width = msg.width;
        cap.height = msg.height;
        cap.handles = msg.handles.map((h) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(h)); return b; });
        // It works for the stream like the app's own processes do
        if (streamingPriorityOn) setProcessPriority([proc.pid], true);
        settle({ id, width: msg.width, height: msg.height, pattern: !!msg.pattern });
      } else if (msg.error) {
        if (!settled) settle({ error: msg.error });
        else endNativeCapture(cap, msg.error);
      }
    });
    proc.on('error', (err) => settle({ error: 'helper: ' + err.message }));
    proc.on('close', (code) => {
      nativeCaptures.delete(id);
      if (!settled) settle({ error: 'helper exited ' + code + (stderr ? ': ' + stderr.trim().slice(0, 200) : '') });
      else endNativeCapture(cap, 'helper exited ' + code);
    });
  });
});

function deliverNativeFrame(cap, line) {
  const [, slotText, tsText] = line.split(' ');
  const slot = Number(slotText);
  const handle = cap.handles[slot];
  if (!handle) return;
  if (cap.stopped || cap.wc.isDestroyed()) { freeNativeSlot(cap, slot); return; }
  let imported;
  try {
    imported = sharedTexture.importSharedTexture({
      textureInfo: { pixelFormat: 'bgra', codedSize: { width: cap.width, height: cap.height }, handle: { ntHandle: handle }, timestamp: Number(tsText) },
      allReferencesReleased: () => freeNativeSlot(cap, slot)
    });
    cap.importFailures = 0;
  } catch (err) {
    freeNativeSlot(cap, slot);
    reportHelperError('Direct capture import failed', err.message);
    if (++cap.importFailures >= 10) endNativeCapture(cap, 'import failed');
    return;
  }
  sharedTexture.sendSharedTexture({ frame: cap.wc.mainFrame, importedSharedTexture: imported }, cap.id)
    .catch(() => {})
    .finally(() => { try { imported.release(); } catch {} });
}

function freeNativeSlot(cap, slot) {
  if (cap.proc.exitCode === null) {
    try { cap.proc.stdin.write(`free ${slot}\n`); } catch {}
  }
}

// reason set: it stopped on its own, and the page is told (it captures again or falls back)
function endNativeCapture(cap, reason) {
  if (cap.stopped) return;
  cap.stopped = true;
  nativeCaptures.delete(cap.id);
  // On "stop" the helper closes its texture handles in this process, then exits; a stuck one is killed
  try { cap.proc.stdin.write('stop\n'); } catch {}
  setTimeout(() => { if (cap.proc.exitCode === null) { try { cap.proc.kill(); } catch {} } }, 3000);
  if (!reason) return;
  reportHelperError('Direct capture ended', reason);
  if (!cap.wc.isDestroyed()) cap.wc.send('native-capture-ended', { id: cap.id, reason });
}

function stopAllNativeCaptures() {
  for (const cap of [...nativeCaptures.values()]) endNativeCapture(cap, null);
}

ipcMain.handle('stop-native-capture', (event, id) => {
  const cap = nativeCaptures.get(id);
  if (cap) endNativeCapture(cap, null);
  return true;
});

ipcMain.handle('set-native-capture-fps', (event, { id, fps } = {}) => {
  const cap = nativeCaptures.get(id);
  if (cap && cap.proc.exitCode === null) {
    try { cap.proc.stdin.write(`fps ${clampFps(fps)}\n`); } catch {}
  }
  return true;
});

ipcMain.handle('get-server-port', () => {
  return serverInstance?.port || 3030;
});

ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('open-download', (event, url) => {
  // The link comes from the signaling server; only ever hand a plain https URL to the OS
  if (typeof url !== 'string' || !/^https:\/\/[^\s]+$/.test(url)) return false;
  shell.openExternal(url);
  return true;
});

// ======== In-app update ========
// The installer is attached to the GitHub release. The signaling server publishes its version, size and
// SHA-512; nothing runs unless the downloaded file matches that hash exactly.
let downloadedUpdate = null;
let updateDownload = null;
let installerLaunched = false;
// FS_UPDATE_TEST=1 (dev only) lets a dev run install what its SIGNAL_SERVER offers, kept in FS_UPDATE_DIR: the
// update test serves a stand-in installer that only writes down how it was started (tests/e2e-update.js)
const updateTest = isDev && process.env.FS_UPDATE_TEST === '1';
const canInstallUpdates = process.platform === 'win32' && (!isDev || updateTest);
const updateDir = () => (updateTest && process.env.FS_UPDATE_DIR) || path.join(app.getPath('temp'), 'FrogShare-update');
const installerFile = (version) => path.join(updateDir(), `FrogShare-Setup-${version}.exe`);
// --updated is what the installer expects from an update: the running app gets to close by itself, with no
// "FrogShare is open" question, and the shortcuts stay as they are. --force-run opens the new version after.
const UPDATE_ARGS = ['--updated', '/S'];
const UPDATE_REOPEN_ARGS = [...UPDATE_ARGS, '--force-run'];
// A download that stops moving for this long gives up
const DOWNLOAD_STALL_MS = 30000;
// Some PCs never let the downloaded installer start: an antivirus, or Windows' own app control, refusing an
// unsigned program from the temp folder ("spawn UNKNOWN", seen from 1.4.4, 1.6.1 and 1.7.3, whose updates
// then never installed). That is remembered here, so the next launch offers the download in the browser.
const INSTALL_BLOCKED_MSG = 'o Windows ou o antivírus bloqueou o instalador';
const installBlockedFile = () => path.join(app.getPath('userData'), 'update-blocked.json');
function installBlockedFor(version) {
  try {
    const mark = JSON.parse(fs.readFileSync(installBlockedFile(), 'utf8'));
    if (mark?.version === version) return true;
    fs.rmSync(installBlockedFile(), { force: true });
  } catch {}
  return false;
}

function versionOlder(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

// Big Drive files come back as a "can't scan this file for viruses" page; its form leads to the file.
// Accepting the warning up front (confirm=t) answers in ~2s; the form's own link took ~16s (measured).
async function fetchDriveFile(url, signal) {
  const direct = new URL(url);
  if (direct.hostname === 'drive.usercontent.google.com') direct.searchParams.set('confirm', 't');
  let res = await fetch(direct, { signal });
  if ((res.headers.get('content-type') || '').includes('text/html')) {
    const html = await res.text();
    const action = html.match(/<form[^>]*action="([^"]+)"/);
    if (!action) throw new Error('o Drive não liberou o arquivo');
    const next = new URL(action[1].replace(/&amp;/g, '&'));
    if (next.protocol !== 'https:' || !/(^|\.)(google|googleusercontent)\.com$/.test(next.hostname)) {
      throw new Error('link de download inesperado');
    }
    for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
      next.searchParams.set(m[1], m[2]);
    }
    res = await fetch(next, { signal });
  }
  if (!res.ok || !res.body) throw new Error(`o Drive respondeu ${res.status}`);
  return res;
}

function sendUpdateProgress(progress) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-progress', progress);
  if (splashState.step === 'downloading') splashStatus({ ...splashState, ...progress });
}

async function hashFile(file) {
  const hash = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

// latest: what the splash already got from the server; otherwise it's asked now
async function downloadUpdate(latest) {
  latest = latest || await (await fetch(`${SIGNAL_SERVER}/api/app-version`)).json();
  if (!latest.version || !versionOlder(app.getVersion(), latest.version)) throw new Error('já está na versão mais recente');
  if (!latest.sha512 || !latest.size) throw new Error('essa versão ainda não tem verificação publicada');

  if (!/^\d+\.\d+\.\d+$/.test(latest.version)) throw new Error('versão publicada inválida');
  const file = installerFile(latest.version);
  fs.mkdirSync(updateDir(), { recursive: true });

  // A finished download from an earlier attempt is reused if it still checks out
  if (fs.existsSync(file) && fs.statSync(file).size === latest.size && await hashFile(file) === latest.sha512) {
    return rememberReadyUpdate(latest, file);
  }

  // A download that stops moving (a connection gone quiet) gives up instead of waiting forever
  const stall = new AbortController();
  let stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
  const stalledOr = (err) => (stall.signal.aborted ? new Error('o download parou') : err);
  let res;
  try {
    res = await fetchDriveFile(latest.url, stall.signal);
  } catch (err) {
    clearTimeout(stallTimer);
    throw stalledOr(err);
  }
  const hash = crypto.createHash('sha512');
  const out = fs.createWriteStream(file);
  let received = 0;
  let lastSent = 0;
  try {
    for await (const chunk of res.body) {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
      hash.update(chunk);
      received += chunk.length;
      if (received > latest.size) throw new Error('o arquivo do Drive é maior que o esperado');
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      if (Date.now() - lastSent > 200) {
        lastSent = Date.now();
        sendUpdateProgress({ received, total: latest.size });
      }
    }
    await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    fs.rmSync(file, { force: true });
    throw stalledOr(err);
  } finally {
    clearTimeout(stallTimer);
  }
  sendUpdateProgress({ received, total: latest.size });

  if (received !== latest.size || hash.digest('base64') !== latest.sha512) {
    fs.rmSync(file, { force: true });
    throw new Error('o arquivo baixado não confere com a versão publicada');
  }
  return rememberReadyUpdate(latest, file);
}

// The next launch installs it on the splash, before the app opens (updateBeforeOpening), checking the hash again
function rememberReadyUpdate(latest, file) {
  try { fs.writeFileSync(updateReadyFile(), JSON.stringify({ version: latest.version, size: latest.size, sha512: latest.sha512 })); } catch {}
  return { version: latest.version, file };
}

ipcMain.handle('download-update', async () => {
  // The published installer is the Windows NSIS build; Macs update through the .dmg in the browser
  if (process.platform !== 'win32') return { ok: false, error: 'só no Windows' };
  try {
    // A second click while downloading joins the same download
    updateDownload = updateDownload || downloadUpdate();
    downloadedUpdate = await updateDownload;
    // Closing the app still tries the silent install; the banner points to the browser meanwhile
    if (installBlockedFor(downloadedUpdate.version)) return { ok: false, error: INSTALL_BLOCKED_MSG, version: downloadedUpdate.version };
    return { ok: true, version: downloadedUpdate.version };
  } catch (err) {
    reportMainError('Update download failed: ' + err.message, err.stack);
    return { ok: false, error: err.message };
  } finally {
    updateDownload = null;
  }
});

// The banner's "Reiniciar agora". The app never restarts by itself while open: a downloaded update goes in
// when it's closed, or on the splash at the next launch.
ipcMain.handle('install-update', async () => {
  if (!downloadedUpdate) return { ok: false, error: 'nenhuma atualização baixada' };
  if (!canInstallUpdates) return { ok: false, error: 'só dá para instalar pelo app instalado' };
  if (streamStatus.streaming) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['Instalar agora', 'Depois'],
      defaultId: 1,
      cancelId: 1,
      title: 'Atualizar o FrogShare',
      message: 'Você está transmitindo.',
      detail: 'Instalar agora encerra a transmissão. O app fecha e abre de novo já atualizado.'
    });
    if (response !== 0) return { ok: false, cancelled: true };
  }
  if (!(await launchInstaller(UPDATE_REOPEN_ARGS))) return { ok: false, error: INSTALL_BLOCKED_MSG };
  notifyUpdating(downloadedUpdate.version);
  setTimeout(() => app.quit(), 300);
  return { ok: true };
});

// Resolves whether the installer started. Windows refuses some launches right away (spawn throws
// "UNKNOWN") and others a moment later (an 'error' event): both used to escape, the first leaving the
// "Reiniciar agora" button stuck and the second as an uncaught exception.
function launchInstaller(args) {
  if (installerLaunched) return Promise.resolve(true);
  installerLaunched = true;
  const { version, file } = downloadedUpdate;
  return new Promise((resolve) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      installerLaunched = false;
      try { fs.writeFileSync(installBlockedFile(), JSON.stringify({ version, at: Date.now() })); } catch {}
      reportMainError('Update installer blocked: ' + err.message, err.stack, { version });
      resolve(false);
    };
    let child;
    try {
      child = spawn(file, args, { detached: true, stdio: 'ignore' });
    } catch (err) {
      fail(err);
      return;
    }
    // Unref at once, as before, so quitting never waits on the installer; Node still delivers 'spawn' or
    // 'error' on the next tick
    child.unref();
    child.on('error', fail);
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      try { fs.rmSync(installBlockedFile(), { force: true }); } catch {}
      resolve(true);
    });
  });
}

// A downloaded update installs itself when the app is closed, so nobody has to click anything.
// No --force-run here: the person chose to close the app, so it stays closed until reopened.
app.on('will-quit', () => {
  if (downloadedUpdate && canInstallUpdates) launchInstaller(UPDATE_ARGS);
});

// ======== Update on launch ========
// Like Discord: a splash looks for a new version before the app opens. One downloaded earlier and not
// installed on close (Windows shutting down, say) goes in at once; otherwise the server is asked, briefly,
// and a new version is downloaded on the splash and installed. The installer opens the new version by
// itself a few seconds later. Two automatic tries per version: if the app still comes back on the old one,
// it opens and the banner's button is left. Only the installed Windows app: macOS updates are a browser
// download, and an invite link opens the app at once (the update goes in on close or at the next launch).
const updateReadyFile = () => path.join(app.getPath('userData'), 'update-ready.json');
const updateTriesFile = () => path.join(app.getPath('userData'), 'update-tries.json');
const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function autoInstallTries(version) {
  const tries = readJsonFile(updateTriesFile());
  return tries?.version === version ? tries.count || 0 : 0;
}
function countAutoInstallTry(version) {
  try { fs.writeFileSync(updateTriesFile(), JSON.stringify({ version, count: autoInstallTries(version) + 1 })); } catch {}
}

// Already on that version (or a newer one): its installer and notes only take up space
function forgetAppliedUpdates() {
  const ready = readJsonFile(updateReadyFile());
  if (ready && !versionOlder(app.getVersion(), ready.version)) {
    for (const file of [updateReadyFile(), updateTriesFile()]) fs.rmSync(file, { force: true });
  }
  try {
    for (const name of fs.readdirSync(updateDir())) {
      const version = name.match(/^FrogShare-Setup-(\d+\.\d+\.\d+)\.exe$/)?.[1];
      if (version && !versionOlder(app.getVersion(), version)) fs.rmSync(path.join(updateDir(), name), { force: true });
    }
  } catch {}
}

// The server is asked for this long at most: one waking up on Render's free plan takes up to a minute, and
// then the app opens and asks again in the background
const UPDATE_CHECK_MS = 5000;
// A download still going after this offers to open the app meanwhile
const SPLASH_SKIP_AFTER_MS = 10000;
let splash = null;
let splashState = { step: 'checking' };
let skipSplashDownload = null;
let splashSeq = 0;
let appQuitting = false;
app.on('before-quit', () => { appQuitting = true; });

function showSplash() {
  splash = new BrowserWindow({
    width: 300,
    height: 320,
    title: 'FrogShare',
    icon: APP_ICON,
    // The page draws its rounded card; the corners around it stay clear
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'splash-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  splash.loadURL(`http://127.0.0.1:${serverInstance.port}/splash.html`);
  splash.once('ready-to-show', () => { if (splash && !splash.isDestroyed() && !runHidden) splash.show(); });
  splash.on('closed', () => { splash = null; });
}

// step: checking, downloading (version, received, total, canSkip), installing (version) or opening
function splashStatus(state) {
  // seq: the page keeps the newest, whichever of its first question and these messages lands last
  splashState = { ...state, seq: ++splashSeq };
  if (splash && !splash.isDestroyed()) splash.webContents.send('splash-status', splashState);
}

function closeSplash() {
  if (splash && !splash.isDestroyed()) splash.destroy();
  splash = null;
}

ipcMain.handle('splash-status', () => splashState);
ipcMain.on('splash-skip', (event) => {
  if (splash && event.sender === splash.webContents) skipSplashDownload?.();
});

// Resolves true when this launch ends here: the installer took over, or the splash was closed
async function updateBeforeOpening() {
  if (!canInstallUpdates) return false;
  forgetAppliedUpdates();
  // Opened from a group invite: that comes first; the update goes in on close or at the next launch
  if (pendingInvite) return false;
  showSplash();
  splashStatus({ step: 'checking' });
  const ready = readJsonFile(updateReadyFile());
  // Two automatic tries already, or Windows blocked the installer: that one is left to the banner's button,
  // and the server may have a newer one by now
  if (ready && /^\d+\.\d+\.\d+$/.test(ready.version || '') && versionOlder(app.getVersion(), ready.version)
    && !installBlockedFor(ready.version) && autoInstallTries(ready.version) < 2) {
    const update = await checkedInstaller(ready);
    if (update) return installAtLaunch(update);
  }
  const latest = await fetchLatest();
  if (appQuitting) return true;
  if (!latest || installBlockedFor(latest.version) || autoInstallTries(latest.version) >= 2) return false;
  const update = await downloadOnSplash(latest);
  if (appQuitting) return true;
  return update ? installAtLaunch(update) : false;
}

// The installer downloaded earlier, if it's still the file that was checked
async function checkedInstaller(ready) {
  const file = installerFile(ready.version);
  try {
    if (fs.statSync(file).size !== ready.size || await hashFile(file) !== ready.sha512) throw new Error('changed');
    return { version: ready.version, file };
  } catch {
    // Gone (a disk cleanup) or no longer the file that was checked: it gets downloaded again
    for (const f of [updateReadyFile(), file]) fs.rmSync(f, { force: true });
    return null;
  }
}

// The version the server offers, if it's newer and has the hash to check it against
async function fetchLatest() {
  try {
    const res = await fetch(`${SIGNAL_SERVER}/api/app-version`, { signal: AbortSignal.timeout(UPDATE_CHECK_MS) });
    const latest = await res.json();
    const newer = /^\d+\.\d+\.\d+$/.test(latest.version || '') && versionOlder(app.getVersion(), latest.version);
    return newer && latest.url && latest.size && latest.sha512 ? latest : null;
  } catch {
    return null;
  }
}

// The download shows on the splash. One still going after a while offers "Abrir e atualizar depois": the
// app opens and the download carries on (the banner joins it), to install on close or at the next launch.
function downloadOnSplash(latest) {
  return new Promise((resolve) => {
    let skipTimer = null;
    const finish = (update) => {
      clearTimeout(skipTimer);
      skipSplashDownload = null;
      resolve(update);
    };
    splashStatus({ step: 'downloading', version: latest.version, received: 0, total: latest.size });
    skipTimer = setTimeout(() => splashStatus({ ...splashState, canSkip: true }), SPLASH_SKIP_AFTER_MS);
    skipSplashDownload = () => finish(null);
    updateDownload = downloadUpdate(latest);
    updateDownload.then(
      (update) => { downloadedUpdate = update; finish(update); },
      (err) => { reportMainError('Update download failed: ' + err.message, err.stack, { on: 'splash' }); finish(null); }
    ).finally(() => { updateDownload = null; });
  });
}

// Resolves true when the installer started and this launch ends here
async function installAtLaunch(update) {
  countAutoInstallTry(update.version);
  downloadedUpdate = update;
  splashStatus({ step: 'installing', version: update.version });
  if (!(await launchInstaller(UPDATE_REOPEN_ARGS))) return false;
  notifyUpdating(update.version);
  setTimeout(() => app.quit(), 500);
  return true;
}

// Between this app closing and the new one opening nothing is on screen, so Windows says what's going on.
// Not in development runs: the toast, and its sound, would come up during the tests.
function notifyUpdating(version) {
  if (isDev || !Notification.isSupported()) return;
  try {
    new Notification({ title: 'Atualizando o FrogShare', body: `Instalando a versão ${version}. Ele abre de novo sozinho em alguns segundos.` }).show();
  } catch {}
}

// A system notification reaches the host while a game has the screen, without taking focus
ipcMain.handle('notify', (event, { title, body } = {}) => {
  if (!Notification.isSupported()) return false;
  new Notification({ title: String(title || 'FrogShare').slice(0, 80), body: String(body || '').slice(0, 300) }).show();
  return true;
});

ipcMain.handle('get-signal-server', () => {
  return process.env.SIGNAL_SERVER || 'https://frogshare.onrender.com';
});
