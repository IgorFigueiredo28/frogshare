const { contextBridge, ipcRenderer } = require('electron');

// The splash only shows what the app is doing before it opens (src/main.js, updateBeforeOpening) and can
// ask to open without waiting for a long download
contextBridge.exposeInMainWorld('splash', {
  current: () => ipcRenderer.invoke('splash-status'),
  onStatus: (callback) => {
    ipcRenderer.on('splash-status', (_, status) => callback(status));
  },
  skip: () => ipcRenderer.send('splash-skip')
});
