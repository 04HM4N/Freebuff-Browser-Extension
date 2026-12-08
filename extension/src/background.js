// Freebuff Browser Bridge — background service.
// Holds the WebSocket connection to the local bridge, executes commands and
// talks to the content script in the page.
const api = globalThis.browser ?? globalThis.chrome;

const VERSION = '0.1.0';
const PROTOCOL = 1;
const DEFAULTS = {
  bridgeUrl: 'ws://127.0.0.1:8765/extension',
  token: '',
  autoConnect: true,
  allowEval: true,
  deviceName: '',
  recent: [],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CmdError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CmdError';
    this.code = code;
  }
}

let cfg = { ...DEFAULTS };
let socket = null;
let state = 'idle';
let stateMessage = '';
let connectedAt = null;
let bridgeVersion = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let keepaliveTimer = null;
let recent = [];
let lastCommand = null;

/* ------------------------------------------------------------------ *
 * storage
 * ------------------------------------------------------------------ */

async function loadConfig() {
  try {
    const stored = await api.storage.local.get(DEFAULTS);
    cfg = { ...DEFAULTS, ...stored };
    recent = Array.isArray(stored.recent) ? stored.recent : [];
  } catch {
    cfg = { ...DEFAULTS };
  }
  if (!cfg.deviceName) {
    const info = browserInfo();
    cfg.deviceName = `${info.name}-${info.platform}`;
  }
  return cfg;
}

async function saveConfig(patch) {
  cfg = { ...cfg, ...patch };
  await api.storage.local.set({
    bridgeUrl: cfg.bridgeUrl,
    token: cfg.token,
    autoConnect: cfg.autoConnect,
    allowEval: cfg.allowEval,
    deviceName: cfg.deviceName,
  });
}

async function rememberCommand(entry) {
  lastCommand = entry;
  recent = [entry, ...recent].slice(0, 20);
  try {
    await api.storage.local.set({ recent });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ *
 * browser info
 * ------------------------------------------------------------------ */

function browserInfo() {
  const ua = globalThis.navigator?.userAgent || '';
  let name = 'Unknown';
  let version = '';

  if (/Orion/i.test(ua)) {
    name = 'Orion';
    version = (ua.match(/Orion\/(\d+[\d.]*)/) || [])[1] || '';
  } else if (/Edg\//.test(ua)) {
    name = 'Edge';
    version = (ua.match(/Edg\/(\d+[\d.]*)/) || [])[1] || '';
  } else if (/Firefox\//.test(ua)) {
    name = 'Firefox';
    version = (ua.match(/Firefox\/(\d+[\d.]*)/) || [])[1] || '';
  } else if (/Chrome\//.test(ua)) {
    name = 'Chrome';
    version = (ua.match(/Chrome\/(\d+[\d.]*)/) || [])[1] || '';
  } else if (/Safari\//.test(ua)) {
    name = 'Safari';
    version = (ua.match(/Version\/(\d+[\d.]*)/) || [])[1] || '';
  }

  const platform = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'unknown';

  return { name, version, platform, ua };
}

function capabilities() {
  return {
    screenshots: typeof api.tabs?.captureVisibleTab === 'function',
    scripting: Boolean(api.scripting?.executeScript),
    eval: Boolean(api.scripting?.executeScript),
    tabs: Boolean(api.tabs),
  };
}

/* ------------------------------------------------------------------ *
 * connection
 * ------------------------------------------------------------------ */

function buildSocketUrl(base, token) {
  let url;
  try {
    url = new URL(base || DEFAULTS.bridgeUrl);
  } catch {
    throw new CmdError('bad_config', `"${base}" is not a valid bridge URL.`);
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new CmdError('bad_config', 'The bridge URL must start with ws://, wss://, http:// or https://.');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/extension';
  url.searchParams.set('token', token);
  url.searchParams.set('device', cfg.deviceName || 'browser');
  url.searchParams.set('protocol', String(PROTOCOL));
  url.searchParams.set('v', VERSION);
  return url.toString();
}

function isOpen() {
  return socket && socket.readyState === 1 && state === 'connected';
}

async function connect({ manual = false } = {}) {
  await loadConfig();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;

  if (!cfg.token) {
    setState('no-token', 'No token yet — paste the token from the bridge into the settings.');
    return { ok: false, state, message: stateMessage };
  }
  if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
    if (manual) {
      try {
        socket.close(1000, 'reconnect');
      } catch {
        /* ignore */
      }
      socket = null;
    } else {
      return { ok: true, state, message: stateMessage };
    }
  } else {
    socket = null;
  }

  let url;
  try {
    url = buildSocketUrl(cfg.bridgeUrl, cfg.token);
  } catch (error) {
    setState('error', error.message);
    return { ok: false, state, message: stateMessage };
  }

  setState('connecting', `Connecting to ${cfg.bridgeUrl} …`);

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (error) {
    setState('error', `Cannot open the connection: ${error?.message || error}`);
    scheduleReconnect();
    return { ok: false, state, message: stateMessage };
  }
  socket = ws;

  ws.onopen = () => setState('handshake', 'Connected, waiting for the bridge handshake …');

  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : '');
    } catch {
      return;
    }
    handleBridgeMessage(message);
  };

  ws.onerror = () => {
    // onclose follows; nothing to do here.
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    stopKeepalive();
    const reason =
      event?.code === 1006
        ? 'Bridge not reachable. Is bridge/server.js running?'
        : event?.reason || 'Connection closed.';
    setState('disconnected', reason);
    if (cfg.autoConnect) scheduleReconnect();
  };

  return { ok: true, state, message: stateMessage };
}

function disconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  stopKeepalive();
  const ws = socket;
  socket = null;
  if (ws) {
    try {
      ws.close(1000, 'manual disconnect');
    } catch {
      /* ignore */
    }
  }
  setState('idle', 'Disconnected.');
}

function scheduleReconnect() {
  if (reconnectTimer || !cfg.autoConnect) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect().catch(() => {});
  }, delay);
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    if (!isOpen()) return;
    try {
      socket.send(JSON.stringify({ type: 'ping', at: Date.now() }));
    } catch {
      /* ignore */
    }
  }, 25000);
}

function stopKeepalive() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  keepaliveTimer = null;
}

function setState(next, message = '') {
  state = next;
  stateMessage = message;
  if (next === 'connected') reconnectDelay = 1000;
  updateBadge();
  broadcastStatus();
}

function updateBadge() {
  const action = api.action || api.browserAction;
  if (!action?.setBadgeText) return;
  const connected = state === 'connected';
  try {
    action.setBadgeText({ text: connected ? 'ON' : '' });
    action.setBadgeBackgroundColor?.({
      color: connected ? [34, 197, 94, 255] : [239, 68, 68, 255],
    });
    action.setTitle?.({
      title: connected
        ? `Freebuff Bridge: connected${connectedAt ? ` since ${new Date(connectedAt).toLocaleTimeString()}` : ''}`
        : `Freebuff Bridge: ${state}${stateMessage ? ` — ${stateMessage}` : ''}`,
    });
  } catch {
    /* badge is cosmetic */
  }
}

function statusSnapshot() {
  const info = browserInfo();
  return {
    state,
    message: stateMessage,
    configured: Boolean(cfg.token),
    bridgeUrl: cfg.bridgeUrl,
    device: cfg.deviceName,
    connectedAt,
    bridgeVersion,
    protocol: PROTOCOL,
    extensionVersion: VERSION,
    browser: info,
    capabilities: capabilities(),
    lastCommand,
    recent,
  };
}

async function broadcastStatus() {
  try {
    await api.runtime.sendMessage({ type: 'freebuff:status', status: statusSnapshot() });
  } catch {
    /* no popup open */
  }
}

/* ------------------------------------------------------------------ *
 * bridge messages
 * ------------------------------------------------------------------ */

function handleBridgeMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'hello') {
    connectedAt = Date.now();
    bridgeVersion = message.bridge?.version || null;
    setState('connected', `Connected to the bridge${bridgeVersion ? ` ${bridgeVersion}` : ''}.`);
    startKeepalive();
    try {
      socket?.send(
        JSON.stringify({
          type: 'client-hello',
          protocol: PROTOCOL,
          version: VERSION,
          device: cfg.deviceName,
          browser: browserInfo(),
          capabilities: capabilities(),
        }),
      );
    } catch {
      /* ignore */
    }
    return;
  }

  if (message.type === 'command' && message.id) {
    runCommand(message);
  }
}

async function runCommand(message) {
  const started = Date.now();
  let payload;
  try {
    const result = await dispatch(message.command, message.params || {});
    payload = { id: message.id, ok: true, result: result === undefined ? null : result };
    await rememberCommand({
      at: Date.now(),
      command: message.command,
      ok: true,
      ms: Date.now() - started,
      detail: summarize(message.command, result),
    });
  } catch (error) {
    payload = {
      id: message.id,
      ok: false,
      error: { code: error?.code || 'error', message: error?.message || String(error) },
    };
    await rememberCommand({
      at: Date.now(),
      command: message.command,
      ok: false,
      ms: Date.now() - started,
      detail: error?.message || String(error),
    });
  }
  try {
    socket?.send(JSON.stringify(payload));
  } catch {
    /* connection dropped */
  }
}

function summarize(command, result) {
  if (!result || typeof result !== 'object') return String(result ?? '');
  if (command === 'tabs.list') return `${result.length} tabs`;
  if (command === 'page.snapshot') return `${result.elements?.length ?? 0} elements`;
  if (result.title) return String(result.title).slice(0, 80);
  if (result.url) return String(result.url).slice(0, 80);
  return '';
}

/* ------------------------------------------------------------------ *
 * tabs + page helpers
 * ------------------------------------------------------------------ */

function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new CmdError('bad_url', 'A URL is required.');
  if (/^(https?|file|about|data|view-source):/i.test(raw)) return raw;
  if (/^localhost(:\d+)?(\/|$)/i.test(raw)) return `http://${raw}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$|\?|#)/.test(raw)) return `https://${raw}`;
  throw new CmdError('bad_url', `"${raw}" is not an address. Use something like https://example.com.`);
}

function tabSummary(tab) {
  if (!tab) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    title: tab.title || '',
    url: tab.url || tab.pendingUrl || '',
    status: tab.status || '',
  };
}

async function getTab(tabId) {
  if (tabId !== undefined && tabId !== null && tabId !== '') {
    const id = Number(tabId);
    if (!Number.isFinite(id)) throw new CmdError('no_tab', `"${tabId}" is not a tab id.`);
    try {
      return await api.tabs.get(id);
    } catch {
      throw new CmdError('no_tab', `Tab ${id} does not exist anymore.`);
    }
  }
  let tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) tabs = await api.tabs.query({ active: true, currentWindow: true });
  if (!tabs.length) tabs = (await api.tabs.query({})).filter((tab) => tab.active);
  if (!tabs.length) {
    const all = await api.tabs.query({});
    if (all.length) return all[0];
    throw new CmdError('no_tab', 'No tab is open.');
  }
  return tabs[0];
}

function waitForTabSettle(tabId, { timeoutMs = 15000, settleMs = 700 } = {}) {
  const timeout = Math.min(Math.max(Number(timeoutMs) || 15000, 500), 110000);
  return new Promise((resolve) => {
    let settled = false;
    let sawLoading = false;
    let settleTimer = null;

    const finish = async (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(settleTimer);
      try {
        api.tabs.onUpdated.removeListener(onUpdated);
      } catch {
        /* ignore */
      }
      let tab = null;
      try {
        tab = await api.tabs.get(tabId);
      } catch {
        /* tab closed */
      }
      resolve({ reason, tab });
    };

    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') {
        sawLoading = true;
        clearTimeout(settleTimer);
      }
      if (info.status === 'complete' && sawLoading) finish('complete');
    };

    const timeoutTimer = setTimeout(() => finish('timeout'), timeout);
    api.tabs.onUpdated.addListener(onUpdated);
    settleTimer = setTimeout(() => finish('settled'), settleMs);
  });
}

async function ensurePageReady(tab) {
  const url = tab.url || tab.pendingUrl || '';
  if (!/^(https?|file|about):/i.test(url)) {
    throw new CmdError(
      'unsupported_page',
      `This page cannot be controlled by an extension (${url || 'unknown URL'}). Open a normal website first.`,
    );
  }
  try {
    const pong = await api.tabs.sendMessage(tab.id, { type: 'freebuff:ping' }, { frameId: 0 });
    if (pong?.ok) return;
  } catch {
    /* not injected yet — inject below */
  }
  await injectContentScript(tab.id);
}

async function injectContentScript(tabId) {
  try {
    if (api.scripting?.executeScript) {
      await api.scripting.executeScript({ target: { tabId }, files: ['src/content.js'] });
      return;
    }
    if (api.tabs?.executeScript) {
      await api.tabs.executeScript(tabId, { file: 'src/content.js' });
      return;
    }
  } catch (error) {
    throw new CmdError(
      'inject_failed',
      `Cannot inject into this page: ${error?.message || error}. Reload the tab and try again.`,
    );
  }
  throw new CmdError('inject_failed', 'This browser does not allow injecting scripts.');
}

async function sendPage(tab, action, params = {}) {
  await ensurePageReady(tab);
  let response;
  try {
    response = await api.tabs.sendMessage(
      tab.id,
      { type: 'freebuff:action', action, params },
      { frameId: 0 },
    );
  } catch (error) {
    throw new CmdError(
      'page_unreachable',
      `The page did not answer (${error?.message || error}). Reload the tab and try again.`,
    );
  }
  if (!response) throw new CmdError('page_unreachable', 'The page returned no answer. Reload the tab.');
  if (!response.ok) {
    throw new CmdError(response.error?.code || 'page_error', response.error?.message || 'Page action failed.');
  }
  return response.result;
}

async function detectNavigation(tabId, windowMs = 450) {
  const deadline = Date.now() + windowMs;
  while (Date.now() < deadline) {
    let tab;
    try {
      tab = await api.tabs.get(tabId);
    } catch {
      return null;
    }
    if (tab.status === 'loading') {
      const settled = await waitForTabSettle(tabId, { timeoutMs: 20000 });
      return settled.tab || tab;
    }
    await sleep(50);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * command handlers
 * ------------------------------------------------------------------ */

const handlers = {
  'bridge.ping': () => ({ pong: true, at: Date.now(), state }),

  'system.info': () => ({
    extensionVersion: VERSION,
    protocol: PROTOCOL,
    browser: browserInfo(),
    capabilities: capabilities(),
    bridgeUrl: cfg.bridgeUrl,
    device: cfg.deviceName,
  }),

  'tabs.list': async () => {
    const tabs = await api.tabs.query({});
    return tabs
      .sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index))
      .map(tabSummary);
  },

  'tabs.get': async (params) => tabSummary(await getTab(params.tabId)),

  'tabs.open': async (params) => {
    const url = normalizeUrl(params.url);
    const tab = await api.tabs.create({ url, active: params.active !== false });
    const settled = await waitForTabSettle(tab.id, { timeoutMs: params.timeoutMs || 15000 });
    const fresh = settled.tab || tab;
    return { ...tabSummary(fresh), requestedUrl: url, ready: settled.reason };
  },

  'tabs.close': async (params) => {
    const tab = await getTab(params.tabId);
    const summary = tabSummary(tab);
    await api.tabs.remove(tab.id);
    return summary;
  },

  'tabs.activate': async (params) => {
    const tab = await getTab(params.tabId);
    const updated = await api.tabs.update(tab.id, { active: true });
    try {
      if (api.windows?.update && tab.windowId) await api.windows.update(tab.windowId, { focused: true });
    } catch {
      /* not supported everywhere (mobile) */
    }
    return tabSummary(updated || tab);
  },

  'page.info': async (params) => {
    const tab = await getTab(params.tabId);
    const info = await sendPage(tab, 'page.info', params);
    return { ...info, tabId: tab.id };
  },

  'page.navigate': async (params) => {
    const tab = await getTab(params.tabId);
    const url = normalizeUrl(params.url);
    const wait = waitForTabSettle(tab.id, { timeoutMs: params.timeoutMs || 25000 });
    if (tab.url === url) await api.tabs.reload(tab.id);
    else await api.tabs.update(tab.id, { url });
    const settled = await wait;
    const fresh = settled.tab || (await api.tabs.get(tab.id));
    return { ...tabSummary(fresh), tabId: tab.id, requestedUrl: url, ready: settled.reason };
  },

  'page.reload': async (params) => {
    const tab = await getTab(params.tabId);
    const wait = waitForTabSettle(tab.id, { timeoutMs: params.timeoutMs || 25000 });
    await api.tabs.reload(tab.id);
    const settled = await wait;
    const fresh = settled.tab || (await api.tabs.get(tab.id));
    return { ...tabSummary(fresh), tabId: tab.id, ready: settled.reason };
  },

  'page.back': async (params) => {
    const tab = await getTab(params.tabId);
    const wait = waitForTabSettle(tab.id, { timeoutMs: 25000 });
    try {
      if (api.tabs.goBack) await api.tabs.goBack(tab.id);
      else await sendPage(tab, 'page.history', { direction: 'back' });
    } catch (error) {
      throw new CmdError('history_failed', `Cannot go back: ${error?.message || error}`);
    }
    const settled = await wait;
    const fresh = settled.tab || (await api.tabs.get(tab.id));
    return { ...tabSummary(fresh), tabId: tab.id, ready: settled.reason };
  },

  'page.forward': async (params) => {
    const tab = await getTab(params.tabId);
    const wait = waitForTabSettle(tab.id, { timeoutMs: 25000 });
    try {
      if (api.tabs.goForward) await api.tabs.goForward(tab.id);
      else await sendPage(tab, 'page.history', { direction: 'forward' });
    } catch (error) {
      throw new CmdError('history_failed', `Cannot go forward: ${error?.message || error}`);
    }
    const settled = await wait;
    const fresh = settled.tab || (await api.tabs.get(tab.id));
    return { ...tabSummary(fresh), tabId: tab.id, ready: settled.reason };
  },

  'page.snapshot': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.snapshot', params);
    return { ...result, tabId: tab.id };
  },

  'page.text': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.text', params);
    return { ...result, tabId: tab.id };
  },

  'page.html': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.html', params);
    return { ...result, tabId: tab.id };
  },

  'page.query': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.query', params);
    return { ...result, tabId: tab.id };
  },

  'page.hover': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.hover', params);
    return { ...result, tabId: tab.id };
  },

  'page.click': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.click', params);
    const navigated = await detectNavigation(tab.id);
    const fresh = navigated || (await api.tabs.get(tab.id).catch(() => tab));
    return {
      ...result,
      tabId: tab.id,
      navigated: Boolean(navigated),
      url: fresh?.url || result.url,
      title: fresh?.title || '',
    };
  },

  'page.type': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.type', params);
    const navigated = params.submit ? await detectNavigation(tab.id) : null;
    const fresh = navigated || (await api.tabs.get(tab.id).catch(() => tab));
    return { ...result, tabId: tab.id, navigated: Boolean(navigated), url: fresh?.url || result.url };
  },

  'page.press': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.press', params);
    const navigated = await detectNavigation(tab.id, 350);
    const fresh = navigated || (await api.tabs.get(tab.id).catch(() => tab));
    return { ...result, tabId: tab.id, navigated: Boolean(navigated), url: fresh?.url || '' };
  },

  'page.select': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.select', params);
    return { ...result, tabId: tab.id };
  },

  'page.scroll': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.scroll', params);
    return { ...result, tabId: tab.id };
  },

  'page.waitFor': async (params) => {
    const tab = await getTab(params.tabId);
    const result = await sendPage(tab, 'page.waitFor', params);
    return { ...result, tabId: tab.id };
  },

  'page.screenshot': async (params) => {
    const tab = await getTab(params.tabId);
    if (typeof api.tabs.captureVisibleTab !== 'function') {
      throw new CmdError(
        'unsupported',
        'This browser cannot hand screenshots to extensions (Orion on iOS does not support it).',
      );
    }
    if (!tab.active) {
      await api.tabs.update(tab.id, { active: true });
      await sleep(250);
    }
    let dataUrl;
    try {
      dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: params.format === 'jpeg' ? 'jpeg' : 'png' });
    } catch (error) {
      throw new CmdError('screenshot_failed', `Screenshot failed: ${error?.message || error}`);
    }
    return { tabId: tab.id, url: tab.url, title: tab.title, format: params.format || 'png', dataUrl };
  },

  'page.eval': async (params) => {
    const tab = await getTab(params.tabId);
    if (!params.expression) throw new CmdError('bad_request', 'An expression is required.');
    if (cfg.allowEval === false) {
      throw new CmdError('eval_disabled', 'page.eval is turned off in the extension settings.');
    }
    if (!api.scripting?.executeScript) {
      throw new CmdError('unsupported', 'This browser has no scripting API — page.eval is unavailable.');
    }
    const target = { tabId: tab.id };
    const func = (source) => {
      try {
        const value = new Function(`"use strict"; return (${source});`)();
        return { ok: true, value: JSON.parse(JSON.stringify(value === undefined ? null : value)) };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    };
    let results;
    try {
      results = await api.scripting.executeScript({ target, world: 'MAIN', args: [String(params.expression)], func });
    } catch {
      try {
        results = await api.scripting.executeScript({ target, args: [String(params.expression)], func });
      } catch (error) {
        throw new CmdError('eval_failed', `Cannot evaluate in this page: ${error?.message || error}`);
      }
    }
    const outcome = results?.[0]?.result;
    if (!outcome) throw new CmdError('eval_failed', 'The page returned no result.');
    if (!outcome.ok) {
      const blocked = /Content Security Policy|unsafe-eval|Refused to evaluate/i.test(outcome.error || '');
      throw new CmdError(
        'eval_failed',
        blocked
          ? 'This page blocks eval (Content-Security-Policy). Use page.snapshot / page.query instead.'
          : outcome.error,
      );
    }
    return { tabId: tab.id, value: outcome.value, url: tab.url };
  },
};

async function dispatch(command, params) {
  const handler = handlers[command];
  if (!handler) {
    throw new CmdError('unknown_command', `Unknown command "${command}". See the README for the command list.`);
  }
  return handler(params || {});
}

/* ------------------------------------------------------------------ *
 * popup / options messaging
 * ------------------------------------------------------------------ */

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'freebuff:bg') return undefined;

  (async () => {
    switch (message.action) {
      case 'status':
        return { ok: true, status: statusSnapshot() };
      case 'connect':
        await loadConfig();
        return connect({ manual: true });
      case 'disconnect':
        disconnect();
        return { ok: true, status: statusSnapshot() };
      case 'save': {
        await saveConfig(message.config || {});
        disconnect();
        const result = await connect({ manual: true });
        return { ok: true, status: statusSnapshot(), result };
      }
      case 'test': {
        await loadConfig();
        await connect({ manual: true });
        for (let i = 0; i < 40; i += 1) {
          if (state === 'connected') break;
          await sleep(100);
        }
        return { ok: state === 'connected', status: statusSnapshot() };
      }
      case 'forget-log':
        recent = [];
        await api.storage.local.set({ recent: [] });
        return { ok: true, status: statusSnapshot() };
      default:
        return { ok: false, error: `Unknown action ${message.action}` };
    }
  })().then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));

  return true;
});

/* ------------------------------------------------------------------ *
 * lifecycle
 * ------------------------------------------------------------------ */

async function boot() {
  await loadConfig();
  updateBadge();
  if (api.alarms?.create) {
    try {
      api.alarms.create('freebuff-keepalive', { periodInMinutes: 1 });
    } catch {
      /* alarms are optional */
    }
  }
  if (cfg.autoConnect && cfg.token) {
    connect().catch(() => {});
  } else if (!cfg.token) {
    setState('no-token', 'No token yet — paste the token from the bridge into the settings.');
  }
}

api.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name !== 'freebuff-keepalive') return;
  if (!isOpen()) connect().catch(() => {});
});

api.runtime.onStartup?.addListener(() => {
  boot();
});

api.runtime.onInstalled?.addListener((details) => {
  boot();
  if (details?.reason === 'install' && api.runtime.openOptionsPage) {
    api.runtime.openOptionsPage();
  }
});

boot();
