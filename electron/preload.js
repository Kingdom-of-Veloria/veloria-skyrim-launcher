const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('veloria', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  getSession: () => ipcRenderer.invoke('session:get'),
  saveSession: (token, remember) => ipcRenderer.invoke('session:save', { token, remember }),
  clearSession: () => ipcRenderer.invoke('session:clear'),
  requestApi: (request) => ipcRenderer.invoke('api:request', request),
  pickSkyrim: () => ipcRenderer.invoke('skyrim:pick'),
  launchSkyrim: () => ipcRenderer.invoke('skyrim:launch')
});
