// Registers the service worker, offers an "Install app" button, and prompts when a new
// version of the app shell is available so the installed app always has every feature.
(function () {
  var isStandalone = function () {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: window-controls-overlay)').matches ||
      window.navigator.standalone === true
    );
  };

  function toast(msg, actionLabel, onAction) {
    var el = document.createElement('div');
    el.className = 'pwa-toast';
    el.setAttribute('role', 'status');
    var span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    if (actionLabel) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = actionLabel;
      b.onclick = function () {
        el.remove();
        onAction();
      };
      el.appendChild(b);
    }
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'pwa-toast-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.textContent = '\u00d7';
    x.onclick = function () {
      el.remove();
    };
    el.appendChild(x);
    document.body.appendChild(el);
    if (!actionLabel) setTimeout(function () { el.remove(); }, 6000);
    return el;
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker
        .register('/sw.js', { updateViaCache: 'none' })
        .then(function (reg) {
          // If a worker is already waiting, a newer shell is ready.
          if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg);

          reg.addEventListener('updatefound', function () {
            var sw = reg.installing;
            if (!sw) return;
            sw.addEventListener('statechange', function () {
              if (sw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(reg);
            });
          });

          // Check for a new build when the app regains focus (installed apps rarely reload).
          document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') reg.update().catch(function () {});
          });
        })
        .catch(function () {});

      navigator.serviceWorker.addEventListener('controllerchange', function () {
        // A new worker took over: reload once so every module comes from the new cache.
        if (window.__lbSwReloading) return;
        window.__lbSwReloading = true;
        location.reload();
      });
    });
  }

  // Android app: tell users inside the app when a newer build is on the site.
  (function androidUpdateCheck() {
    var m = /LadybugCloudApp\/([\d.]+)/.exec(navigator.userAgent);
    if (!m) return;
    var cmp = function (a, b) {
      a = a.split('.').map(Number); b = b.split('.').map(Number);
      for (var i = 0; i < Math.max(a.length, b.length); i++) {
        var d = (a[i] || 0) - (b[i] || 0);
        if (d) return d;
      }
      return 0;
    };
    window.addEventListener('load', function () {
      setTimeout(function () {
        fetch('/downloads/version.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (v) {
          if (!v || cmp(v.versionName, m[1]) <= 0) return;
          var key = 'lb_apk_seen_' + v.versionName;
          try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch (e) {}
          toast('Ladybug Cloud app ' + v.versionName + ' is available.', 'Update', function () { location.href = v.file || '/download/android'; });
        }).catch(function () {});
      }, 4000);
    });
  })();

  function offerUpdate(reg) {
    if (window.__lbUpdateShown) return;
    window.__lbUpdateShown = true;
    toast('A new version of Ladybug Cloud is ready.', 'Reload', function () {
      if (reg.waiting) reg.waiting.postMessage('skip-waiting');
      else location.reload();
    });
  }

  // Also catch up when a browser tab or the installed app comes back to the foreground.
  var hiddenAt = 0;
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 15000 && window.__lbResume) { try { window.__lbResume(); } catch (e) {} }
  });

  var deferred = null;
  var btn = null;

  var inNativeApp = /LadybugCloudApp/.test(navigator.userAgent);
  var onAndroid = /Android/i.test(navigator.userAgent);

  function makeButton() {
    // Never offer the web install inside the Android app; on Android browsers offer the real app instead.
    if (btn || isStandalone() || inNativeApp) return;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pwa-install';
    if (onAndroid) {
      btn.textContent = '\ud83e\udd16 Get the Android app';
      btn.setAttribute('aria-label', 'Download the Ladybug Cloud Android app');
      btn.onclick = function () { location.href = '/download/android'; };
      document.body.appendChild(btn);
      return;
    }
    btn.textContent = '\ud83d\udcf2 Install app';
    btn.setAttribute('aria-label', 'Install Ladybug Cloud as an app');
    btn.onclick = function () {
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.finally(function () {
        deferred = null;
        if (btn) btn.remove();
        btn = null;
      });
    };
    document.body.appendChild(btn);
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    if (inNativeApp) return;
    deferred = e;
    makeButton();
  });
  window.addEventListener('appinstalled', function () {
    if (btn) btn.remove();
    btn = null;
    deferred = null;
  });
})();
