const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  shell,
  nativeImage,
  dialog
} = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch {}

let mainWindow = null;
let customerWindow = null;
let tray = null;
let serverProc = null;
let isQuitting = false;
let activePort = 3000;
let activeDataDir = '';

function resolveDataDirectory() {
  if (!app.isPackaged) {
    const devDir = path.resolve(__dirname, '../.desktop-sandbox-data');
    fs.mkdirSync(devDir, { recursive: true });
    return devDir;
  }
  const programDataBase = process.env.ProgramData || 'C:\\ProgramData';
  const sharedCandidate = path.join(programDataBase, 'AskarPOS');
  try {
    fs.mkdirSync(sharedCandidate, { recursive: true });
    const probe = path.join(sharedCandidate, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return sharedCandidate;
  } catch {
    const userCandidate = path.join(app.getPath('userData'), 'AskarPOSData');
    fs.mkdirSync(userCandidate, { recursive: true });
    return userCandidate;
  }
}

function resolveRuntimeRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'pos-mvp');
  }
  return path.resolve(__dirname, '../pos-mvp');
}

function findAvailablePort(startPort = 3000) {
  return new Promise((resolve) => {
    const tryPort = (port) => {
      const tester = net.createServer();
      tester.once('error', () => {
        tryPort(port + 1);
      });
      tester.once('listening', () => {
        tester.close(() => resolve(port));
      });
      tester.listen(port, '127.0.0.1');
    };
    tryPort(startPort);
  });
}

function probeHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/health', timeout: 1500 },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 500);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForEngineReady(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(port)) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

function startEmbeddedEngine(port, dataDir) {
  const runtimeRoot = resolveRuntimeRoot();
  const serverEntry = path.join(runtimeRoot, 'server.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Bundled POS runtime missing at ${serverEntry}`);
  }

  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ASKAR_DESKTOP_APP: '1',
    ASKAR_DATA_PATH: dataDir,
    PORT: String(port),
    HOST: process.env.ASKAR_DESKTOP_BIND_HOST || '0.0.0.0'
  };

  serverProc = spawn(process.execPath, [serverEntry], {
    cwd: runtimeRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  const logFile = path.join(dataDir, 'desktop-engine.log');
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  serverProc.stdout?.pipe(logStream);
  serverProc.stderr?.pipe(logStream);

  serverProc.on('exit', (code) => {
    serverProc = null;
    if (!isQuitting) {
      setTimeout(() => {
        if (!isQuitting && !serverProc) {
          startEmbeddedEngine(activePort, activeDataDir);
        }
      }, 2000);
    } else if (code !== 0) {
      logStream.end();
    }
  });
}

function createMainWindow(port) {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(1440, width),
    height: Math.min(900, height),
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b090a',
    title: 'Askar POS — All-in-One Retail Suite',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}/`);

  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function openCustomerDisplayWindow() {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const external = displays.find((d) => d.id !== primary.id) || null;

  if (customerWindow && !customerWindow.isDestroyed()) {
    customerWindow.focus();
    return { ok: true, monitorCount: displays.length };
  }

  const bounds = external
    ? external.bounds
    : { x: 80, y: 80, width: 960, height: 600 };

  customerWindow = new BrowserWindow({
    ...bounds,
    fullscreen: Boolean(external),
    autoHideMenuBar: true,
    backgroundColor: '#0b090a',
    title: 'Askar Customer Display',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  customerWindow.loadURL(`http://127.0.0.1:${activePort}/?view=customer-display`);
  customerWindow.on('closed', () => {
    customerWindow = null;
  });

  return { ok: true, monitorCount: displays.length };
}

function createTray() {
  // Simple 16x16 empty transparent fallback image if custom PNG asset isn't present yet
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Askar One POS & Store Engine');

  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Askar POS',
      click: () => {
        if (!mainWindow) createMainWindow(activePort);
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: 'Open Customer HDMI Display',
      click: () => openCustomerDisplayWindow()
    },
    {
      label: 'Open Store Data Folder',
      click: () => shell.openPath(activeDataDir)
    },
    { type: 'separator' },
    {
      label: 'Restart Store Engine',
      click: async () => {
        if (serverProc) {
          serverProc.kill();
          serverProc = null;
        }
        startEmbeddedEngine(activePort, activeDataDir);
        await waitForEngineReady(activePort, 15000);
        mainWindow?.reload();
      }
    },
    {
      label: 'Quit Askar POS',
      click: () => {
        isQuitting = true;
        if (serverProc) serverProc.kill();
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function registerIpcHandlers() {
  ipcMain.handle('askar:open-customer-display', () => openCustomerDisplayWindow());

  ipcMain.handle('askar:get-app-info', () => {
    const login = app.getLoginItemSettings();
    return {
      version: app.getVersion(),
      dataDir: activeDataDir,
      autoLaunch: Boolean(login.openAtLogin)
    };
  });

  ipcMain.handle('askar:set-auto-launch', (_evt, enabled) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return { ok: true, enabled: Boolean(enabled) };
  });

  ipcMain.handle('askar:restart-app', () => {
    isQuitting = true;
    if (serverProc) serverProc.kill();
    app.relaunch();
    app.exit(0);
  });

  ipcMain.handle('askar:check-updates', async () => {
    try {
      const statusRes = await new Promise((resolve) => {
        http
          .get(`http://127.0.0.1:${activePort}/api/setup/devices-status`, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => {
              try { resolve(JSON.parse(body)); } catch { resolve(null); }
            });
          })
          .on('error', () => resolve(null));
      });

      if (statusRes?.rolloutRing === 'RING_3_PINNED_FLAGSHIP') {
        return { ok: true, message: 'Store #1 Pinned Flagship: updates apply manually off-hours only.' };
      }

      if (autoUpdater && app.isPackaged) {
        const result = await autoUpdater.checkForUpdatesAndNotify().catch(() => null);
        return {
          ok: true,
          message: result?.updateInfo?.version
            ? `Release channel checked (latest: v${result.updateInfo.version})`
            : 'Checked desktop release channel.'
        };
      }

      return {
        ok: true,
        message: statusRes?.updateInfo?.updateAvailable
          ? `Update v${statusRes.updateInfo.targetVersion} available on ${statusRes.rolloutRing}`
          : `Up to date (v${statusRes?.updateInfo?.currentVersion || app.getVersion()})`
      };
    } catch (err) {
      return { ok: false, message: err?.message || 'Update check failed' };
    }
  });
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    activeDataDir = resolveDataDirectory();
    const preferredPort = Number(process.env.ASKAR_DESKTOP_PORT || 3000);
    activePort = await findAvailablePort(preferredPort);

    try {
      startEmbeddedEngine(activePort, activeDataDir);
      const ready = await waitForEngineReady(activePort, 25000);
      if (!ready) {
        dialog.showErrorBox(
          'Askar Engine Timeout',
          `Local POS engine did not respond on port ${activePort}. Check logs at ${path.join(activeDataDir, 'desktop-engine.log')}.`
        );
      }
      registerIpcHandlers();
      createMainWindow(activePort);
      createTray();
    } catch (err) {
      dialog.showErrorBox('Askar POS Startup Error', err?.message || String(err));
      app.quit();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (serverProc) {
      serverProc.kill();
      serverProc = null;
    }
  });
}
