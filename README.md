# Freebuff Browser Bridge

**Let the Freebuff agent drive your browser** — open tabs, read pages, click, type, scroll,
screenshot. Chrome, Edge and Firefox on the desktop, Orion on iOS. Everything stays on your
machine: one small local bridge, one browser extension, no cloud, no accounts, no analytics.

> **Deutsch:** [README.de.md](README.de.md)

```
┌──────────────────┐   HTTP (localhost)   ┌────────────────┐   WebSocket   ┌───────────────────┐
│ Freebuff agent   │ ───────────────────► │ bridge/server  │ ◄──────────── │ browser extension │
│ or freebuff-browser CLI │  JSON commands │  (Node.js)     │  JSON commands│  + content script │
└──────────────────┘                      └────────────────┘               └─────────┬─────────┘
                                                                                     │ tabs API
                                                                                     ▼
                                                                          ┌───────────────────┐
                                                                          │ your real browser │
                                                                          └───────────────────┘
```

The bridge is the only thing that listens. The extension dials **out** to it, so no ports are
opened on your phone and nothing needs to be forwarded.

---

## What it can do

| Area | Commands |
| --- | --- |
| Tabs | list, open, close, focus |
| Navigation | go to URL, back, forward, reload |
| Reading | snapshot (text + numbered interactive elements), text, HTML, CSS query |
| Interaction | click, hover, type into inputs, press keys, choose `<select>` options, scroll |
| Waiting | wait for a selector or for text to appear |
| Extras | screenshot of the visible area, evaluate JavaScript (optional) |

A `snapshot` looks like this — agent-friendly, with stable refs you can click:

```
Example Domain
tab 3  https://example.com/  1280×800 · scroll 0/1200

── interactive elements (3) ──
  e1   h1       Example Domain
  e2   link     More information... → https://www.iana.org/domains/example
  e3   textbox  Search
```

```bash
freebuff-browser click e2
freebuff-browser type e3 "hello world" --enter
```

---

## Quick start

You need [Node.js](https://nodejs.org) 18 or newer. There is **nothing to install** — the bridge
uses only Node's standard library.

```bash
git clone https://github.com/<you>/freebuff-browser-bridge.git
cd freebuff-browser-bridge

node bridge/server.js
```

The bridge prints a token and keeps running:

```
  Freebuff Browser Bridge 0.1.0

  HTTP   http://127.0.0.1:8765
  WS     ws://127.0.0.1:8765/extension
  Token  4Kd9…  (saved in bridge/.token)
```

1. Build/load the extension for your browser (next section).
2. Open the extension's **Settings**, paste the WebSocket URL and the token, press **Save & connect**.
   The toolbar badge shows **ON** when it is connected.
3. In another terminal:

```bash
node bridge/cli.js status      # bridge + browser connected?
node bridge/cli.js open https://example.com
node bridge/cli.js snapshot
node bridge/cli.js click e2
```

Optional: `npm link` puts `freebuff-browser` on your `PATH`, so you can drop `node bridge/cli.js`.

---

## Install the extension

Build ready-to-load folders and zips with:

```bash
npm run build
# → dist/chrome/  dist/firefox/  dist/orion/
# → dist/freebuff-browser-<target>-0.1.0.zip
```

### Chrome / Edge (desktop)

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → choose `dist/chrome`.
3. Open the extension options and paste URL + token.

### Firefox (desktop)

1. `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
2. Pick `dist/firefox/manifest.json`.
3. Paste URL + token in the add-on settings.

Temporary add-ons disappear when Firefox restarts. For a permanent install, zip the folder and
sign it on [addons.mozilla.org](https://addons.mozilla.org/developers/) (or use
`about:config` → `xpinstall.signatures.required = false` in Developer Edition).

### Orion on iOS

Orion runs Chrome/Firefox extensions on WebKit. The phone cannot reach `127.0.0.1` on your
computer, so start the bridge for your local network:

```bash
node bridge/server.js --host 0.0.0.0
```

It prints an extra line such as `ws://192.168.1.24:8765/extension`. Then:

1. Copy `dist/freebuff-browser-orion-0.1.0.zip` to the phone (AirDrop, iCloud Drive, …).
2. Orion → **Settings → Extensions → Install from File** → pick the zip (an unzipped folder also works).
3. Enable the extension, open its settings, enter the `ws://192.168.x.x:8765/extension` URL and the token.
4. Phone and computer must be on the same Wi-Fi.

`--host 0.0.0.0` exposes the bridge to your whole LAN. The token protects it, but only do this on a
network you trust (see [Security](#security)).

---

## Commands

All commands take an optional `tabId` (default: the active tab) and an optional `device`
(the connected browser's name, when more than one is connected).

| Command | Parameters | Returns |
| --- | --- | --- |
| `tabs.list` | – | all tabs with id, title, url, active, pinned |
| `tabs.open` | `url`, `active?` | the new tab, after it loaded |
| `tabs.close` | `tabId?` | the closed tab |
| `tabs.activate` | `tabId` | the focused tab |
| `page.navigate` | `url` | tab after load |
| `page.back` / `page.forward` / `page.reload` | – | tab after the navigation |
| `page.info` | – | url, title, viewport, scroll position, focused element |
| `page.snapshot` | `maxElements?`, `maxChars?`, `includeElements?`, `includeHidden?` | text + elements with refs |
| `page.text` | `maxChars?` | visible text |
| `page.html` | `maxChars?`, `selector?` | HTML |
| `page.query` | `selector`, `all?` | matching elements with text + attributes |
| `page.click` | `ref` **or** `selector` | clicked element, whether it navigated |
| `page.hover` | `ref` or `selector` | hovered element |
| `page.type` | `ref`/`selector`, `text`, `clear?`, `submit?` | new value, whether the form was submitted |
| `page.press` | `key`, `ref?`/`selector?` | pressed key, whether Enter submitted |
| `page.select` | `ref`/`selector`, `value` | the chosen option |
| `page.scroll` | `direction`: `up`/`down`/`top`/`bottom`/`left`/`right`, `amount?`, `ref?` | scroll position |
| `page.waitFor` | `selector?` **or** `text`, `timeoutMs?` | found + elapsed time |
| `page.screenshot` | `format?` | `dataUrl` of the visible area |
| `page.eval` | `expression` | the value (needs the setting enabled) |
| `bridge.ping`, `system.info` | – | health and capabilities |

A `ref` is a stable handle like `e12` from `page.snapshot`; a `selector` is any CSS selector —
`text=Sign in` also works for matching by visible text. Refs survive re-snapshots and are
invalidated only when the element leaves the page.

---

## CLI

```bash
freebuff-browser status
freebuff-browser tabs
freebuff-browser open https://github.com            # --background for a background tab
freebuff-browser focus 42
freebuff-browser close 42

freebuff-browser go https://news.ycombinator.com
freebuff-browser back | forward | reload

freebuff-browser snapshot            # --json for machines, --all to include hidden elements
freebuff-browser text                # --max-chars 40000
freebuff-browser query "article h2" --all

freebuff-browser click e12
freebuff-browser hover e7
freebuff-browser type e3 "hello" --enter
freebuff-browser press Escape
freebuff-browser select e5 "Germany"
freebuff-browser scroll down --amount 900
freebuff-browser wait "#results" --timeout 15000

freebuff-browser shot page.png
freebuff-browser eval "document.title"
freebuff-browser raw page.snapshot '{"maxElements":20}'
```

Global options: `--tab <id>`, `--device <name>`, `--json`, `--timeout <ms>`,
`--url <bridge-url>`, `--token <token>`.

Environment: `FREEBUFF_BRIDGE_URL`, `FREEBUFF_BRIDGE_TOKEN` (the CLI otherwise reads
`bridge/.token`).

Exit code is `0` on success, `1` on a failed command, `2` on wrong usage — handy in scripts.

---

## HTTP API

The bridge is a plain HTTP server, so anything that can do a request can drive the browser.

```bash
TOKEN=$(cat bridge/.token)

curl -s localhost:8765/api/status -H "Authorization: Bearer $TOKEN"

curl -s localhost:8765/api/command \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"command":"page.click","params":{"ref":"e2"}}'
```

| Endpoint | Purpose |
| --- | --- |
| `GET /` | small status page (no token needed, shows only whether a browser is connected) |
| `GET /health` | liveness |
| `GET /api/public` | version, protocol, number of connected browsers |
| `GET /api/status` | bridge + connected browsers (auth) |
| `GET /api/tabs` | shortcut for `tabs.list` (auth) |
| `POST /api/command` | `{command, params, timeoutMs?, device?}` (auth) |

Every answer is `{ "ok": true, "result": … }` or `{ "ok": false, "error": { "code", "message" } }`
with a matching HTTP status (`401` unauthorized, `503` no browser connected, `504` timeout).

Using it from another program is the same three lines: send a command, read `result`.
[docs/AGENT.md](docs/AGENT.md) has a ready-to-paste brief for an agent.

---

## Security

* **The bridge listens on `127.0.0.1` by default.** Nothing outside your machine can reach it.
* **Every request needs the token** (`Authorization: Bearer …`, `?token=…`, or `x-freebuff-token`).
  It is generated on first start, stored in `bridge/.token` (chmod 600, git-ignored) and compared in
  constant time.
* **The extension only talks to the URL you configure.** It sends no telemetry and loads no remote code.
* `--host 0.0.0.0` is for phones. It exposes the port to your LAN; the token still gates it, but
  use it only on networks you trust and stop the bridge when you are done.
* **`page.eval` can be switched off** in the extension settings. Then the agent can only use the
  DOM commands.
* The popup keeps a log of the last 20 commands, stored locally, so you can see what happened.
* Host permissions are `<all_urls>` because the agent must be able to read the page you point it at.
  Narrow them in the manifest if you only want specific sites.

---

## Troubleshooting

**`status` says `no_extension`**
The extension is not connected. Open the extension popup: it shows the state and the last error.
Usually the token does not match (`cat bridge/.token`), the URL is wrong for the port you started,
or the bridge is not running.

**Badge is off and the popup says "Bridge not reachable"**
Only one process can own port 8765. Check the port in the extension settings against the bridge
banner. With `--host 0.0.0.0` on a phone, use the LAN address, not `127.0.0.1`.

**Firefox: the connection drops after a while**
Firefox suspends idle background pages. The extension wakes itself up once a minute and
reconnects; the popup shows `connecting` in the meantime.

**A page cannot be controlled**
`chrome://`, `about:`, the Web Store and PDF viewers are off limits to extensions. `page.snapshot`
returns a clear `unsupported_page` error there.

**Clicks do nothing on very custom sites**
Some frameworks only react to trusted events. Try `page.press`, `page.eval` (with the setting on),
or click the element by selector instead of by ref.

**Screenshot says "unsupported"**
Orion on iOS does not expose `captureVisibleTab`. Desktop browsers do.

---

## Limitations

* The content script works in the **top frame** only — clicks inside cross-origin iframes are not targeted.
* No network interception, request mocking or full-page screenshots: that would need the
  Chrome DevTools protocol, which Firefox and Orion do not provide.
* `page.eval` can be blocked by a page's Content-Security-Policy. The DOM commands keep working.
* No file-upload picker, no cookie or password access — by design.
* iOS: screenshots and `page.eval` are unavailable; everything else works.

Ideas for later: an options screen per site, a `page.download` command, an MCP wrapper,
a record/replay mode.

---

## Repository layout

```
bridge/
  server.js      HTTP + WebSocket server, token, command routing
  ws.js          minimal RFC 6455 WebSocket implementation (no dependencies)
  cli.js         the freebuff-browser command
extension/
  manifest.chrome.json / manifest.firefox.json / manifest.orion.json
  src/background.js   connection, tabs, command dispatch
  src/content.js      page snapshot, click, type, scroll, wait
  src/popup.*         toolbar UI
  src/options.*       settings
scripts/
  build.mjs      dist/ folders + zips for each browser
  make-icons.mjs generates the icons
  png.mjs        PNG + ZIP writer (no dependencies)
test/
  bridge.test.mjs  protocol tests against a mock extension
docs/
  AGENT.md       how an agent should use this
  PROTOCOL.md    the wire protocol
```

Run the tests with `npm test` — they start a real bridge on a random port and talk to it over a
real WebSocket, no dependencies.

## License

[MIT](LICENSE)
