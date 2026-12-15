const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('askarDesktop', {
  isDesktopApp: true,
  openCustomerDisplay: () => ipcRenderer.invoke('askar:open-customer-display'),
  checkForUpdates: () => ipcRenderer.invoke('askar:check-updates'),
  restartApp: () => ipcRenderer.invoke('askar:restart-app'),
  getAppInfo: () => ipcRenderer.invoke('askar:get-app-info'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('askar:set-auto-launch', Boolean(enabled))
});
