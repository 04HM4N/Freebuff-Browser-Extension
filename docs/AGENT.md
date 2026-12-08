# Driving a browser from an agent

This is the part that makes "Freebuff connects to my browser" concrete: the agent runs commands in
a terminal, the bridge forwards them to the extension, the extension drives the real browser.

## Setup the human does once

```bash
node bridge/server.js                 # keep this running
```

Then the extension is loaded and its settings hold the bridge URL + token. Check with:

```bash
node bridge/cli.js status
```

```
Freebuff Browser Bridge 0.1.0 (protocol 1)
  bridge   127.0.0.1:8765   up 42s
  token    ✓ accepted
  browser  ● Chrome-macOS Chrome 143   since 12:46:44 PM
```

No `browser` line means nobody is connected — stop and ask the human to open the extension and
press **Connect** instead of retrying in a loop.

## The loop

1. **Look first.** `snapshot` gives you the page text and every interactive element with a ref.
2. **Act on a ref**, not on a guess: `click e12`, `type e3 "text" --enter`.
3. **Verify.** After an action that can navigate, take a new `snapshot` or `wait` for something that
   proves it worked.
4. **Report what you actually saw** — the URL and title from the tool output, not what you expected.

```bash
freebuff-browser open https://example.com      # waits for the page to load
freebuff-browser snapshot                      # read the page
freebuff-browser type e3 "freebuff" --enter    # fill + submit
freebuff-browser wait "#results" --timeout 15000
freebuff-browser snapshot                      # read the result
```

## Rules that keep it reliable

* **Never invent a ref.** Refs come from the last `snapshot`. If a click fails with
  `Unknown ref`, take a new snapshot — the page changed.
* **One step at a time.** `click` returns `navigated: true` when the page started loading; confirm
  with a snapshot before the next action.
* **Prefer `wait` over `sleep`.** `wait "#spinner" --timeout 5000` is cheaper and more honest than
  guessing how long a page needs.
* **Use `--json`** when you need to parse a value (`snapshot --json`, `tabs --json`).
* **Say which tab you mean** with `--tab <id>` when you opened a background tab.
* **Close what you opened** with `freebuff-browser close <tabId>` when you are done, unless the human
  wants to keep the page.

## Ask before destructive actions

Submitting payments, sending messages, deleting data, uploading files or changing account settings
are actions with consequences outside the browser. Ask the human first, even when the button is
easy to click.

## Reading a page without clicking

```bash
freebuff-browser text --max-chars 30000        # readable text
freebuff-browser query "article h2" --all      # structured extraction
freebuff-browser html --max-chars 8000         # raw HTML
freebuff-browser eval "location.href"          # small JS probe (if enabled)
```

## Raw commands

Every CLI command maps to one bridge command, so anything the CLI can do is also reachable directly:

```bash
freebuff-browser raw page.snapshot '{"maxElements": 40}'
freebuff-browser raw page.scroll '{"direction":"bottom"}'
freebuff-browser raw tabs.open '{"url":"https://example.com","active":false}'
```

## Error codes you will see

| Code | Meaning | What to do |
| --- | --- | --- |
| `no_extension` | no browser connected | ask the human to connect the extension |
| `timeout` | the browser did not answer in time | retry once; if it repeats, the page is stuck |
| `unsupported_page` | `chrome://`, `about:`, Web Store, PDF | open a normal website |
| `unknown_ref` | the DOM changed since the snapshot | take a new snapshot |
| `page_unreachable` | the tab was closed or reloading | take a snapshot again / re-open the tab |
| `eval_failed` | page CSP blocks `eval` | use `snapshot` / `query` instead |
| `inject_failed` | this page forbids content scripts | reload the tab and retry |

## Paste-ready brief

```text
You can control the user's browser with the local "freebuff-browser" CLI
(run it with `node bridge/cli.js <command>` if it is not on PATH).

Always work in this order:
1. `status` — if no browser is listed, ask the user to connect the extension; do not retry.
2. `snapshot` — read the page text and the numbered refs (e1, e2, …).
3. Act with `click <ref>`, `type <ref> "<text>"`, `press <key>`, `select <ref> "<value>"`.
4. Verify with `wait <selector|text>` or a new `snapshot` before the next step.
Use `open <url>` to start a page and `close <tabId>` when you are done.
Ask the user before anything irreversible (paying, sending, deleting).
Report the URL, title and what you saw in the tool output — never guess.
```
