const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const LABELS = {
  connected: 'connected',
  connecting: 'connecting',
  handshake: 'handshake',
  disconnected: 'offline',
  error: 'error',
  'no-token': 'no token',
  idle: 'idle',
};

function timeAgo(timestamp) {
  if (!timestamp) return '–';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function clockOf(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function render(status) {
  if (!status) return;

  const pill = $('pill');
  const label = LABELS[status.state] || status.state;
  pill.textContent = label;
  pill.className = `pill ${status.state}`;

  const info = status.browser || {};
  $('device').textContent = `${status.device || 'browser'} · ${info.name || ''} ${info.version || ''}`.trim();

  const message = $('message');
  message.textContent = status.message || '';
  message.className = status.state === 'error' || status.state === 'no-token' ? 'note bad' : 'note';

  $('bridge-url').textContent = status.bridgeUrl || '–';
  $('bridge-url').title = status.bridgeUrl || '';
  $('since').textContent = status.connectedAt ? timeAgo(status.connectedAt) : '–';

  if (status.lastCommand) {
    const last = status.lastCommand;
    $('last').textContent = `${last.command} ${last.ok ? '✓' : '✗'} ${last.ms}ms`;
    $('last').title = last.detail || '';
  } else {
    $('last').textContent = '–';
  }

  const toggle = $('toggle');
  const isOnline = status.state === 'connected' || status.state === 'handshake' || status.state === 'connecting';
  toggle.textContent = isOnline ? 'Disconnect' : 'Connect';
  toggle.className = isOnline ? 'btn' : 'btn primary';

  $('version').textContent = `v${status.extensionVersion || '0.1.0'} · p${status.protocol ?? ''}`;
  const caps = status.capabilities || {};
  $('caps').textContent = [
    caps.screenshots ? 'shots' : null,
    caps.eval ? 'eval' : null,
    caps.tabs ? 'tabs' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const list = $('recent');
  list.textContent = '';
  const entries = (status.recent || []).slice(0, 6);
  if (!entries.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'none yet';
    list.append(li);
    return;
  }
  for (const entry of entries) {
    const li = document.createElement('li');

    const mark = document.createElement('span');
    mark.className = entry.ok ? 'ok' : 'fail';
    mark.textContent = entry.ok ? '✓' : '✗';

    const command = document.createElement('span');
    command.className = 'cmd';
    command.textContent = entry.command;

    const detail = document.createElement('span');
    detail.className = 'detail';
    detail.textContent = entry.detail || `${entry.ms}ms`;
    detail.title = entry.detail || '';

    const when = document.createElement('span');
    when.className = 'muted';
    when.textContent = clockOf(entry.at);

    li.append(mark, command, detail, when);
    list.append(li);
  }
}

async function send(action, extra = {}) {
  try {
    const response = await api.runtime.sendMessage({ type: 'freebuff:bg', action, ...extra });
    if (response?.status) render(response.status);
    return response;
  } catch (error) {
    const message = $('message');
    message.textContent = `Background service is not answering: ${error?.message || error}`;
    message.className = 'note bad';
    return null;
  }
}

api.runtime.onMessage.addListener((message) => {
  if (message?.type === 'freebuff:status' && message.status) render(message.status);
  return undefined;
});

$('toggle').addEventListener('click', async () => {
  const response = await send('status');
  const online = ['connected', 'handshake', 'connecting'].includes(response?.status?.state);
  await send(online ? 'disconnect' : 'connect');
});

$('settings').addEventListener('click', () => {
  if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
  else window.open(api.runtime.getURL('src/options.html'), '_blank');
});

send('status');
setInterval(() => send('status'), 2000);
