const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const stateText = {
  connected: 'connected',
  connecting: 'connecting…',
  handshake: 'handshake…',
  disconnected: 'offline',
  error: 'error',
  'no-token': 'no token',
  idle: 'not connected',
};

function setStatus(status) {
  if (!status) return;
  $('status-dot').className = `dot ${status.state}`;
  const label = stateText[status.state] || status.state;
  $('status-text').textContent = status.message ? `${label} — ${status.message}` : label;
  $('status-text').title = status.message || '';
}

async function send(action, extra = {}) {
  try {
    return await api.runtime.sendMessage({ type: 'freebuff:bg', action, ...extra });
  } catch (error) {
    $('status-text').textContent = `background service unavailable: ${error?.message || error}`;
    $('status-dot').className = 'dot error';
    return null;
  }
}

function collect() {
  return {
    bridgeUrl: $('bridge-url').value.trim() || 'ws://127.0.0.1:8765/extension',
    token: $('token').value.trim(),
    autoConnect: $('auto-connect').checked,
    allowEval: $('allow-eval').checked,
    deviceName: $('device').value.trim(),
  };
}

async function load() {
  const stored = await api.storage.local.get({
    bridgeUrl: 'ws://127.0.0.1:8765/extension',
    token: '',
    autoConnect: true,
    allowEval: true,
    deviceName: '',
  });
  $('bridge-url').value = stored.bridgeUrl;
  $('token').value = stored.token;
  $('auto-connect').checked = Boolean(stored.autoConnect);
  $('allow-eval').checked = stored.allowEval !== false;
  $('device').value = stored.deviceName || '';

  const response = await send('status');
  if (response?.status) setStatus(response.status);
}

$('reveal').addEventListener('click', () => {
  const field = $('token');
  const show = field.type === 'password';
  field.type = show ? 'text' : 'password';
  $('reveal').textContent = show ? 'Hide' : 'Show';
});

$('save').addEventListener('click', async () => {
  const response = await send('save', { config: collect() });
  if (response?.status) setStatus(response.status);
});

$('test').addEventListener('click', async () => {
  $('status-text').textContent = 'testing…';
  $('status-dot').className = 'dot connecting';
  const saved = await send('save', { config: collect() });
  if (saved?.status) setStatus(saved.status);
  const response = await send('test');
  if (response?.status) setStatus(response.status);
});

$('clear-log').addEventListener('click', async () => {
  await send('forget-log');
});

api.runtime.onMessage.addListener((message) => {
  if (message?.type === 'freebuff:status') setStatus(message.status);
  return undefined;
});

load();
