// Tiny, safe bridge: lets the site know it runs inside the desktop app.
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('LadybugDesktop', { platform: process.platform, version: '1.0.0' });
