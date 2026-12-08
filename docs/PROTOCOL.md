# Protocol

Everything is JSON. One port serves both HTTP (for clients) and WebSocket (for the extension).

```
client (CLI / agent)  ──HTTP──►  bridge  ◄──WebSocket──  extension  ◄──runtime messages──►  content script
```

Protocol version: **1**. The extension announces it as `?protocol=1` and in `client-hello`; the
bridge echoes it in the handshake.

## WebSocket endpoint

```
ws://<host>:<port>/extension?token=<token>&device=<name>&protocol=1&v=<extension version>
```

* The token is compared in constant time; a wrong token is answered with
  `HTTP/1.1 401 Unauthorized` and the socket is closed.
* `device` is only a label (default `unknown-browser`). It is how `--device` picks a browser when
  more than one is connected.

### Handshake

The bridge sends this immediately after the upgrade:

```json
{
  "type": "hello",
  "protocol": 1,
  "bridge": { "name": "freebuff-browser-bridge", "version": "0.1.0" },
  "pingIntervalMs": 20000
}
```

The extension answers with:

```json
{
  "type": "client-hello",
  "protocol": 1,
  "version": "0.1.0",
  "device": "Chrome-macOS",
  "browser": { "name": "Chrome", "version": "143.0.0.0", "platform": "macOS" },
  "capabilities": { "screenshots": true, "scripting": true, "eval": true, "tabs": true }
}
```

Until the extension has sent `client-hello`, the bridge still routes commands to it — the message
only fills in `status` metadata.

### Keepalive

The bridge sends an RFC 6455 ping frame every 20 s and terminates the socket when a ping is not
answered with a pong within 20 s (suspended browser or dead network). The extension also sends
`{"type":"ping"}` every 25 s, which keeps a Chrome MV3 service worker alive. `{"type":"pong"}` and
`ping` frames from the extension are ignored by the bridge.

## Command envelope

Bridge → extension:

```json
{
  "id": "c17",
  "type": "command",
  "command": "page.click",
  "params": { "ref": "e12" },
  "timeoutMs": 20000
}
```

Extension → bridge, exactly one answer per `id`:

```json
{ "id": "c17", "ok": true, "result": { "clicked": { "ref": "e12", "tag": "a" } } }
```

```json
{ "id": "c17", "ok": false, "error": { "code": "unknown_ref", "message": "Unknown ref \"e12\"…" } }
```

Rules:

* `result` is `null` when the command has nothing to return.
* Answers for unknown ids are ignored (a late answer after a timeout must not break anything).
* A command whose answer never arrives is abandoned after `timeoutMs` (default 20 000, clamped to
  250…180 000) and reported to the client as `504 timeout`.
* When the socket closes, every pending command on it is rejected with `503 extension_disconnected`.

## HTTP API

| Method | Path | Auth | Body / result |
| --- | --- | --- | --- |
| GET | `/` | no | status page (HTML) |
| GET | `/health` | no | `{ok, version, uptimeMs}` |
| GET | `/api/public` | no | `{ok, version, protocol, extensions, devices, uptimeMs}` |
| GET | `/api/status` | yes | bridge info + connected extensions |
| GET | `/api/tabs` | yes | same as `tabs.list` |
| POST | `/api/command` | yes | `{command, params?, timeoutMs?, device?}` |

Auth: `Authorization: Bearer <token>`, `x-freebuff-token: <token>` or `?token=<token>`.

Status codes: `200` ok, `400` bad request or command failed, `401` bad token, `404` unknown endpoint
or unknown device, `413` body too large (4 MiB), `503` no extension connected / bridge closed,
`504` timeout. Body shape is always:

```json
{ "ok": true, "result": {} }
{ "ok": false, "error": { "code": "no_extension", "message": "…", "details": null } }
```

## Extension internals

`background.js` receives the command, resolves the tab and, for `page.*`, forwards it to the content
script with a runtime message:

```js
{ type: 'freebuff:action', action: 'page.click', params: { ref: 'e12' } }
// answer: { ok: true, result: {…} } | { ok: false, error: { code, message } }
```

`{ type: 'freebuff:ping' }` is answered by the content script when it is alive; if nothing answers,
the background injects `src/content.js` and retries once.

The content script keeps refs in a `Map` plus a `WeakMap` from element to ref, so the same element
keeps the same ref across snapshots. Refs are never written into the page as attributes.

Actions implemented in the content script: `page.info`, `page.snapshot`, `page.text`, `page.html`,
`page.query`, `page.click`, `page.hover`, `page.type`, `page.press`, `page.select`, `page.scroll`,
`page.waitFor`, `page.history`.

Everything else (`tabs.*`, navigation, screenshots, `page.eval`) runs in the background where the
`tabs` and `scripting` APIs live.

## Compatibility notes

* **Chrome/Edge**: MV3 service worker. `tabs.sendMessage` needs `{frameId: 0}` to avoid answering
  from a sub-frame first.
* **Firefox**: MV3 with `background.scripts` (event page). `scripting.executeScript` gained `world`
  in Firefox 128; the extension retries without it.
* **Orion on iOS**: MV2 with a persistent background page and `browser.tabs.executeScript`; there is
  no `captureVisibleTab` and no `scripting` namespace.
