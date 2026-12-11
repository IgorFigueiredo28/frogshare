const { contextBridge, ipcRenderer, sharedTexture } = require('electron');

// Direct screen capture: each frame arrives here as a shared GPU texture (see main.js). The page gets it
// as a VideoFrame; the texture goes back to the helper once the page says the frame was drawn or dropped,
// or after 3 s whatever happens (a page that stopped answering mustn't keep all six).
let nativeFrameHandler = null;
if (sharedTexture?.setSharedTextureReceiver) {
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: imported }, id) => {
    let frame = null;
    try {
      frame = imported.getVideoFrame();
      if (!nativeFrameHandler) return;
      let timer;
      await Promise.race([
        Promise.resolve(nativeFrameHandler(id, frame)).catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, 3000); })
      ]);
      clearTimeout(timer);
    } catch {
      // A frame that can't be read is skipped
    } finally {
      // The page's copy was moved to its worker and closed there; this one only goes if still open
      try { frame?.close(); } catch {}
      imported.release();
    }
  });
}

contextBridge.exposeInMainWorld('electronAPI', {
  getSources: () => ipcRenderer.invoke('get-sources'),
  setCaptureSource: (sourceId) => ipcRenderer.invoke('set-capture-source', sourceId),
  listAudioSessions: () => ipcRenderer.invoke('list-audio-sessions'),
  startAudioCapture: (pidOrMode) => ipcRenderer.invoke('start-audio-capture', pidOrMode),
  stopAudioCapture: () => ipcRenderer.invoke('stop-audio-capture'),
  getServerPort: () => ipcRenderer.invoke('get-server-port'),
  getSignalServer: () => ipcRenderer.invoke('get-signal-server'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  setStreamStatus: (status) => ipcRenderer.invoke('set-stream-status', status),
  getOverlayEnabled: () => ipcRenderer.invoke('get-overlay-enabled'),
  setOverlayEnabled: (enabled) => ipcRenderer.invoke('set-overlay-enabled', enabled),
  overlayOpenApp: () => ipcRenderer.invoke('overlay-open-app'),
  overlayHide: () => ipcRenderer.invoke('overlay-hide'),
  overlayExpand: () => ipcRenderer.invoke('overlay-expand'),
  overlayDrag: (dx, dy) => ipcRenderer.send('overlay-drag', { dx, dy }),
  overlayDragEnd: () => ipcRenderer.invoke('overlay-drag-end'),
  onOverlayCompact: (callback) => {
    ipcRenderer.on('overlay-compact', (_, state) => callback(state));
  },
  onOverlayStatus: (callback) => {
    ipcRenderer.on('overlay-status', (_, status) => callback(status));
  },
  openDownload: (url) => ipcRenderer.invoke('open-download', url),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onUpdateProgress: (callback) => {
    ipcRenderer.on('update-progress', (_, progress) => callback(progress));
  },
  setStreamingPriority: (on) => ipcRenderer.invoke('set-streaming-priority', on),
  getPermissions: () => ipcRenderer.invoke('get-permissions'),
  requestPermission: (kind) => ipcRenderer.invoke('request-permission', kind),
  relaunchApp: () => ipcRenderer.invoke('relaunch-app'),
  getPlatform: () => ipcRenderer.invoke('get-platform'),
  takeGroupInvite: () => ipcRenderer.invoke('take-group-invite'),
  findAppRoot: (exeName) => ipcRenderer.invoke('find-app-root', exeName),
  findWindowRoot: (title) => ipcRenderer.invoke('find-window-root', title),
  getFastCapture: () => ipcRenderer.invoke('get-fast-capture'),
  getAppHealth: () => ipcRenderer.invoke('get-app-health'),
  setFastCapture: (on, relaunch) => ipcRenderer.invoke('set-fast-capture', { on, relaunch }),
  getNativeCapture: () => ipcRenderer.invoke('get-native-capture'),
  startNativeCapture: (options) => ipcRenderer.invoke('start-native-capture', options),
  stopNativeCapture: (id) => ipcRenderer.invoke('stop-native-capture', id),
  setNativeCaptureFps: (id, fps) => ipcRenderer.invoke('set-native-capture-fps', { id, fps }),
  // callback(id, frame) returns a promise that settles once the frame was drawn or dropped
  onNativeFrame: (callback) => { nativeFrameHandler = callback; },
  onNativeCaptureEnded: (callback) => {
    ipcRenderer.on('native-capture-ended', (_, info) => callback(info));
  },
  onGroupInvite: (callback) => {
    ipcRenderer.on('group-invite', (_, invite) => callback(invite));
  },

  onAudioData: (callback) => {
    ipcRenderer.on('audio-data', (_, data) => callback(data));
  },
  onAudioCaptureError: (callback) => {
    ipcRenderer.on('audio-capture-error', (_, error) => callback(error));
  },
  getSourceIds: () => ipcRenderer.invoke('get-source-ids'),
  getWindowState: (sourceId) => ipcRenderer.invoke('get-window-state', sourceId),
  // While live: the window in front (the game's name on a whole screen), the quick pause shortcut, the "já volto" state
  watchForeground: (sourceId) => ipcRenderer.invoke('watch-foreground', sourceId),
  onForeground: (callback) => {
    ipcRenderer.on('foreground', (_, fg) => callback(fg));
  },
  setHotkey: (accelerator) => ipcRenderer.invoke('set-hotkey', accelerator),
  onPrivacyHotkey: (callback) => {
    ipcRenderer.on('privacy-hotkey', () => callback());
  },
  setAway: (away) => ipcRenderer.invoke('set-away', away),
  overlayEvent: (ev) => ipcRenderer.invoke('overlay-event', ev),
  onOverlayEvent: (callback) => {
    ipcRenderer.on('overlay-event', (_, ev) => callback(ev));
  },
  notify: (title, body) => ipcRenderer.invoke('notify', { title, body }),
  getWindowOwner: (sourceId) => ipcRenderer.invoke('get-window-owner', sourceId),
  onWindowMinimized: (callback) => {
    ipcRenderer.on('window-minimized', (_, minimized) => callback(minimized));
  },
  // The theme the person picked ('dark' or 'light'), or null when following the system: the window's frame matches it
  setWindowTheme: (override) => ipcRenderer.invoke('set-window-theme', override),
  onWindowFocus: (callback) => {
    ipcRenderer.on('window-focus', (_, focused) => callback(focused));
  },
  onAudioCaptureStopped: (callback) => {
    ipcRenderer.on('audio-capture-stopped', () => callback());
  },

  removeAudioListeners: () => {
    ipcRenderer.removeAllListeners('audio-data');
    ipcRenderer.removeAllListeners('audio-capture-error');
    ipcRenderer.removeAllListeners('audio-capture-stopped');
  }
});
