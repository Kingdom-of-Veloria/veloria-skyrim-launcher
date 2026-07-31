const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

let mainWindow;
let transientToken = null;
const defaultApiBaseUrl = 'https://api.kingdomsofveloria.com';
const allowedApiPaths = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/me',
  '/launcher/news',
  '/server/status'
]);

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
const sessionPath = () => path.join(app.getPath('userData'), 'session.bin');

async function readSettings() {
  try {
    const stored = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
    return {
      apiBaseUrl: String(stored.apiBaseUrl || defaultApiBaseUrl),
      skyrimExecutable: String(stored.skyrimExecutable || '')
    };
  } catch {
    return { apiBaseUrl: defaultApiBaseUrl, skyrimExecutable: '' };
  }
}

function validateApiBaseUrl(value) {
  const url = new URL(String(value || defaultApiBaseUrl));
  const isLocal = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !isLocal) throw new Error('Remote APIs must use HTTPS.');
  return url.origin;
}

async function apiRequest({ baseUrl, path: requestPath, method = 'GET', body, token }) {
  if (!allowedApiPaths.has(requestPath)) throw new Error('That API path is not allowed.');
  if (!['GET', 'POST'].includes(method)) throw new Error('That API method is not allowed.');

  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${validateApiBaseUrl(baseUrl)}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const responseBody = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body: responseBody };
}

async function writeSettings(settings) {
  const safeSettings = {
    apiBaseUrl: String(settings.apiBaseUrl || '').trim().replace(/\/$/, ''),
    skyrimExecutable: String(settings.skyrimExecutable || '')
  };
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(settingsPath(), JSON.stringify(safeSettings, null, 2), 'utf8');
  return safeSettings;
}

async function saveSession(token, remember) {
  transientToken = token || null;
  if (!remember) {
    await fs.rm(sessionPath(), { force: true });
    return;
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure credential storage is unavailable on this computer.');
  }
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(sessionPath(), safeStorage.encryptString(token));
}

async function loadSession() {
  if (transientToken) return transientToken;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    transientToken = safeStorage.decryptString(await fs.readFile(sessionPath()));
    return transientToken;
  } catch {
    return null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 940,
    minHeight: 640,
    backgroundColor: '#0d1117',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
}

app.whenReady().then(() => {
  ipcMain.handle('settings:get', readSettings);
  ipcMain.handle('settings:save', (_event, settings) => writeSettings(settings));
  ipcMain.handle('session:get', loadSession);
  ipcMain.handle('session:save', (_event, { token, remember }) => saveSession(token, remember));
  ipcMain.handle('session:clear', async () => {
    transientToken = null;
    await fs.rm(sessionPath(), { force: true });
  });
  ipcMain.handle('api:request', (_event, request) => apiRequest(request));
  ipcMain.handle('skyrim:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Skyrim executable',
      properties: ['openFile'],
      filters: [{ name: 'Executable', extensions: ['exe'] }]
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('skyrim:launch', async () => {
    const token = await loadSession();
    if (!token) throw new Error('Sign in before launching Skyrim.');
    const { skyrimExecutable } = await readSettings();
    if (!skyrimExecutable || path.extname(skyrimExecutable).toLowerCase() !== '.exe') {
      throw new Error('Choose a valid Skyrim executable first.');
    }
    await fs.access(skyrimExecutable);
    const child = spawn(skyrimExecutable, [], {
      cwd: path.dirname(skyrimExecutable),
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return true;
  });
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
