/* Ladybug Cloud desktop app (Windows, macOS, Linux).
 * A native shell around the live site: one window, tray icon, native notifications, unread badge,
 * remembers its size, opens outside links in the browser. All data stays on the server (the chat ledger). */
const { app, BrowserWindow, Tray, Menu, shell, nativeImage, session, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const cfg = require('./app.config.json');

const APP_URL = (process.env.LADYBUG_URL || cfg.appUrl).replace(/\/+$/, '');
const ORIGIN = new URL(APP_URL).origin;
const STATE = path.join(app.getPath('userData'), 'window.json');
let win = null, tray = null, quitting = false;

if (!app.requestSingleInstanceLock()) { app.quit(); } else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
}

const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return { width: 1360, height: 860 }; } };
const saveState = () => { try { if (win && !win.isMinimized() && !win.isMaximized()) fs.writeFileSync(STATE, JSON.stringify({ ...win.getBounds(), max: false })); } catch (e) { /* ignore */ } };

function createWindow() {
  const st = loadState();
  win = new BrowserWindow({
    ...st, minWidth: 420, minHeight: 600, backgroundColor: '#050a1a', title: cfg.name,
    icon: path.join(__dirname, 'build', 'icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const ua = win.webContents.userAgent + ' LadybugDesktop/1.0';
  win.webContents.setUserAgent(ua);
  win.loadURL(APP_URL + '/?source=desktop');
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'), { query: { u: APP_URL } });
  });
  // keep navigation inside the app; everything else opens in the default browser
  const external = (u) => { try { return new URL(u).origin !== ORIGIN; } catch (e) { return true; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (external(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (external(url) && !url.startsWith('file:')) { e.preventDefault(); shell.openExternal(url); } });
  // unread count "(3) ..." in the page title becomes the dock / taskbar badge
  win.webContents.on('page-title-updated', (e, title) => {
    const m = /^\((\d+)\+?\)/.exec(title);
    const n = m ? Number(m[1]) : 0;
    try { app.setBadgeCount(n); } catch (err) { /* unsupported */ }
    if (tray) tray.setToolTip(n ? `${cfg.name} (${n} unread)` : cfg.name);
    if (process.platform === 'win32' && win) win.setOverlayIcon(null, '');
  });
  win.on('resize', saveState); win.on('move', saveState);
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } }); // keep running in the tray so messages still arrive
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: 18, height: 18 });
  tray = new Tray(img);
  tray.setToolTip(cfg.name);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Ladybug Cloud', click: () => { win.show(); win.focus(); } },
    { label: 'Reload', click: () => win.reload() },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => { win.isVisible() ? win.focus() : win.show(); });
}

app.whenReady().then(() => {
  // notifications are the point of this app; microphone/camera only for the site itself
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(['notifications', 'media', 'clipboard-sanitized-write', 'fullscreen'].includes(permission) && wc.getURL().startsWith(ORIGIN)));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]));
  createWindow(); createTray();
  app.on('activate', () => { if (win) win.show(); });
});
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* stay in the tray */ });
