// DRE Code Browser Bridge — Manifest V3 Service Worker
// Maintains the localhost WebSocket connection to DRE Code, executes browser
// RPC calls, relays context pushes, and persists all state in chrome.storage.

const DEFAULT_PORT = 47821;
const RECONNECT_ALARM = 'dre-bridge-reconnect';
const HEARTBEAT_ALARM = 'dre-bridge-heartbeat';
const MAX_ACTIVITY_LOG = 50;

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'about:',
  'view-source:',
  'devtools://',
  'https://chromewebstore.google.com',
  'https://chrome.google.com/webstore'
];

const MUTATING_METHODS = new Set([
  'navigate',
  'new_tab',
  'close_tab',
  'click',
  'type',
  'press_key',
  'scroll',
  'evaluate'
]);

let socket = null;
let connecting = false;

// Open side panel when user clicks the toolbar action icon (exact MV3 property name).
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

async function getConfig() {
  const stored = await chrome.storage.local.get({
    port: DEFAULT_PORT,
    token: '',
    paused: false,
    autoConnect: true
  });
  return stored;
}

async function getSessionState() {
  return chrome.storage.session.get({
    status: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
    appVersion: null,
    lastError: null,
    activityLog: []
  });
}

async function setSessionState(patch) {
  await chrome.storage.session.set(patch);
  await updateBadge();
  try {
    await chrome.runtime.sendMessage({ type: 'STATE_UPDATED' });
  } catch {
    // Side panel may be closed
  }
}

async function appendActivity(entry) {
  const { activityLog = [] } = await chrome.storage.session.get({ activityLog: [] });
  const next = [{ id: crypto.randomUUID(), ts: Date.now(), ...entry }, ...activityLog].slice(0, MAX_ACTIVITY_LOG);
  await chrome.storage.session.set({ activityLog: next });
  try {
    await chrome.runtime.sendMessage({ type: 'STATE_UPDATED' });
  } catch {
    // ignore
  }
}

async function updateBadge() {
  const [cfg, sess] = await Promise.all([getConfig(), getSessionState()]);
  if (sess.status === 'connected') {
    if (cfg.paused) {
      await chrome.action.setBadgeText({ text: 'II' });
      await chrome.action.setBadgeBackgroundColor({ color: '#f5b94a' });
    } else {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#35e0a1' });
    }
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

function isRestrictedUrl(url) {
  if (!url) return true;
  const lower = url.toLowerCase();
  return RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

async function listCleanTabs(windowId) {
  const query = typeof windowId === 'number' ? { windowId } : {};
  const tabs = await chrome.tabs.query(query);
  return tabs.map((t) => ({
    id: t.id,
    windowId: t.windowId,
    active: Boolean(t.active),
    title: t.title || '',
    url: t.url || '',
    status: t.status || 'complete'
  }));
}

async function resolveTab(tabId) {
  if (typeof tabId === 'number') {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found.`);
    return tab;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active) throw new Error('No active Chrome tab found.');
  return active;
}

async function ensureContentBridge(tabId, url) {
  if (isRestrictedUrl(url)) {
    throw new Error(`Cannot script restricted browser page: ${url || 'unknown URL'}`);
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['scripts/content-bridge.js']
  });
}

async function sendTabContent(tabId, url, message) {
  await ensureContentBridge(tabId, url);
  const res = await chrome.tabs.sendMessage(tabId, message);
  if (!res || !res.ok) {
    throw new Error(res?.error || 'Content script action failed.');
  }
  return res.result;
}

async function waitForTabLoad(tabId, timeoutMs = 15000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete') return current;
  return new Promise((resolve) => {
    const timer = setTimeout(async () => {
      chrome.tabs.onUpdated.removeListener(onUpdate);
      resolve(await chrome.tabs.get(tabId).catch(() => current));
    }, timeoutMs);
    const onUpdate = (updatedId, info, tab) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdate);
        resolve(tab);
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdate);
  });
}

async function downscaleDataUrl(dataUrl, format, quality, maxWidth) {
  const resp = await fetch(dataUrl);
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  const targetWidth = maxWidth && bitmap.width > maxWidth ? maxWidth : bitmap.width;
  const targetHeight = Math.max(1, Math.round((bitmap.height * targetWidth) / bitmap.width));

  const canvas = new OffscreenCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  bitmap.close();

  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const outBlob = await canvas.convertToBlob({
    type: mimeType,
    ...(mimeType === 'image/jpeg' ? { quality: Math.min(1, Math.max(0.1, (quality || 82) / 100)) } : {})
  });
  const buf = new Uint8Array(await outBlob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < buf.length; i += chunkSize) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunkSize));
  }
  return {
    dataBase64: btoa(binary),
    mediaType: mimeType,
    width: targetWidth,
    height: targetHeight
  };
}

async function handleRpc(method, params) {
  const cfg = await getConfig();
  if (cfg.paused && MUTATING_METHODS.has(method)) {
    throw new Error('Browser control is paused in the DRE Code Chrome extension.');
  }

  switch (method) {
    case 'list_tabs': {
      const tabs = await listCleanTabs(params.windowId);
      return { tabs };
    }
    case 'navigate': {
      const tab = await resolveTab(params.tabId);
      if (params.url) {
        await chrome.tabs.update(tab.id, { url: params.url });
      } else if (params.action === 'back') {
        await chrome.tabs.goBack(tab.id);
      } else if (params.action === 'forward') {
        await chrome.tabs.goForward(tab.id);
      } else if (params.action === 'reload') {
        await chrome.tabs.reload(tab.id);
      }
      const updated = params.waitUntilLoad !== false ? await waitForTabLoad(tab.id) : await chrome.tabs.get(tab.id);
      return { tabId: updated.id, url: updated.url, title: updated.title, status: updated.status };
    }
    case 'new_tab': {
      const created = await chrome.tabs.create({
        ...(params.url ? { url: params.url } : {}),
        active: params.active !== false
      });
      const updated = params.url ? await waitForTabLoad(created.id) : created;
      return { tabId: updated.id, url: updated.url, title: updated.title };
    }
    case 'close_tab': {
      await chrome.tabs.remove(params.tabId);
      return { closed: true, tabId: params.tabId };
    }
    case 'screenshot': {
      const tab = await resolveTab(params.tabId);
      if (isRestrictedUrl(tab.url)) {
        throw new Error(`Cannot capture restricted browser page: ${tab.url}`);
      }
      if (typeof params.tabId === 'number' && !tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 120));
      }
      const format = params.format === 'png' ? 'png' : 'jpeg';
      const quality = typeof params.quality === 'number' ? params.quality : 82;
      const maxWidth = typeof params.maxWidth === 'number' ? params.maxWidth : 1440;
      const rawUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format,
        ...(format === 'jpeg' ? { quality } : {})
      });
      const img = await downscaleDataUrl(rawUrl, format, quality, maxWidth);
      return { tabId: tab.id, title: tab.title || '', url: tab.url || '', ...img };
    }
    case 'read_page': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'READ_PAGE', params });
    }
    case 'click': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'CLICK', params });
    }
    case 'type': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'TYPE', params });
    }
    case 'press_key': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'PRESS_KEY', params });
    }
    case 'scroll': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'SCROLL', params });
    }
    case 'wait': {
      const tab = await resolveTab(params.tabId);
      return await sendTabContent(tab.id, tab.url, { type: 'WAIT', params });
    }
    case 'console_logs': {
      const tab = await resolveTab(params.tabId);
      if (isRestrictedUrl(tab.url)) {
        throw new Error(`Cannot read console logs on restricted page: ${tab.url}`);
      }
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        files: ['scripts/page-bridge.js']
      });
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        args: [params.level || 'all', Boolean(params.clear)],
        func: (level, clear) => {
          const all = Array.isArray(window.__dreBridgeLogs) ? window.__dreBridgeLogs.slice() : [];
          if (clear) window.__dreBridgeLogs = [];
          if (level === 'all') return all;
          return all.filter((entry) => entry.level === level);
        }
      });
      return { tabId: tab.id, url: tab.url, count: result.length, entries: result };
    }
    case 'evaluate': {
      const tab = await resolveTab(params.tabId);
      if (isRestrictedUrl(tab.url)) {
        throw new Error(`Cannot evaluate JavaScript on restricted page: ${tab.url}`);
      }
      const target = { tabId: tab.id };
      await chrome.debugger.attach(target, '1.3');
      try {
        const evalRes = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: String(params.expression || ''),
          awaitPromise: true,
          returnByValue: true,
          timeout: 10000
        });
        if (evalRes?.exceptionDetails) {
          throw new Error(evalRes.exceptionDetails.text || 'Evaluation threw an exception.');
        }
        return { tabId: tab.id, value: evalRes?.result?.value, type: evalRes?.result?.type };
      } finally {
        await chrome.debugger.detach(target).catch(() => {});
      }
    }
    default:
      throw new Error(`Unknown browser RPC method: ${method}`);
  }
}

function sendWsJson(obj) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(obj));
  return true;
}

async function pushStateToHost() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const [cfg, tabs] = await Promise.all([getConfig(), listCleanTabs()]);
  sendWsJson({ type: 'state', paused: cfg.paused, tabs });
}

async function connectBridge(force = false) {
  if (connecting) return;
  if (socket && socket.readyState === WebSocket.OPEN && !force) return;

  const cfg = await getConfig();
  if (!cfg.token) {
    await setSessionState({ status: 'disconnected', lastError: 'Paste your Pairing Code from DRE Code Settings → Browser.' });
    return;
  }

  if (socket) {
    try {
      socket.close(1000, 'Reconnecting');
    } catch {
      // ignore
    }
    socket = null;
  }

  connecting = true;
  await setSessionState({ status: 'connecting', lastError: null });

  const wsUrl = `ws://127.0.0.1:${cfg.port || DEFAULT_PORT}/ws`;
  const ws = new WebSocket(wsUrl);
  socket = ws;

  ws.addEventListener('open', async () => {
    connecting = false;
    const tabs = await listCleanTabs().catch(() => []);
    const manifest = chrome.runtime.getManifest();
    ws.send(
      JSON.stringify({
        type: 'hello',
        token: cfg.token,
        extensionVersion: manifest.version,
        browserName: 'Chrome',
        paused: cfg.paused,
        tabs
      })
    );
  });

  ws.addEventListener('message', async (event) => {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (msg.type === 'hello_ack') {
      await setSessionState({ status: 'connected', appVersion: msg.appVersion || null, lastError: null });
      return;
    }
    if (msg.type === 'hello_error') {
      await setSessionState({ status: 'disconnected', lastError: msg.error || 'Pairing token rejected.' });
      ws.close();
      return;
    }
    if (msg.type === 'request' && msg.id && msg.method) {
      const started = Date.now();
      try {
        const result = await handleRpc(msg.method, msg.params || {});
        sendWsJson({ type: 'response', id: msg.id, ok: true, result });
        await appendActivity({ method: msg.method, ok: true, durationMs: Date.now() - started });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        sendWsJson({ type: 'response', id: msg.id, ok: false, error: errMsg });
        await appendActivity({ method: msg.method, ok: false, error: errMsg, durationMs: Date.now() - started });
      }
    }
  });

  ws.addEventListener('close', async (event) => {
    connecting = false;
    if (socket === ws) socket = null;
    const current = await getSessionState();
    const errText = event.code === 4401 ? current.lastError || 'Invalid pairing token.' : current.lastError;
    await setSessionState({ status: 'disconnected', lastError: errText });
  });

  ws.addEventListener('error', async () => {
    connecting = false;
    await setSessionState({
      status: 'disconnected',
      lastError: `Could not reach DRE Code on port ${cfg.port || DEFAULT_PORT}. Is DRE Code running?`
    });
  });
}

async function disconnectBridge() {
  await chrome.storage.local.set({ autoConnect: false });
  if (socket) {
    try {
      socket.close(1000, 'User disconnected');
    } catch {
      // ignore
    }
    socket = null;
  }
  await setSessionState({ status: 'disconnected', lastError: null });
}

async function pushActivePageContext() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connect to DRE Code first.');
  }
  const tab = await resolveTab();
  const page = await sendTabContent(tab.id, tab.url, { type: 'READ_PAGE', params: { maxChars: 24000 } });
  sendWsJson({
    type: 'context_push',
    kind: 'page',
    payload: { url: page.url, title: page.title, text: page.text, selection: page.selection }
  });
  await sendTabContent(tab.id, tab.url, { type: 'SHOW_TOAST', text: 'Sent page context to DRE Code' });
}

async function pushActiveScreenshot() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connect to DRE Code first.');
  }
  const shot = await handleRpc('screenshot', { format: 'png', maxWidth: 1440 });
  sendWsJson({
    type: 'context_push',
    kind: 'screenshot',
    payload: {
      url: shot.url,
      title: shot.title,
      dataBase64: shot.dataBase64,
      mediaType: shot.mediaType,
      width: shot.width,
      height: shot.height
    }
  });
  await sendTabContent(shot.tabId, shot.url, { type: 'SHOW_TOAST', text: 'Sent screenshot to DRE Code' }).catch(() => {});
}

async function pushConsoleErrors() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connect to DRE Code first.');
  }
  const res = await handleRpc('console_logs', { level: 'all' });
  const errors = (res.entries || []).filter((e) => e.level === 'error' || e.level === 'network');
  if (errors.length === 0) {
    throw new Error('No console or network errors captured on this tab yet.');
  }
  const tab = await resolveTab();
  sendWsJson({
    type: 'context_push',
    kind: 'console_errors',
    payload: { url: tab.url || '', title: tab.title || '', entries: errors }
  });
  await sendTabContent(tab.id, tab.url, { type: 'SHOW_TOAST', text: `Sent ${errors.length} error(s) to DRE Code` });
}

// ---------------------------------------------------------------- Top-level MV3 listeners

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });

  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: 'dre-send-page',
    title: 'Send page / selection to DRE Code',
    contexts: ['page', 'selection']
  });
  chrome.contextMenus.create({
    id: 'dre-pick-element',
    title: 'Pick element for DRE Code',
    contexts: ['page']
  });
  chrome.contextMenus.create({
    id: 'dre-snap-tab',
    title: 'Snap screenshot to DRE Code',
    contexts: ['page']
  });

  const cfg = await getConfig();
  if (cfg.autoConnect && cfg.token) await connectBridge();
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
  const cfg = await getConfig();
  if (cfg.autoConnect && cfg.token) await connectBridge();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    const cfg = await getConfig();
    if (cfg.autoConnect && cfg.token && (!socket || socket.readyState !== WebSocket.OPEN)) {
      await connectBridge();
    }
  } else if (alarm.name === HEARTBEAT_ALARM) {
    sendWsJson({ type: 'ping', ts: Date.now() });
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      await connectBridge();
    }
    if (info.menuItemId === 'dre-send-page') {
      await pushActivePageContext();
    } else if (info.menuItemId === 'dre-pick-element' && tab?.id) {
      await sendTabContent(tab.id, tab.url, { type: 'START_PICKER' });
    } else if (info.menuItemId === 'dre-snap-tab') {
      await pushActiveScreenshot();
    }
  } catch (err) {
    await setSessionState({ lastError: err instanceof Error ? err.message : String(err) });
  }
});

chrome.tabs.onActivated.addListener(async () => {
  await pushStateToHost();
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo) => {
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    await pushStateToHost();
  }
});

chrome.tabs.onRemoved.addListener(async () => {
  await pushStateToHost();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'GET_STATE': {
          const [cfg, sess, tabs] = await Promise.all([getConfig(), getSessionState(), listCleanTabs()]);
          sendResponse({ ok: true, config: cfg, session: sess, activeTab: tabs.find((t) => t.active) || null, tabCount: tabs.length });
          break;
        }
        case 'CONNECT': {
          const port = Number(message.port) || DEFAULT_PORT;
          const token = String(message.token || '').trim();
          await chrome.storage.local.set({ port, token, autoConnect: true });
          await connectBridge(true);
          sendResponse({ ok: true });
          break;
        }
        case 'DISCONNECT': {
          await disconnectBridge();
          sendResponse({ ok: true });
          break;
        }
        case 'SET_PAUSED': {
          await chrome.storage.local.set({ paused: Boolean(message.paused) });
          await updateBadge();
          await pushStateToHost();
          sendResponse({ ok: true });
          break;
        }
        case 'CLEAR_LOG': {
          await chrome.storage.session.set({ activityLog: [] });
          sendResponse({ ok: true });
          break;
        }
        case 'SEND_PAGE': {
          await pushActivePageContext();
          sendResponse({ ok: true });
          break;
        }
        case 'SNAP_SCREENSHOT': {
          await pushActiveScreenshot();
          sendResponse({ ok: true });
          break;
        }
        case 'START_PICKER': {
          const tab = await resolveTab();
          await sendTabContent(tab.id, tab.url, { type: 'START_PICKER' });
          sendResponse({ ok: true });
          break;
        }
        case 'SEND_CONSOLE_ERRORS': {
          await pushConsoleErrors();
          sendResponse({ ok: true });
          break;
        }
        case 'PICKED_ELEMENT': {
          if (socket && socket.readyState === WebSocket.OPEN && message.payload) {
            sendWsJson({ type: 'context_push', kind: 'element', payload: message.payload });
          }
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
});
