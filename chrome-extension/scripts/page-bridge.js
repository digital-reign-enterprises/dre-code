// Injected into the page MAIN world on demand to buffer console output,
// uncaught errors, unhandled rejections, and failed fetch/XHR requests.
(function () {
  if (window.__drePageBridgeInstalled) return;
  window.__drePageBridgeInstalled = true;

  var MAX_LOGS = 200;
  var logs = (window.__dreBridgeLogs = window.__dreBridgeLogs || []);

  function pushLog(level, message, source) {
    logs.push({
      level: level,
      message: String(message || '').slice(0, 2000),
      source: source ? String(source).slice(0, 400) : undefined,
      ts: Date.now()
    });
    if (logs.length > MAX_LOGS) {
      logs.splice(0, logs.length - MAX_LOGS);
    }
  }

  function formatArgs(args) {
    try {
      var out = [];
      for (var i = 0; i < args.length; i++) {
        var a = args[i];
        if (a instanceof Error) {
          out.push(a.stack || a.message);
        } else if (typeof a === 'object' && a !== null) {
          try {
            out.push(JSON.stringify(a));
          } catch (_) {
            out.push(String(a));
          }
        } else {
          out.push(String(a));
        }
      }
      return out.join(' ');
    } catch (_) {
      return 'Console message';
    }
  }

  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    var orig = console[level];
    if (typeof orig !== 'function') return;
    console[level] = function () {
      pushLog(level, formatArgs(arguments));
      return orig.apply(console, arguments);
    };
  });

  window.addEventListener('error', function (e) {
    var detail = e && e.error && e.error.stack ? e.error.stack : (e && e.message) || 'Uncaught error';
    var loc = e && e.filename ? e.filename + (e.lineno ? ':' + e.lineno : '') : undefined;
    pushLog('error', detail, loc);
  });

  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    var detail = r instanceof Error ? r.stack || r.message : String(r || 'Unhandled promise rejection');
    pushLog('error', 'Unhandled rejection: ' + detail);
  });

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function () {
      var input = arguments[0];
      var url = typeof input === 'string' ? input : input && input.url ? input.url : 'fetch';
      return origFetch.apply(window, arguments).then(
        function (res) {
          if (res && !res.ok) {
            pushLog('network', 'HTTP ' + res.status + ' ' + (res.statusText || '') + ' — ' + url, url);
          }
          return res;
        },
        function (err) {
          pushLog('network', 'Fetch failed: ' + (err && err.message ? err.message : String(err)) + ' — ' + url, url);
          throw err;
        }
      );
    };
  }

  if (typeof window.XMLHttpRequest === 'function') {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__dreUrl = String(method || 'GET').toUpperCase() + ' ' + String(url || '');
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var xhr = this;
      xhr.addEventListener('loadend', function () {
        if (xhr.status === 0 || xhr.status >= 400) {
          pushLog('network', 'XHR ' + xhr.status + ' — ' + (xhr.__dreUrl || ''), xhr.__dreUrl);
        }
      });
      return origSend.apply(this, arguments);
    };
  }
})();
