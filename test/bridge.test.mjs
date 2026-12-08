import test from 'node:test';
import assert from 'node:assert/strict';
import { startBridge } from '../bridge/server.js';

const TOKEN = 'test-token-123';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 4000, stepMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(stepMs);
  }
  throw new Error('waitFor timed out');
}

function extensionUrl(port, token = TOKEN, device = 'TestBrowser') {
  return `ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}&device=${encodeURIComponent(device)}&protocol=1`;
}

async function connectExtension(port, { token = TOKEN, device = 'TestBrowser' } = {}) {
  const ws = new WebSocket(extensionUrl(port, token, device));
  const received = [];
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket did not open')), 4000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket error'));
    });
  });

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    received.push(message);
    if (message.type === 'command') {
      if (message.command === 'test.slow') return; // never answer: used for the timeout test
      ws.send(
        JSON.stringify({
          id: message.id,
          ok: true,
          result: { echo: message.command, params: message.params, at: Date.now() },
        }),
      );
    }
  });

  await opened;
  return { ws, received };
}

async function post(base, path, body, token = TOKEN) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('bridge forwards commands and answers requests', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const extension = await connectExtension(bridge.port);
  t.after(() => extension.ws.close());

  await waitFor(async () => {
    const response = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const body = await response.json();
    return body.extensions?.length === 1;
  });

  const status = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
  assert.equal(status.ok, true);
  assert.equal(status.bridge.protocol, 1);
  assert.equal(status.extensions[0].device, 'TestBrowser');

  const result = await post(base, '/api/command', { command: 'tabs.list', params: { x: 1 } });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.result.echo, 'tabs.list');
  assert.deepEqual(result.body.result.params, { x: 1 });

  // the extension received a hello frame before any command
  assert.equal(extension.received[0].type, 'hello');
  assert.equal(extension.received[0].protocol, 1);
});

test('bridge rejects missing or wrong tokens', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const anonymous = await fetch(`${base}/api/status`);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthorized');

  const wrong = await post(base, '/api/command', { command: 'tabs.list' }, 'nope');
  assert.equal(wrong.status, 401);

  // token in the query string works too (that is how the extension connects)
  const queryToken = await fetch(`${base}/api/status?token=${TOKEN}`);
  assert.equal(queryToken.status, 200);

  const rejected = new WebSocket(extensionUrl(bridge.port, 'wrong-token'));
  const outcome = await new Promise((resolve) => {
    rejected.addEventListener('open', () => resolve('opened'));
    rejected.addEventListener('error', () => resolve('rejected'));
    rejected.addEventListener('close', () => resolve('closed'));
    setTimeout(() => resolve('timeout'), 3000);
  });
  assert.notEqual(outcome, 'opened');
});

test('bridge reports no_extension when nobody is connected', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const result = await post(base, '/api/command', { command: 'tabs.list' });
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, 'no_extension');
});

test('bridge times out and reports the command', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const extension = await connectExtension(bridge.port);
  t.after(() => extension.ws.close());
  await waitFor(() => bridge.connections.length === 1);

  const started = Date.now();
  const result = await post(base, '/api/command', { command: 'test.slow', timeoutMs: 400 });
  const elapsed = Date.now() - started;

  assert.equal(result.status, 504);
  assert.equal(result.body.error.code, 'timeout');
  assert.ok(elapsed >= 380, `timed out too early (${elapsed}ms)`);
  assert.ok(elapsed < 3000, `timed out too late (${elapsed}ms)`);
});

test('bridge handles large frames in both directions', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const extension = await connectExtension(bridge.port);
  t.after(() => extension.ws.close());
  await waitFor(() => bridge.connections.length === 1);

  const big = 'x'.repeat(70000);
  const result = await post(base, '/api/command', { command: 'page.echo', params: { big } });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.params.big.length, big.length);
});

test('a dropped extension rejects running commands', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const extension = await connectExtension(bridge.port);
  await waitFor(() => bridge.connections.length === 1);

  const pending = post(base, '/api/command', { command: 'test.slow', timeoutMs: 10000 });
  await waitFor(() => bridge.status().bridge.pendingCommands === 1);
  extension.ws.close();

  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, 'extension_disconnected');
});

test('unknown devices are reported instead of guessing', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const extension = await connectExtension(bridge.port);
  t.after(() => extension.ws.close());
  await waitFor(() => bridge.connections.length === 1);

  const result = await post(base, '/api/command', { command: 'tabs.list', device: 'SomethingElse' });
  assert.equal(result.status, 404);
  assert.equal(result.body.error.code, 'unknown_device');
  assert.match(result.body.error.message, /TestBrowser/);
});

test('two browsers can be addressed by device name', async (t) => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  const base = `http://127.0.0.1:${bridge.port}`;
  t.after(() => bridge.close());

  const first = await connectExtension(bridge.port, { device: 'Chrome-macOS' });
  const second = await connectExtension(bridge.port, { device: 'Orion-iOS' });
  t.after(() => {
    first.ws.close();
    second.ws.close();
  });
  await waitFor(() => bridge.connections.length === 2);

  const targeted = await post(base, '/api/command', { command: 'whoami', device: 'Orion-iOS' });
  assert.equal(targeted.status, 200);
  assert.equal(targeted.body.result.params.device, undefined);

  const status = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
  assert.deepEqual(status.extensions.map((ext) => ext.device).sort(), ['Chrome-macOS', 'Orion-iOS']);
});
