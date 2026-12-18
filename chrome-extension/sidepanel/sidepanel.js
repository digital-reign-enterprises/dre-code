const statusBadge = document.getElementById('status-badge');
const errorBanner = document.getElementById('error-banner');
const appVersionEl = document.getElementById('app-version');
const pairingInput = document.getElementById('pairing-input');
const portInput = document.getElementById('port-input');
const connectBtn = document.getElementById('connect-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const controlToggle = document.getElementById('control-toggle');
const tabCountEl = document.getElementById('tab-count');
const activeTabTitle = document.getElementById('active-tab-title');
const activeTabUrl = document.getElementById('active-tab-url');
const actionFeedback = document.getElementById('action-feedback');
const activityList = document.getElementById('activity-list');

const btnSendPage = document.getElementById('btn-send-page');
const btnSnap = document.getElementById('btn-snap');
const btnPick = document.getElementById('btn-pick');
const btnErrors = document.getElementById('btn-errors');
const clearLogBtn = document.getElementById('clear-log-btn');

let initializedInputs = false;

function parsePairingValue(raw, fallbackPort) {
  const trimmed = raw.trim();
  const match = /^dre-browser:\/\/(\d+)\/([A-Za-z0-9_-]+)$/i.exec(trimmed);
  if (match) {
    return { port: Number(match[1]), token: match[2] };
  }
  return { port: Number(fallbackPort) || 47821, token: trimmed };
}

function showFeedback(text, isError = false) {
  actionFeedback.textContent = text;
  actionFeedback.style.color = isError ? '#ff6b6b' : '#35e0a1';
  actionFeedback.classList.remove('hidden');
  setTimeout(() => actionFeedback.classList.add('hidden'), 3200);
}

function renderState(res) {
  if (!res || !res.ok) return;
  const { config, session, activeTab, tabCount } = res;

  if (!initializedInputs) {
    initializedInputs = true;
    portInput.value = String(config.port || 47821);
    if (config.token) pairingInput.value = config.token;
  }

  controlToggle.checked = !config.paused;
  const connected = session.status === 'connected';
  const connecting = session.status === 'connecting';

  statusBadge.className = 'badge';
  if (connected && config.paused) {
    statusBadge.textContent = 'Paused';
    statusBadge.classList.add('badge--paused');
  } else if (connected) {
    statusBadge.textContent = 'Connected';
    statusBadge.classList.add('badge--on');
  } else if (connecting) {
    statusBadge.textContent = 'Connecting…';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.classList.add('badge--off');
  }

  appVersionEl.textContent = session.appVersion ? `v${session.appVersion}` : '';

  if (session.lastError && !connected) {
    errorBanner.textContent = session.lastError;
    errorBanner.classList.remove('hidden');
  } else {
    errorBanner.classList.add('hidden');
  }

  connectBtn.textContent = connected ? 'Reconnect' : 'Connect';
  disconnectBtn.classList.toggle('hidden', !connected && !connecting);

  tabCountEl.textContent = `${tabCount || 0} tab${tabCount === 1 ? '' : 's'}`;
  activeTabTitle.textContent = activeTab?.title || 'No active tab';
  activeTabUrl.textContent = activeTab?.url || '';

  const canSend = connected;
  btnSendPage.disabled = !canSend;
  btnSnap.disabled = !canSend;
  btnPick.disabled = !canSend;
  btnErrors.disabled = !canSend;

  const log = Array.isArray(session.activityLog) ? session.activityLog : [];
  if (log.length === 0) {
    activityList.innerHTML = '<li class="activity-empty">No browser commands yet.</li>';
  } else {
    activityList.innerHTML = '';
    for (const entry of log) {
      const li = document.createElement('li');
      li.className = 'activity-item';

      const left = document.createElement('span');
      left.className = 'activity-method';
      left.textContent = entry.method;

      const right = document.createElement('span');
      right.className = entry.ok ? 'activity-ok' : 'activity-err';
      right.textContent = entry.ok ? `${entry.durationMs}ms` : 'err';
      if (entry.error) right.title = entry.error;

      li.appendChild(left);
      li.appendChild(right);
      activityList.appendChild(li);
    }
  }
}

async function refreshState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    renderState(res);
  } catch {
    // ignore
  }
}

pairingInput.addEventListener('input', () => {
  const parsed = parsePairingValue(pairingInput.value, portInput.value);
  if (pairingInput.value.trim().startsWith('dre-browser://')) {
    portInput.value = String(parsed.port);
  }
});

connectBtn.addEventListener('click', async () => {
  const parsed = parsePairingValue(pairingInput.value, portInput.value);
  if (!parsed.token) {
    showFeedback('Paste a Pairing Code or token first.', true);
    return;
  }
  portInput.value = String(parsed.port);
  await chrome.runtime.sendMessage({ type: 'CONNECT', port: parsed.port, token: parsed.token });
  await refreshState();
});

disconnectBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'DISCONNECT' });
  await refreshState();
});

controlToggle.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'SET_PAUSED', paused: !controlToggle.checked });
  await refreshState();
});

clearLogBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_LOG' });
  await refreshState();
});

async function runQuickAction(type, successText) {
  const res = await chrome.runtime.sendMessage({ type });
  if (res && res.ok) {
    showFeedback(successText);
  } else {
    showFeedback(res?.error || 'Action failed.', true);
  }
}

btnSendPage.addEventListener('click', () => void runQuickAction('SEND_PAGE', 'Sent page context to DRE Code.'));
btnSnap.addEventListener('click', () => void runQuickAction('SNAP_SCREENSHOT', 'Sent screenshot to DRE Code.'));
btnPick.addEventListener('click', () => void runQuickAction('START_PICKER', 'Click an element on the active page.'));
btnErrors.addEventListener('click', () => void runQuickAction('SEND_CONSOLE_ERRORS', 'Sent console errors to DRE Code.'));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_UPDATED') {
    void refreshState();
  }
});

void refreshState();
