// Localhost-only (127.0.0.1) static HTTP preview server for workspace HTML/web apps.
// Serves files inside a registered session's `cwd` or `additionalDirs` with path-jail
// validation and injects a lightweight console/error bridge into HTML responses so the
// Preview pane can surface runtime errors and send them straight to the agent.

import { readdir, readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import type { PreviewInfo } from '@shared/types'
import type { FileService } from './files'

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.nuxt', '.svelte-kit', '.cache', 'out', 'release', 'dist'])
const MAX_DISCOVER_DEPTH = 3
const MAX_DISCOVER_FILES = 40

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
}

const CONSOLE_BRIDGE_SCRIPT = `<script data-dre-preview-bridge>
(function(){
  if (window.__drePreviewBridgeInstalled) return;
  window.__drePreviewBridgeInstalled = true;
  function send(level, msg, source, line) {
    try {
      window.parent && window.parent.postMessage({
        type: 'dre-preview-console',
        level: level,
        message: String(msg || ''),
        source: source ? String(source) : undefined,
        line: typeof line === 'number' ? line : undefined,
        ts: Date.now()
      }, '*');
    } catch (_) {}
  }
  function fmt(args) {
    try {
      return Array.prototype.slice.call(args).map(function(a) {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object' && a !== null) {
          try { return JSON.stringify(a); } catch (_) { return String(a); }
        }
        return String(a);
      }).join(' ');
    } catch (_) { return 'Console message'; }
  }
  var origErr = console.error;
  console.error = function() {
    send('error', fmt(arguments));
    return origErr.apply(console, arguments);
  };
  var origWarn = console.warn;
  console.warn = function() {
    send('warn', fmt(arguments));
    return origWarn.apply(console, arguments);
  };
  window.addEventListener('error', function(e) {
    var detail = (e && e.error && e.error.stack) ? e.error.stack : (e && e.message) || 'Uncaught error';
    send('error', detail, e && e.filename, e && e.lineno);
  });
  window.addEventListener('unhandledrejection', function(e) {
    var r = e && e.reason;
    var detail = r instanceof Error ? (r.stack || r.message) : String(r || 'Unhandled promise rejection');
    send('error', 'Unhandled rejection: ' + detail);
  });

  // Visual Click-to-Edit element picker overlay + postMessage bridge
  var inspecting = false;
  var box = null;
  var tip = null;
  var prevCursor = '';
  var lastTarget = null;

  function ensureOverlay() {
    if (!box) {
      box = document.createElement('div');
      box.setAttribute('data-dre-inspector', '1');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #22c55e;background:rgba(34,197,94,0.14);border-radius:3px;box-sizing:border-box;display:none;';
      (document.documentElement || document.body).appendChild(box);
    }
    if (!tip) {
      tip = document.createElement('div');
      tip.setAttribute('data-dre-inspector', '1');
      tip.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#0c1411;color:#86efac;border:1px solid rgba(34,197,94,0.55);border-radius:4px;padding:2px 6px;font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;display:none;';
      (document.documentElement || document.body).appendChild(tip);
    }
  }

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return String(str).replace(/[^A-Za-z0-9_-]/g, '\\$&');
  }

  function cleanClasses(el) {
    if (!el || !el.className || typeof el.className !== 'string') return [];
    return el.className.trim().split(/\s+/).filter(Boolean).slice(0, 8);
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return 'body';
    if (el.id) {
      try {
        var idSel = '#' + cssEscape(el.id);
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      var tag = (cur.tagName || 'div').toLowerCase();
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      var seg = tag;
      if (cur.id) {
        seg += '#' + cssEscape(cur.id);
        parts.unshift(seg);
        break;
      }
      var cls = cleanClasses(cur).slice(0, 2);
      if (cls.length > 0) {
        seg += '.' + cls.map(cssEscape).join('.');
      } else if (cur.parentElement) {
        var siblings = cur.parentElement.children;
        var sameTagCount = 0;
        var nth = 0;
        for (var i = 0; i < siblings.length; i++) {
          if (siblings[i].tagName === cur.tagName) {
            sameTagCount++;
            if (siblings[i] === cur) nth = sameTagCount;
          }
        }
        if (sameTagCount > 1 && nth > 0) seg += ':nth-of-type(' + nth + ')';
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ') || (el.tagName || 'div').toLowerCase();
  }

  function describeElement(el) {
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return {
      selector: buildSelector(el),
      tag: (el.tagName || 'div').toLowerCase(),
      id: el.id ? String(el.id) : undefined,
      classes: cleanClasses(el),
      text: rawText.slice(0, 200),
      html: String(el.outerHTML || '').slice(0, 600),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      },
      styles: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        padding: cs.padding,
        margin: cs.margin,
        display: cs.display,
        borderRadius: cs.borderRadius
      },
      path: window.location.pathname,
      title: document.title || ''
    };
  }

  function updateHighlight(target) {
    if (!inspecting || !target || target.nodeType !== 1) return;
    if (target.closest && target.closest('[data-dre-inspector]')) return;
    lastTarget = target;
    ensureOverlay();
    var r = target.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = Math.max(0, r.left) + 'px';
    box.style.top = Math.max(0, r.top) + 'px';
    box.style.width = Math.max(0, r.width) + 'px';
    box.style.height = Math.max(0, r.height) + 'px';

    var label = (target.tagName || 'div').toLowerCase();
    if (target.id) label += '#' + target.id;
    var cls = cleanClasses(target).slice(0, 2);
    if (cls.length) label += '.' + cls.join('.');
    label += ' · ' + Math.round(r.width) + 'x' + Math.round(r.height);
    tip.textContent = label;
    tip.style.display = 'block';
    var tipTop = r.top >= 24 ? r.top - 22 : Math.min(window.innerHeight - 24, r.bottom + 4);
    var tipLeft = Math.max(4, Math.min(window.innerWidth - 220, r.left));
    tip.style.top = Math.max(4, tipTop) + 'px';
    tip.style.left = tipLeft + 'px';
  }

  function onMouseMove(e) {
    if (!inspecting) return;
    updateHighlight(e.target);
  }

  function onClick(e) {
    if (!inspecting) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    var target = (e.target && e.target.nodeType === 1 && !(e.target.closest && e.target.closest('[data-dre-inspector]')))
      ? e.target
      : lastTarget;
    if (target) {
      try {
        window.parent && window.parent.postMessage({
          type: 'dre-preview-element-picked',
          element: describeElement(target)
        }, '*');
      } catch (_) {}
    }
    setInspecting(false, true);
  }

  function onKeyDown(e) {
    if (!inspecting) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setInspecting(false, true);
    }
  }

  function onScroll() {
    if (inspecting && lastTarget) updateHighlight(lastTarget);
  }

  function setInspecting(next, notifyParent) {
    var want = Boolean(next);
    if (want === inspecting) return;
    inspecting = want;
    if (inspecting) {
      prevCursor = document.documentElement ? document.documentElement.style.cursor : '';
      if (document.documentElement) document.documentElement.style.cursor = 'crosshair';
      document.addEventListener('mousemove', onMouseMove, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('scroll', onScroll, true);
      ensureOverlay();
    } else {
      if (document.documentElement) document.documentElement.style.cursor = prevCursor || '';
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      if (box) box.style.display = 'none';
      if (tip) tip.style.display = 'none';
      lastTarget = null;
    }
    if (notifyParent) {
      try {
        window.parent && window.parent.postMessage({
          type: 'dre-preview-inspect-state',
          enabled: inspecting
        }, '*');
      } catch (_) {}
    }
  }

  window.addEventListener('message', function(e) {
    var d = e && e.data;
    if (d && d.type === 'dre-preview-inspect') {
      setInspecting(Boolean(d.enabled), false);
    }
  });

  try {
    window.parent && window.parent.postMessage({ type: 'dre-preview-bridge-ready' }, '*');
  } catch (_) {}
})();
</script>`

function injectConsoleBridge(html: string): string {
  const headMatch = /<head\b[^>]*>/i.exec(html)
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length
    return `${html.slice(0, idx)}\n${CONSOLE_BRIDGE_SCRIPT}\n${html.slice(idx)}`
  }
  const bodyMatch = /<body\b[^>]*>/i.exec(html)
  if (bodyMatch) {
    const idx = bodyMatch.index + bodyMatch[0].length
    return `${html.slice(0, idx)}\n${CONSOLE_BRIDGE_SCRIPT}\n${html.slice(idx)}`
  }
  return `${CONSOLE_BRIDGE_SCRIPT}\n${html}`
}

export class PreviewServer {
  private server: Server | null = null
  private port: number | null = null
  private startPromise: Promise<number> | null = null

  constructor(
    private readonly files: FileService,
    private readonly resolveFolder: (sessionId: string, relPath: string) => { root: string; relPath: string },
    private readonly getSessionRoots: (sessionId: string) => { cwd: string; additionalDirs: string[] }
  ) {}

  async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server) return this.port
    if (this.startPromise) return this.startPromise

    this.startPromise = new Promise<number>((resolveStart, rejectStart) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      srv.once('error', (err) => {
        this.startPromise = null
        rejectStart(err)
      })
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const p = typeof addr === 'object' && addr ? addr.port : 0
        if (!p) {
          this.startPromise = null
          rejectStart(new Error('Preview server failed to bind an ephemeral localhost port.'))
          return
        }
        this.server = srv
        this.port = p
        resolveStart(p)
      })
    })

    return this.startPromise
  }

  private sendError(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store'
    })
    res.end(message)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      this.sendError(res, 405, 'Method not allowed')
      return
    }

    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl

    // Expect /s/<sessionId>/<relPath...>
    const match = /^\/s\/([^/]+)(?:\/(.*))?$/.exec(pathname)
    if (!match) {
      this.sendError(res, 404, 'Not found')
      return
    }

    const sessionId = match[1]
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      this.sendError(res, 404, 'Invalid session')
      return
    }

    let decodedRel = ''
    try {
      decodedRel = decodeURIComponent(match[2] ?? '')
    } catch {
      this.sendError(res, 400, 'Malformed URL path')
      return
    }
    if (decodedRel.includes('\0')) {
      this.sendError(res, 400, 'Invalid path')
      return
    }

    let targetRoot: string
    let targetRel: string
    try {
      const resolved = this.resolveFolder(sessionId, decodedRel)
      targetRoot = resolved.root
      targetRel = resolved.relPath
    } catch {
      this.sendError(res, 404, 'Session not found')
      return
    }

    let absPath: string
    try {
      absPath = this.files.resolveInside(targetRoot, targetRel || '.')
    } catch {
      this.sendError(res, 403, 'Path outside workspace')
      return
    }

    try {
      let info = await stat(absPath)
      if (info.isDirectory()) {
        const indexRel = targetRel ? `${targetRel}/index.html` : 'index.html'
        try {
          absPath = this.files.resolveInside(targetRoot, indexRel)
        } catch {
          this.sendError(res, 403, 'Path outside workspace')
          return
        }
        info = await stat(absPath)
      }
      if (!info.isFile()) {
        this.sendError(res, 404, 'Not a file')
        return
      }
    } catch {
      this.sendError(res, 404, 'File not found')
      return
    }

    const ext = extname(absPath).toLowerCase()
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'

    if (ext === '.html' || ext === '.htm') {
      const html = await readFile(absPath, 'utf8')
      const body = method === 'GET' ? Buffer.from(injectConsoleBridge(html), 'utf8') : Buffer.alloc(0)
      res.writeHead(200, {
        'content-type': contentType,
        'cache-control': 'no-store',
        ...(method === 'GET' ? { 'content-length': String(body.byteLength) } : {})
      })
      res.end(method === 'GET' ? body : undefined)
      return
    }

    const data = await readFile(absPath)
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(data.byteLength),
      'cache-control': 'no-store'
    })
    res.end(method === 'GET' ? data : undefined)
  }

  async discoverHtmlFiles(sessionId: string): Promise<string[]> {
    const { cwd, additionalDirs } = this.getSessionRoots(sessionId)
    const found: string[] = []

    const walk = async (root: string, relPrefix: string, outputPrefix: string, depth: number): Promise<void> => {
      if (depth > MAX_DISCOVER_DEPTH || found.length >= MAX_DISCOVER_FILES) return
      const dirPath = relPrefix ? join(root, relPrefix) : root
      const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (found.length >= MAX_DISCOVER_FILES) break
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
          const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
          await walk(root, nextRel, outputPrefix, depth + 1)
        } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
          found.push(`${outputPrefix}${rel}`)
        }
      }
    }

    await walk(cwd, '', '', 0)
    for (let i = 0; i < additionalDirs.length; i++) {
      if (found.length >= MAX_DISCOVER_FILES) break
      await walk(additionalDirs[i], '', `@extra:${i}/`, 0)
    }

    return found.sort((a, b) => {
      const aIsIndex = /(?:^|\/)index\.html?$/i.test(a) ? 0 : 1
      const bIsIndex = /(?:^|\/)index\.html?$/i.test(b) ? 0 : 1
      if (aIsIndex !== bIsIndex) return aIsIndex - bIsIndex
      const aDepth = a.split('/').length
      const bDepth = b.split('/').length
      if (aDepth !== bDepth) return aDepth - bDepth
      return a.localeCompare(b)
    })
  }

  async infoForSession(sessionId: string): Promise<PreviewInfo> {
    const [port, htmlFiles] = await Promise.all([this.ensureStarted(), this.discoverHtmlFiles(sessionId)])
    return {
      baseUrl: `http://127.0.0.1:${port}/s/${sessionId}/`,
      htmlFiles
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    this.port = null
    this.startPromise = null
    await new Promise<void>((resolveStop) => {
      srv.close(() => resolveStop())
    })
  }
}
