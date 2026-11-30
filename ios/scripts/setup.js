// Writes capacitor.config.json from APP_URL so the same repo builds for any deployment.
const fs = require('fs');
const url = (process.env.APP_URL || '').replace(/\/+$/, '');
if (!/^https:\/\//.test(url)) { console.error('Set APP_URL to your https site address, e.g. APP_URL=https://yoursite.onrender.com'); process.exit(1); }
const host = new URL(url).host;
fs.writeFileSync(__dirname + '/../capacitor.config.json', JSON.stringify({
  appId: 'cloud.ladybug.app', appName: 'Ladybug Cloud', webDir: 'www',
  server: { url: url + '/?source=ios', cleartext: false, allowNavigation: [host] },
  ios: { contentInset: 'always', backgroundColor: '#050a1a', limitsNavigationsToAppBoundDomains: false, overrideUserAgent: 'LadybugIOS/1.0 Mobile Safari' },
  plugins: { LocalNotifications: { smallIcon: 'ic_stat', iconColor: '#2f6bff' } },
}, null, 2));
console.log('capacitor.config.json written for', url);
