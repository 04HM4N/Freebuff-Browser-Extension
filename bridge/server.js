#!/usr/bin/env node
// Freebuff Browser Bridge
// Local HTTP + WebSocket server. The browser extension dials in, local clients
// (the Freebuff agent, the CLI, curl) send commands over HTTP.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachWebSocket } from './ws.js';

export const VERSION = '0.1.0';
export const PROTOCOL = 1;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOKEN_FILE = path.join(HERE, '.token');
const DEFAULT_COMMAND_TIMEOUT = 20000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export class BridgeError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

function readToken(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

function ensureToken({ token, tokenFile = DEFAULT_TOKEN_FILE }) {
  if (token) return { token, source: 'option' };
  if (process.env.FREEBUFF_BRIDGE_TOKEN) {
    return { token: process.env.FREEBUFF_BRIDGE_TOKEN.trim(), source: 'env' };
  }
  const existing = readToken(tokenFile);
  if (existing) return { token: existing, source: tokenFile };
  const generated = randomBytes(18).toString('base64url');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, `${generated}\n`, { mode: 0o600 });
  } catch {
    /* read-only checkout: keep the token in memory only */
  }
  return { token: generated, source: tokenFile, created: true };
}

function lanAddresses() {
  const out = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push({ iface, address: addr.address });
    }
  }
  return out;
}

function sendJson(res, status, body) {
  const data = Buffer.from(`${JSON.stringify(body, null, 2)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  res.end(data);
}

function sendHtml(res, status, html) {
  const data = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BridgeError('payload_too_large', 'Request body is too large', 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError('bad_json', 'Request body is not valid JSON', 400);
  }
}

function errorBody(err) {
  const status = err instanceof BridgeError ? err.status : 500;
  const body = {
    ok: false,
    error: {
      code: err?.code || 'internal_error',
      message: err?.message || 'Unexpected bridge error',
    },
  };
  if (err?.details !== undefined) body.error.details = err.details;
  return { status, body };
}

/* ------------------------------------------------------------------ *
 * bridge
 * ------------------------------------------------------------------ */

export async function startBridge(options = {}) {
  const host = options.host || process.env.FREEBUFF_BRIDGE_HOST || '127.0.0.1';
  const port = Number(options.port ?? process.env.FREEBUFF_BRIDGE_PORT ?? 8765);
  const quiet = Boolean(options.quiet);
  const verbose = Boolean(options.verbose);
  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  const { token, source: tokenSource } = ensureToken({
    token: options.token,
    tokenFile: options.tokenFile || process.env.FREEBUFF_TOKEN_FILE || DEFAULT_TOKEN_FILE,
  });

  const startedAt = Date.now();
  const connections = new Map(); // connectionId -> record
  const pending = new Map(); // commandId -> { resolve, reject, timer, connection }
  let seq = 0;
  let connectionSeq = 0;
  let closed = false;

  function pickConnection(device) {
    const list = [...connections.values()].filter((c) => c.ws.readyState === 'open');
    if (!list.length) return null;
    if (device) {
      const match = list.find(
        (c) => c.device === device || c.device.toLowerCase() === String(device).toLowerCase(),
      );
      if (!match) {
        throw new BridgeError(
          'unknown_device',
          `No connected browser called "${device}". Connected: ${list.map((c) => c.device).join(', ')}`,
          404,
        );
      }
      return match;
    }
    return list.sort((a, b) => b.connectedAt - a.connectedAt)[0];
  }

  function runCommand(command, params = {}, { timeoutMs, device } = {}) {
    if (closed) {
      return Promise.reject(new BridgeError('bridge_closed', 'The bridge is shutting down', 503));
    }
    if (typeof command !== 'string' || !command.trim()) {
      return Promise.reject(new BridgeError('bad_request', 'A "command" string is required', 400));
    }
    let connection;
    try {
      connection = pickConnection(device);
    } catch (err) {
      return Promise.reject(err);
    }
    if (!connection) {
      return Promise.reject(
        new BridgeError(
          'no_extension',
          'No browser extension is connected. Open your browser with the Freebuff Browser extension installed and check the token in its settings.',
          503,
        ),
      );
    }
    const timeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT, 250), 180000);
    const id = `c${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new BridgeError(
            'timeout',
            `The extension did not answer "${command}" within ${timeout} ms`,
            504,
          ),
        );
      }, timeout);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, connection, command });
      const sent = connection.ws.send(
        JSON.stringify({ id, type: 'command', command, params, timeoutMs: timeout }),
      );
      if (!sent) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new BridgeError('send_failed', 'Could not reach the extension connection', 503));
      }
    });
  }

  function onExtensionMessage(connection, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'client-hello') {
      connection.browser = msg.browser || connection.browser;
      connection.capabilities = Array.isArray(msg.capabilities) ? msg.capabilities : [];
      connection.device = msg.device || connection.device;
      if (verbose) log(`[bridge] hello from ${connection.device}`);
      return;
    }
    if (msg.type === 'pong' || msg.type === 'ping') return;

    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result === undefined ? null : msg.result);
      } else {
        const error = msg.error || {};
        entry.reject(
          new BridgeError(error.code || 'command_failed', error.message || 'Command failed', 400),
        );
      }
    }
  }

  function statusPayload() {
    return {
      ok: true,
      bridge: {
        name: 'freebuff-browser-bridge',
        version: VERSION,
        protocol: PROTOCOL,
        startedAt: new Date(startedAt).toISOString(),
        uptimeMs: Date.now() - startedAt,
        host,
        port: address()?.port ?? port,
        pendingCommands: pending.size,
      },
      extensions: [...connections.values()].map((c) => ({
        id: c.id,
        device: c.device,
        browser: c.browser,
        capabilities: c.capabilities,
        connectedAt: new Date(c.connectedAt).toISOString(),
        protocol: c.protocol,
      })),
    };
  }

  const server = http.createServer(async (req, res) => {
    const startedRequest = Date.now();
    res.on('finish', () => {
      if (verbose) {
        const ms = Date.now() - startedRequest;
        log(`[bridge] ${req.method} ${req.url?.split('?')[0]} ${res.statusCode} ${ms}ms`);
      }
    });

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'Bad URL' } });
    }

    const isAuthorized = () => {
      const header = req.headers.authorization;
      let provided = '';
      if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
        provided = header.slice(7).trim();
      } else if (typeof req.headers['x-freebuff-token'] === 'string') {
        provided = req.headers['x-freebuff-token'].trim();
      } else {
        provided = url.searchParams.get('token') || '';
      }
      return safeEqual(provided, token);
    };

    const requireAuth = () => {
      if (isAuthorized()) return true;
      sendJson(res, 401, {
        ok: false,
        error: {
          code: 'unauthorized',
          message:
            'Missing or invalid token. Send "Authorization: Bearer <token>" (the token is printed by the bridge and stored in bridge/.token).',
        },
      });
      return false;
    };

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return sendHtml(res, 200, dashboardHtml(statusPayload()));
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, version: VERSION, uptimeMs: Date.now() - startedAt });
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/public') {
        const status = statusPayload();
        return sendJson(res, 200, {
          ok: true,
          version: VERSION,
          protocol: PROTOCOL,
          extensions: status.extensions.length,
          devices: status.extensions.map((e) => e.device),
          uptimeMs: status.bridge.uptimeMs,
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        if (!requireAuth()) return;
        return sendJson(res, 200, statusPayload());
      }
      if (req.method === 'GET' && url.pathname === '/api/tabs') {
        if (!requireAuth()) return;
        const result = await runCommand('tabs.list', {}, { device: url.searchParams.get('device') });
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'POST' && url.pathname === '/api/command') {
        if (!requireAuth()) return;
        const body = await readBody(req);
        const result = await runCommand(body.command, body.params || {}, {
          timeoutMs: body.timeoutMs,
          device: body.device || url.searchParams.get('device'),
        });
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(405, { allow: 'GET, POST' }).end();
        return;
      }
      return sendJson(res, 404, {
        ok: false,
        error: { code: 'not_found', message: `Unknown endpoint: ${req.method} ${url.pathname}` },
      });
    } catch (err) {
      const { status, body } = errorBody(err);
      if (status >= 500 && !quiet) console.error('[bridge] error:', err?.message || err);
      return sendJson(res, status, body);
    }
  });

  const detach = attachWebSocket(server, {
    path: '/extension',
    verify: ({ url }) => {
      const provided = url.searchParams.get('token') || '';
      if (!safeEqual(provided, token)) throw new Error('Invalid token');
      return {
        device: url.searchParams.get('device') || 'unknown-browser',
        protocol: Number(url.searchParams.get('protocol')) || 0,
      };
    },
    onConnection: (ws, info) => {
      const connection = {
        id: `x${++connectionSeq}`,
        ws,
        device: info.device,
        protocol: info.protocol,
        browser: null,
        capabilities: [],
        connectedAt: Date.now(),
        lastPing: Date.now(),
      };
      connections.set(connection.id, connection);
      log(`[bridge] extension connected: ${connection.device} (${connection.id})`);

      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL,
          bridge: { name: 'freebuff-browser-bridge', version: VERSION },
          pingIntervalMs: 20000,
        }),
      );

      // Standard liveness check: a ping that is not answered with a pong by the
      // next tick means the socket is a zombie (suspended browser, dead network).
      const pinger = setInterval(() => {
        if (ws.readyState !== 'open') return;
        if (!ws.isAlive) {
          ws.terminate();
          return;
        }
        ws.isAlive = false;
        ws.ping();
      }, 20000);
      pinger.unref?.();

      ws.on('message', (raw) => {
        onExtensionMessage(connection, raw);
      });
      ws.on('close', () => {
        if (pinger) clearInterval(pinger);
        connections.delete(connection.id);
        log(`[bridge] extension disconnected: ${connection.device} (${connection.id})`);
        for (const [id, entry] of pending) {
          if (entry.connection !== connection) continue;
          pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(
            new BridgeError(
              'extension_disconnected',
              'The browser extension disconnected while the command was running',
              503,
            ),
          );
        }
      });
    },
  });

  function address() {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr : null;
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const bound = address();
  const boundPort = bound?.port ?? port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  if (!quiet) {
    console.log('');
    console.log(`  Freebuff Browser Bridge ${VERSION}`);
    console.log('');
    console.log(`  HTTP   http://${displayHost}:${boundPort}`);
    console.log(`  WS     ws://${displayHost}:${boundPort}/extension`);
    if (host === '0.0.0.0' || host === '::') {
      for (const net of lanAddresses()) {
        console.log(`         ws://${net.address}:${boundPort}/extension   (${net.iface}, for phones)`);
      }
    }
    console.log(`  Token  ${token}`);
    console.log(`         saved in ${tokenSource}`);
    console.log('');
    console.log('  Paste the token into the extension settings, then open any page.');
    console.log('  Stop the bridge with Ctrl+C.');
    console.log('');
  }

  return {
    server,
    port: boundPort,
    host,
    token,
    version: VERSION,
    get connections() {
      return [...connections.values()];
    },
    status: statusPayload,
    command: (command, params, opts) => runCommand(command, params, opts),
    close: async () => {
      if (closed) return;
      closed = true;
      detach();
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new BridgeError('bridge_closed', 'Bridge shut down', 503));
      }
      pending.clear();
      for (const connection of connections.values()) connection.ws.close(1001, 'bridge stopped');
      connections.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/* ------------------------------------------------------------------ *
 * status page
 * ------------------------------------------------------------------ */

function dashboardHtml(status) {
  const devices = status.extensions.length
    ? status.extensions.map((e) => `<li><b>${escapeHtml(e.device)}</b> — ${escapeHtml(e.browser?.name || 'unknown')} ${escapeHtml(e.browser?.version || '')}</li>`).join('')
    : '<li class="off">no browser connected</li>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Freebuff Browser Bridge</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #0b0d12; color: #e6e9f0;
    font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: min(520px, calc(100vw - 48px)); padding: 28px 30px; border-radius: 18px;
    background: linear-gradient(180deg, #141824, #10131c); border: 1px solid #232a3b;
    box-shadow: 0 24px 60px rgba(0,0,0,.45); }
  h1 { margin: 0 0 4px; font-size: 19px; letter-spacing: -.01em; }
  .sub { margin: 0 0 22px; color: #8b94a7; font-size: 13px; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 8px;
    background: #33405c; box-shadow: 0 0 0 3px rgba(110,168,254,.12); }
  .dot.on { background: #4ade80; box-shadow: 0 0 0 3px rgba(74,222,128,.18); }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .1em; color: #7c869c; margin: 22px 0 8px; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  pre { background: #0b0e15; border: 1px solid #1e2534; border-radius: 10px; padding: 12px 14px; overflow-x: auto; color: #b9c4da; }
  ul { margin: 0; padding-left: 18px; color: #c3cbdb; }
  li.off { color: #6b7488; }
  a { color: #8ab4ff; }
</style></head>
<body><main>
  <h1>Freebuff Browser Bridge</h1>
  <p class="sub">v${escapeHtml(status.bridge.version)} · protocol ${status.bridge.protocol} · uptime ${Math.round(status.bridge.uptimeMs / 1000)}s</p>
  <p><span class="dot${status.extensions.length ? ' on' : ''}"></span>${status.extensions.length ? `${status.extensions.length} browser(s) connected` : 'waiting for a browser'}</p>
  <ul>${devices}</ul>
  <h2>Try it</h2>
  <pre>node bridge/cli.js status
node bridge/cli.js open https://example.com
node bridge/cli.js snapshot</pre>
  <p class="sub">This server listens on ${escapeHtml(String(status.bridge.host))}:${escapeHtml(String(status.bridge.port))} and only talks to your machine unless you started it with <code>--host 0.0.0.0</code>.</p>
</main></body></html>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/* ------------------------------------------------------------------ *
 * cli entry point
 * ------------------------------------------------------------------ */

export function parseServerArgs(argv) {
  const out = {
    host: '127.0.0.1',
    port: 8765,
    token: '',
    tokenFile: '',
    quiet: false,
    verbose: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--port' || arg === '-p') out.port = Number(next());
    else if (arg === '--host' || arg === '-H') out.host = next();
    else if (arg === '--token' || arg === '-t') out.token = next();
    else if (arg === '--token-file') out.tokenFile = next();
    else if (arg === '--quiet' || arg === '-q') out.quiet = true;
    else if (arg === '--verbose' || arg === '-v') out.verbose = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function serverHelp() {
  return `Freebuff Browser Bridge ${VERSION}

Usage: node bridge/server.js [options]

Options:
  -p, --port <n>        HTTP + WebSocket port (default 8765)
  -H, --host <addr>     bind address (default 127.0.0.1, use 0.0.0.0 for phones)
  -t, --token <token>   fix the token instead of reusing/creating bridge/.token
      --token-file <f>  read/write the token from this file
  -v, --verbose         log every request and connection event
  -q, --quiet           no banner and no logs
  -h, --help            show this help

Environment: FREEBUFF_BRIDGE_HOST, FREEBUFF_BRIDGE_PORT, FREEBUFF_BRIDGE_TOKEN,
             FREEBUFF_TOKEN_FILE
`;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const args = parseServerArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(serverHelp());
    process.exit(0);
  }
  startBridge(args).then((bridge) => {
    const shutdown = async (signal) => {
      if (!args.quiet) console.log(`\n[bridge] ${signal}, shutting down…`);
      await bridge.close();
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }).catch((err) => {
    const reason = err?.code === 'EADDRINUSE'
      ? `Port ${args.port} is already in use. Start with --port <other> or stop the other process.`
      : err?.message || String(err);
    console.error(`[bridge] failed to start: ${reason}`);
    process.exit(1);
  });
}
