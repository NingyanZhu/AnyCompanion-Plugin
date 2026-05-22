const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('companionBridge', {
  onSetMode: (cb) => ipcRenderer.on('set-mode', (_e, data) => cb(data)),
  dragMove: (delta) => ipcRenderer.send('drag-move', delta),
  longPressHide: () => ipcRenderer.send('long-press-hide'),
});
