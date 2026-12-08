// A very small RFC 6455 WebSocket server: no dependencies, text frames only.
// Enough for one job: let a browser extension talk to this process on localhost/LAN.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export const DEFAULT_MAX_PAYLOAD = 8 * 1024 * 1024;

export class WsSocket extends EventEmitter {
  constructor(socket, { maxPayload = DEFAULT_MAX_PAYLOAD, info = null } = {}) {
    super();
    this.socket = socket;
    this.info = info;
    this.maxPayload = maxPayload;
    this.readyState = 'open';
    this.isAlive = true;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    // Never let an unhandled 'error' event take the process down.
    this.on('error', () => {});

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (chunk) => this.push(chunk));
    socket.on('end', () => this._teardown(1006, 'peer ended'));
    socket.on('close', () => this._teardown(1006, 'closed'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._teardown(1006, err.message);
    });
  }

  /** Feed raw bytes from the TCP socket. */
  push(chunk) {
    if (this.readyState !== 'open') return;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    try {
      while (this._readFrame()) {
        /* keep parsing */
      }
    } catch (err) {
      this.emit('error', err);
      this.close(1009, 'protocol error');
    }
  }

  _readFrame() {
    const buf = this._buffer;
    if (buf.length < 2) return false;

    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buf.length < 4) return false;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return false;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) throw new Error(`frame too large (${big} bytes)`);
      length = Number(big);
      offset = 10;
    }
    if (length > this.maxPayload) throw new Error(`frame too large (${length} bytes)`);

    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return false;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return false;

    let payload = buf.subarray(offset, offset + length);
    if (masked) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
    }
    this._buffer = buf.subarray(offset + length);
    this._handleFrame(fin, opcode, payload);
    return true;
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OP_PING) {
      this._send(OP_PONG, payload);
      return;
    }
    if (opcode === OP_PONG) {
      this.isAlive = true;
      return;
    }
    if (opcode === OP_CLOSE) {
      this.close(1000, '');
      return;
    }
    if (opcode === OP_CONT) {
      if (!this._fragmentOpcode) return;
      this._fragments.push(payload);
      if (!fin) return;
      const data = Buffer.concat(this._fragments);
      const op = this._fragmentOpcode;
      this._fragments = [];
      this._fragmentOpcode = 0;
      this._emitMessage(op, data);
      return;
    }
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
      }
    }
  }

  _emitMessage(opcode, data) {
    if (opcode !== OP_TEXT) return; // protocol is JSON text only
    this.emit('message', data.toString('utf8'));
  }

  _send(opcode, payload) {
    if (this.readyState !== 'open' || !this.socket.writable) return false;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch (err) {
      this.emit('error', err);
      return false;
    }
  }

  send(text) {
    return this._send(OP_TEXT, Buffer.from(String(text), 'utf8'));
  }

  ping() {
    return this._send(OP_PING, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== 'open') return;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._send(OP_CLOSE, payload); // must happen while still "open"
    this.readyState = 'closing';
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    setTimeout(() => this.socket.destroy(), 1000).unref?.();
    this._teardown(code, reason);
  }

  terminate() {
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this._teardown(1006, 'terminated');
  }

  _teardown(code, reason) {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.emit('close', { code, reason });
  }
}

/**
 * Attach a WebSocket endpoint to an existing http.Server.
 *
 * @param {import('node:http').Server} server
 * @param {object} options
 * @param {string} [options.path]        pathname that accepts upgrades
 * @param {Function} [options.verify]    ({url, req}) => info | false | throws
 * @param {Function} [options.onConnection] (ws, info) => void
 */
export function attachWebSocket(server, { path = '/extension', verify, onConnection } = {}) {
  const onUpgrade = (req, socket, head) => {
    socket.on('error', () => {});

    const reject = (status, message) => {
      const body = Buffer.from(`${message}\n`, 'utf8');
      try {
        socket.write(
          `HTTP/1.1 ${status} ${statusText(status)}\r\n` +
            'Connection: close\r\n' +
            'Content-Type: text/plain; charset=utf-8\r\n' +
            `Content-Length: ${body.length}\r\n\r\n`,
        );
        socket.write(body);
      } catch {
        /* ignore */
      }
      socket.destroy();
    };

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return reject(400, 'Bad request');
    }
    if (url.pathname !== path) return reject(404, `Unknown WebSocket path: ${url.pathname}`);
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      return reject(400, 'Expected a WebSocket upgrade');
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) return reject(400, 'Missing Sec-WebSocket-Key');

    let info = {};
    if (verify) {
      try {
        info = verify({ url, req });
        if (info === false) info = null;
      } catch (err) {
        return reject(401, err?.message || 'Unauthorized');
      }
      if (!info) return reject(401, 'Unauthorized');
    }

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    } catch {
      socket.destroy();
      return;
    }

    const ws = new WsSocket(socket, { info });
    if (head && head.length) ws.push(head);
    onConnection?.(ws, info);
  };

  server.on('upgrade', onUpgrade);
  return () => server.off('upgrade', onUpgrade);
}

function statusText(status) {
  return (
    { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status] || 'Error'
  );
}
