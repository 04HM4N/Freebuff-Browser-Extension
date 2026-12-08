# Freebuff Browser Bridge

**Freebuff steuert deinen Browser** — Tabs öffnen, Seiten lesen, klicken, tippen, scrollen,
Screenshots machen. Chrome, Edge und Firefox am PC, Orion auf dem iPhone/iPad. Alles bleibt auf
deinem Rechner: eine kleine lokale Bridge, eine Browser-Extension, keine Cloud, keine Konten,
keine Analytics, keine externen Dienste.

> **English:** [README.md](README.md)

```
┌──────────────────┐   HTTP (localhost)   ┌────────────────┐   WebSocket   ┌───────────────────┐
│ Freebuff-Agent   │ ───────────────────► │ bridge/server  │ ◄──────────── │ Browser-Extension │
│ oder freebuff-browser CLI │ JSON-Befehle│  (Node.js)     │  JSON-Befehle │  + Content-Script │
└──────────────────┘                      └────────────────┘               └─────────┬─────────┘
                                                                                     │ Tabs-API
                                                                                     ▼
                                                                          ┌───────────────────┐
                                                                          │ dein echter Browser│
                                                                          └───────────────────┘
```

Nur die Bridge lauscht auf einem Port. Die Extension verbindet sich **nach außen** zu ihr — auf dem
Handy muss also nichts freigegeben oder weitergeleitet werden.

---

## Was er kann

| Bereich | Befehle |
| --- | --- |
| Tabs | auflisten, öffnen, schließen, fokussieren |
| Navigation | URL öffnen, zurück, vorwärts, neu laden |
| Lesen | Snapshot (Text + nummerierte klickbare Elemente), Text, HTML, CSS-Abfrage |
| Bedienen | klicken, hovern, in Felder tippen, Tasten drücken, `<select>` wählen, scrollen |
| Warten | auf Selektor oder auf Text warten |
| Extras | Screenshot des sichtbaren Bereichs, JavaScript auswerten (abschaltbar) |

Ein `snapshot` sieht so aus — gemacht für Agenten, mit stabilen Refs zum Klicken:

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
freebuff-browser type e3 "hallo welt" --enter
```

---

## Schnellstart

Du brauchst [Node.js](https://nodejs.org) 18 oder neuer. Es gibt **nichts zu installieren** — die
Bridge nutzt ausschließlich Node-Standardbibliotheken.

```bash
git clone https://github.com/<du>/freebuff-browser-bridge.git
cd freebuff-browser-bridge

node bridge/server.js
```

Die Bridge zeigt einen Token und läuft weiter:

```
  Freebuff Browser Bridge 0.1.0

  HTTP   http://127.0.0.1:8765
  WS     ws://127.0.0.1:8765/extension
  Token  4Kd9…  (gespeichert in bridge/.token)
```

1. Extension für deinen Browser bauen/laden (nächster Abschnitt).
2. In den **Einstellungen** der Extension die WebSocket-URL und den Token eintragen,
   **Save & connect** drücken. Das Badge in der Toolbar zeigt **ON**, wenn es verbunden ist.
3. In einem zweiten Terminal:

```bash
node bridge/cli.js status      # Bridge und Browser verbunden?
node bridge/cli.js open https://example.com
node bridge/cli.js snapshot
node bridge/cli.js click e2
```

Optional: `npm link` legt `freebuff-browser` in den `PATH`, dann reicht `freebuff-browser` statt
`node bridge/cli.js`.

---

## Extension installieren

Fertige Ordner und ZIPs bauen:

```bash
npm run build
# → dist/chrome/  dist/firefox/  dist/orion/
# → dist/freebuff-browser-<ziel>-0.1.0.zip
```

### Chrome / Edge (PC)

1. `chrome://extensions` → **Entwicklermodus** einschalten.
2. **Entpackte Erweiterung laden** → Ordner `dist/chrome` wählen.
3. Extension-Einstellungen öffnen, URL und Token eintragen.

### Firefox (PC)

1. `about:debugging#/runtime/this-firefox` → **Temporäre Erweiterung laden…**
2. `dist/firefox/manifest.json` auswählen.
3. URL und Token in den Einstellungen eintragen.

Temporäre Erweiterungen verschwinden beim Neustart von Firefox. Dauerhaft geht es über ein ZIP und
die Signatur auf [addons.mozilla.org](https://addons.mozilla.org/developers/) (oder in der
Developer Edition mit `xpinstall.signatures.required = false`).

### Orion auf iOS

Orion führt Chrome-Erweiterungen auf WebKit aus. Das iPhone kommt nicht an `127.0.0.1` deines
Rechners, also starte die Bridge fürs lokale Netzwerk:

```bash
node bridge/server.js --host 0.0.0.0
```

Sie zeigt dann zusätzlich eine Zeile wie `ws://192.168.1.24:8765/extension`. Weiter:

1. `dist/freebuff-browser-orion-0.1.0.zip` aufs Handy kopieren (AirDrop, iCloud Drive, …).
2. Orion → **Settings → Extensions → Install from File** → ZIP auswählen (ein entpackter Ordner geht auch).
3. Extension aktivieren, in den Einstellungen `ws://192.168.x.x:8765/extension` und den Token eintragen.
4. Handy und Rechner müssen im selben WLAN sein.

`--host 0.0.0.0` macht die Bridge im ganzen LAN erreichbar. Der Token schützt sie, aber nutze das
nur in einem Netzwerk, dem du vertraust (siehe [Sicherheit](#sicherheit)).

---

## Befehle

Alle Befehle nehmen optional `tabId` (Standard: aktiver Tab) und `device` (Name des verbundenen
Browsers, wenn mehrere gleichzeitig verbunden sind).

| Befehl | Parameter | Ergebnis |
| --- | --- | --- |
| `tabs.list` | – | alle Tabs mit ID, Titel, URL, aktiv, angepinnt |
| `tabs.open` | `url`, `active?` | der neue Tab, nach dem Laden |
| `tabs.close` | `tabId?` | der geschlossene Tab |
| `tabs.activate` | `tabId` | der fokussierte Tab |
| `page.navigate` | `url` | Tab nach dem Laden |
| `page.back` / `page.forward` / `page.reload` | – | Tab nach der Navigation |
| `page.info` | – | URL, Titel, Viewport, Scrollposition, fokussiertes Element |
| `page.snapshot` | `maxElements?`, `maxChars?`, `includeElements?`, `includeHidden?` | Text + Elemente mit Refs |
| `page.text` | `maxChars?` | sichtbarer Text |
| `page.html` | `maxChars?`, `selector?` | HTML |
| `page.query` | `selector`, `all?` | passende Elemente mit Text und Attributen |
| `page.click` | `ref` **oder** `selector` | geklicktes Element, ob navigiert wurde |
| `page.hover` | `ref` oder `selector` | gehover­tes Element |
| `page.type` | `ref`/`selector`, `text`, `clear?`, `submit?` | neuer Wert, ob abgeschickt wurde |
| `page.press` | `key`, `ref?`/`selector?` | gedrückte Taste, ob Enter abgeschickt hat |
| `page.select` | `ref`/`selector`, `value` | gewählte Option |
| `page.scroll` | `direction`: `up`/`down`/`top`/`bottom`/`left`/`right`, `amount?`, `ref?` | Scrollposition |
| `page.waitFor` | `selector?` **oder** `text`, `timeoutMs?` | gefunden + Dauer |
| `page.screenshot` | `format?` | `dataUrl` des sichtbaren Bereichs |
| `page.eval` | `expression` | Rückgabewert (Einstellung muss aktiv sein) |
| `bridge.ping`, `system.info` | – | Status und Fähigkeiten |

Ein `ref` ist ein stabiler Griff wie `e12` aus `page.snapshot`; ein `selector` ist jeder
CSS-Selektor — `text=Anmelden` sucht nach sichtbarem Text. Refs überleben neue Snapshots und werden
nur ungültig, wenn das Element die Seite verlässt.

---

## CLI

```bash
freebuff-browser status
freebuff-browser tabs
freebuff-browser open https://github.com            # --background für einen Hintergrund-Tab
freebuff-browser focus 42
freebuff-browser close 42

freebuff-browser go https://news.ycombinator.com
freebuff-browser back | forward | reload

freebuff-browser snapshot            # --json für Maschinen, --all auch versteckte Elemente
freebuff-browser text                # --max-chars 40000
freebuff-browser query "article h2" --all

freebuff-browser click e12
freebuff-browser hover e7
freebuff-browser type e3 "hallo" --enter
freebuff-browser press Escape
freebuff-browser select e5 "Deutschland"
freebuff-browser scroll down --amount 900
freebuff-browser wait "#ergebnisse" --timeout 15000

freebuff-browser shot seite.png
freebuff-browser eval "document.title"
freebuff-browser raw page.snapshot '{"maxElements":20}'
```

Globale Optionen: `--tab <id>`, `--device <name>`, `--json`, `--timeout <ms>`,
`--url <bridge-url>`, `--token <token>`.

Umgebung: `FREEBUFF_BRIDGE_URL`, `FREEBUFF_BRIDGE_TOKEN` (sonst liest die CLI `bridge/.token`).

Exit-Code `0` bei Erfolg, `1` bei fehlgeschlagenem Befehl, `2` bei falscher Benutzung — praktisch
für Skripte.

---

## HTTP-API

Die Bridge ist ein normaler HTTP-Server — alles, was Requests senden kann, kann den Browser steuern.

```bash
TOKEN=$(cat bridge/.token)

curl -s localhost:8765/api/status -H "Authorization: Bearer $TOKEN"

curl -s localhost:8765/api/command \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"command":"page.click","params":{"ref":"e2"}}'
```

| Endpunkt | Zweck |
| --- | --- |
| `GET /` | kleine Statusseite (ohne Token, zeigt nur, ob ein Browser verbunden ist) |
| `GET /health` | Lebt sie noch? |
| `GET /api/public` | Version, Protokoll, Anzahl verbundener Browser |
| `GET /api/status` | Bridge + verbundene Browser (Token) |
| `GET /api/tabs` | Kurzform für `tabs.list` (Token) |
| `POST /api/command` | `{command, params, timeoutMs?, device?}` (Token) |

Jede Antwort ist `{ "ok": true, "result": … }` oder `{ "ok": false, "error": { "code", "message" } }`
mit passendem HTTP-Status (`401` Token falsch, `503` kein Browser verbunden, `504` Timeout).

Aus einem anderen Programm sind es dieselben drei Zeilen: Befehl senden, `result` lesen.
[docs/AGENT.md](docs/AGENT.md) enthält einen fertigen Textbaustein für den Agenten.

---

## Sicherheit

* **Die Bridge lauscht standardmäßig nur auf `127.0.0.1`.** Von außen ist sie nicht erreichbar.
* **Jede Anfrage braucht den Token** (`Authorization: Bearer …`, `?token=…` oder `x-freebuff-token`).
  Er wird beim ersten Start erzeugt, in `bridge/.token` gespeichert (chmod 600, von Git ignoriert)
  und in konstanter Zeit verglichen.
* **Die Extension spricht nur mit der URL, die du einträgst.** Keine Telemetrie, kein nachgeladener Code.
* `--host 0.0.0.0` ist für Handys. Damit ist der Port im LAN offen; der Token schützt weiterhin,
  aber nutze es nur in vertrauenswürdigen Netzen und stoppe die Bridge danach.
* **`page.eval` lässt sich in den Einstellungen abschalten.** Dann bleiben dem Agenten nur die
  DOM-Befehle.
* Das Popup zeigt die letzten 20 Befehle (lokal gespeichert), damit du siehst, was passiert ist.
* Die Host-Berechtigung ist `<all_urls>`, weil der Agent die Seite lesen muss, auf die du ihn
  schickst. Im Manifest lässt sich das auf einzelne Seiten einschränken.

---

## Fehlersuche

**`status` sagt `no_extension`**
Die Extension ist nicht verbunden. Öffne das Popup: dort stehen Zustand und letzter Fehler.
Meist passt der Token nicht (`cat bridge/.token`), die URL gehört zu einem anderen Port oder die
Bridge läuft nicht.

**Badge ist aus und das Popup sagt „Bridge not reachable“**
Nur ein Prozess kann Port 8765 belegen. Prüfe den Port in den Einstellungen gegen die Ausgabe der
Bridge. Mit `--host 0.0.0.0` auf dem Handy die LAN-Adresse nehmen, nicht `127.0.0.1`.

**Firefox: Verbindung bricht nach einer Weile ab**
Firefox schläfert Hintergrundseiten ein. Die Extension wacht jede Minute auf und verbindet neu;
das Popup zeigt solange `connecting`.

**Eine Seite lässt sich nicht steuern**
`chrome://`, `about:`, der Web Store und PDF-Viewer sind für Extensions tabu. `page.snapshot`
liefert dort einen klaren `unsupported_page`-Fehler.

**Klicks tun auf sehr eigenwilligen Seiten nichts**
Manche Frameworks reagieren nur auf echte Events. Versuche `page.press`, `page.eval` (Einstellung
aktiv) oder klicke per Selektor statt per Ref.

**Screenshot sagt „unsupported“**
Orion auf iOS bietet `captureVisibleTab` nicht an. Desktop-Browser schon.

---

## Grenzen

* Das Content-Script arbeitet nur im **Top-Frame** — Klicks in Cross-Origin-iframes werden nicht gezielt.
* Keine Netzwerk-Interception, kein Request-Mocking, keine Ganzseiten-Screenshots: das bräuchte das
  Chrome-DevTools-Protokoll, das Firefox und Orion nicht anbieten.
* `page.eval` kann durch die Content-Security-Policy einer Seite blockiert werden. Die DOM-Befehle
  funktionieren weiter.
* Kein Datei-Upload-Dialog, kein Zugriff auf Cookies oder Passwörter — absichtlich.
* iOS: keine Screenshots, kein `page.eval`; alles andere läuft.

Ideen für später: Einstellungen pro Seite, ein `page.download`-Befehl, ein MCP-Wrapper,
Record/Replay.

---

## Aufbau des Repos

```
bridge/
  server.js      HTTP- + WebSocket-Server, Token, Befehlsrouting
  ws.js          minimaler RFC-6455-WebSocket-Server (ohne Abhängigkeiten)
  cli.js         der Befehl freebuff-browser
extension/
  manifest.chrome.json / manifest.firefox.json / manifest.orion.json
  src/background.js   Verbindung, Tabs, Befehlsausführung
  src/content.js      Snapshot, Klick, Tippen, Scrollen, Warten
  src/popup.*         Toolbar-UI
  src/options.*       Einstellungen
scripts/
  build.mjs      dist/-Ordner + ZIPs je Browser
  make-icons.mjs erzeugt die Icons
  png.mjs        PNG- und ZIP-Writer (ohne Abhängigkeiten)
test/
  bridge.test.mjs  Protokolltests gegen eine Mock-Extension
docs/
  AGENT.md       wie ein Agent das benutzt
  PROTOCOL.md    das Wire-Protokoll
```

Tests laufen mit `npm test` — sie starten eine echte Bridge auf einem freien Port und sprechen über
einen echten WebSocket damit, ohne Abhängigkeiten.

## Lizenz

[MIT](LICENSE)
