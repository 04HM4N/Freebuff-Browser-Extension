#!/usr/bin/env node
// freebuff-browser — command line client for the Freebuff Browser Bridge.
// Everything talks to the local bridge over HTTP; nothing leaves your machine.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = process.env.FREEBUFF_BRIDGE_URL || 'http://127.0.0.1:8765';
const TOKEN_FILE = process.env.FREEBUFF_TOKEN_FILE || path.join(HERE, '.token');

const COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code) => (text) => (COLOR ? `\u001b[${code}m${text}\u001b[0m` : String(text));
const bold = paint('1');
const dim = paint('2');
const red = paint('31');
const green = paint('32');
const yellow = paint('33');
const cyan = paint('36');
const magenta = paint('35');

const BOOLEAN_FLAGS = new Set([
  'json',
  'enter',
  'append',
  'background',
  'all',
  'help',
  'include-hidden',
  'no-scroll',
]);
const SHORT_FLAGS = { t: 'tab', j: 'json', T: 'timeout', u: 'url', k: 'token', h: 'help', d: 'device' };

const USAGE = `${bold('freebuff-browser')} — drive your browser from Freebuff

${bold('Usage')}
  freebuff-browser <command> [arguments] [options]

${bold('Browser')}
  status                        bridge + extension status
  tabs                          list open tabs
  open <url> [--background]     open a tab (and wait for it to load)
  close [tabId]                 close a tab (default: the active one)
  focus <tabId>                 bring a tab to the front
  go <url>                      navigate the current tab
  back | forward | reload       browser history of the current tab
  shot [file.png]               screenshot of the visible area

${bold('Page')}
  snapshot [--all] [--json]     page text + numbered interactive elements
  text [--max-chars <n>]        visible text only
  html [--max-chars <n>]        page HTML
  click <ref|selector>          click an element (refs come from snapshot)
  hover <ref|selector>          move the mouse over an element
  type <ref|selector> <text>    fill an input, [--append] instead of replacing
  press <key> [--target <ref>]  key press, e.g. Enter, Escape, ArrowDown
  select <ref|selector> <value> choose an option of a <select>
  scroll <up|down|top|bottom> [--amount <px>] [--target <ref>]
  wait <ref|selector|text> [--timeout <ms>]
  query <selector> [--all]      structured data about matching elements
  eval <javascript>             evaluate in the page (may be blocked by CSP)

${bold('Other')}
  raw <command> [json]          send any command to the extension
  help                          this text

${bold('Options')}
  -t, --tab <id>                target a specific tab
  -d, --device <name>           target a specific connected browser
  -j, --json                    raw JSON output
  -T, --timeout <ms>            command timeout (default 20000)
  -u, --url <bridge-url>        bridge URL (default ${DEFAULT_BASE})
  -k, --token <token>           bridge token (default: $FREEBUFF_BRIDGE_TOKEN or bridge/.token)

${bold('Examples')}
  freebuff-browser open https://example.com
  freebuff-browser snapshot
  freebuff-browser click e12
  freebuff-browser type e3 "hello world" --enter
  freebuff-browser wait "#result"
`;

class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(name) || next === undefined || next.startsWith('--')) {
        flags[name] = true;
      } else {
        flags[name] = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1 && arg !== '-') {
      const letter = arg.slice(1, 2);
      const name = SHORT_FLAGS[letter] || letter;
      if (BOOLEAN_FLAGS.has(name) || arg.length > 2) {
        flags[name] = arg.length > 2 ? arg.slice(2) : true;
      } else {
        flags[name] = argv[i + 1];
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function resolveToken(flags) {
  if (flags.token) return String(flags.token);
  if (process.env.FREEBUFF_BRIDGE_TOKEN) return process.env.FREEBUFF_BRIDGE_TOKEN.trim();
  try {
    const fromFile = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (fromFile) return fromFile;
  } catch {
    /* no token file */
  }
  return '';
}

function baseUrl(flags) {
  return String(flags.url || DEFAULT_BASE).replace(/\/+$/, '');
}

async function request(flags, method, pathname, body) {
  const url = `${baseUrl(flags)}${pathname}`;
  const token = resolveToken(flags);
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(Number(flags.timeout || 20000) + 15000),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      throw new CliError(`The bridge at ${url} did not answer in time.`);
    }
    throw new CliError(
      `Cannot reach the bridge at ${url} (${err?.cause?.code || err?.message || 'connection failed'}).\n` +
        'Start it with:  npm start        (or: node bridge/server.js)',
    );
  }

  let payload = null;
  const text = await response.text();
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new CliError(`The bridge returned something that is not JSON (HTTP ${response.status}).`);
  }

  if (!response.ok || !payload?.ok) {
    const error = payload?.error || {};
    let message = error.message || `HTTP ${response.status}`;
    if (error.code === 'unauthorized') {
      message += '\nThe token in this shell does not match the bridge token. Use --token or check bridge/.token.';
    } else if (error.code === 'no_extension') {
      message += '\nInstall/enable the extension and check its token in the extension settings.';
    }
    throw new CliError(message + (error.details ? `\n${JSON.stringify(error.details)}` : ''));
  }
  return payload.result ?? payload;
}

async function call(flags, command, params = {}, options = {}) {
  return request(flags, 'POST', '/api/command', {
    command,
    params,
    timeoutMs: Number(options.timeoutMs || flags.timeout || 20000),
    device: flags.device,
  });
}

/* ------------------------------------------------------------------ *
 * formatters
 * ------------------------------------------------------------------ */

function tabLine(tab) {
  const marker = tab.active ? green('●') : dim('○');
  const id = dim(String(tab.id).padStart(3));
  const url = tab.url || '';
  const title = (tab.title || '').slice(0, 70);
  const flags = [tab.pinned ? 'pinned' : '', tab.status && tab.status !== 'complete' ? tab.status : '']
    .filter(Boolean)
    .join(' ');
  const suffix = flags ? ` ${dim(flags)}` : '';
  return `${marker} ${id}  ${bold(title || url)}${suffix}\n${' '.repeat(6)}${dim(url.slice(0, 110))}`;
}

function printTabs(tabs) {
  if (!tabs.length) return console.log(dim('No tabs.'));
  tabs.forEach((tab) => console.log(tabLine(tab)));
}

function printSnapshot(result) {
  const head = [bold(result.title || '(untitled page)')];
  const meta = [
    dim(`tab ${result.tabId}`),
    dim(result.url || ''),
    result.viewport
      ? dim(`${result.viewport.width}×${result.viewport.height} · scroll ${result.viewport.scrollY}/${result.viewport.scrollHeight}`)
      : '',
  ].filter(Boolean);
  head.push(meta.join('  '));
  console.log(head.join('\n'));

  const elements = result.elements || [];
  if (elements.length) {
    console.log('');
    console.log(dim(`── interactive elements (${elements.length}${result.elementsTruncated ? '+' : ''}) ──`));
    const refWidth = Math.max(...elements.map((e) => e.ref.length), 3);
    const roleWidth = Math.max(...elements.map((e) => (e.role || e.tag).length), 4);
    for (const el of elements) {
      const ref = magenta(el.ref.padEnd(refWidth));
      const role = cyan((el.role || el.tag).padEnd(roleWidth));
      const bits = [el.name ? bold(truncate(el.name, 70)) : dim('(no name)')];
      if (el.value) bits.push(dim(`= ${truncate(el.value, 40)}`));
      if (el.checked !== undefined && el.checked !== null) bits.push(dim(el.checked ? '[x]' : '[ ]'));
      if (el.disabled) bits.push(red('(disabled)'));
      if (el.href) bits.push(dim(`→ ${truncate(el.href, 70)}`));
      console.log(`  ${ref}  ${role}  ${bits.join(' ')}`);
    }
  }

  if (result.text) {
    console.log('');
    console.log(dim('── page text ──'));
    console.log(truncateLines(result.text, Number(process.env.FREEBUFF_CLI_TEXT_LINES || 60)));
  }
  if (result.textTruncated) console.log(dim('(text truncated — use `text --max-chars` for more)'));
}

function truncate(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function truncateLines(text, maxLines) {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))
    .slice(0, maxLines)
    .join('\n');
}

function looksLikeSelector(value) {
  const text = String(value).trim();
  if (!text) return false;
  if (/^[a-z]+-[a-z-]+$/i.test(text)) return true; // web component / custom element
  if (/[#.[\]:>]/.test(text)) return true;
  if (/^[a-z][a-z0-9]*$/i.test(text)) return true; // bare tag name
  return false;
}

function targetParams(value) {
  if (!value) return {};
  const text = String(value).trim();
  return /^e\d+$/.test(text) ? { ref: text } : { selector: text };
}

function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/* ------------------------------------------------------------------ *
 * commands
 * ------------------------------------------------------------------ */

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  const args = positionals.slice(1);

  if (!command || command === 'help' || flags.help) {
    process.stdout.write(USAGE);
    return;
  }

  const tabParams = flags.tab ? { tabId: Number(flags.tab) } : {};

  switch (command) {
    case 'status': {
      const status = await request(flags, 'GET', '/api/status');
      if (flags.json) return console.log(JSON.stringify(status, null, 2));
      const bridge = status.bridge;
      console.log(`${bold('Freebuff Browser Bridge')} ${bridge.version} ${dim(`(protocol ${bridge.protocol})`)}`);
      console.log(`  ${dim('bridge')}   ${bridge.host}:${bridge.port}   ${dim(`up ${Math.round(bridge.uptimeMs / 1000)}s`)}`);
      console.log(`  ${dim('token')}    ${green('✓ accepted')}`);
      if (!status.extensions.length) {
        console.log(`  ${dim('browser')}  ${yellow('none connected')} ${dim('— open your browser with the extension enabled')}`);
        return;
      }
      for (const ext of status.extensions) {
        const device = ext.device || 'unknown browser';
        const browser = ext.browser ? `${ext.browser.name || ''} ${ext.browser.version || ''}`.trim() : '';
        console.log(`  ${dim('browser')}  ${green('●')} ${bold(device)} ${dim(browser)} ${dim(`since ${new Date(ext.connectedAt).toLocaleTimeString()}`)}`);
      }
      return;
    }

    case 'tabs': {
      const tabs = await call(flags, 'tabs.list', {});
      if (flags.json) return console.log(JSON.stringify(tabs, null, 2));
      return printTabs(tabs);
    }

    case 'open': {
      const url = args[0];
      if (!url) throw new CliError('Usage: freebuff-browser open <url>', 2);
      const result = await call(flags, 'tabs.open', { url, active: !flags.background });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} opened ${bold(result.title || result.url)} ${dim(`(tab ${result.id})`)}`);
      if (result.url && result.url !== result.requestedUrl) console.log(`  ${dim(result.url)}`);
      return;
    }

    case 'close': {
      const tabId = args[0] ? Number(args[0]) : flags.tab ? Number(flags.tab) : undefined;
      const result = await call(flags, 'tabs.close', tabId ? { tabId } : {});
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} closed ${bold(result.title || 'tab')} ${dim(`(tab ${result.tabId})`)}`);
      return;
    }

    case 'focus': {
      const tabId = Number(args[0]);
      if (!tabId) throw new CliError('Usage: freebuff-browser focus <tabId>', 2);
      const result = await call(flags, 'tabs.activate', { tabId });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} focused ${bold(result.title || 'tab')} ${dim(result.url || '')}`);
      return;
    }

    case 'go':
    case 'navigate': {
      const url = args[0];
      if (!url) throw new CliError('Usage: freebuff-browser go <url>', 2);
      const result = await call(flags, 'page.navigate', { ...tabParams, url });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} ${bold(result.title || result.url)}`);
      console.log(`  ${dim(result.url)} ${dim(`(tab ${result.tabId})`)}`);
      return;
    }

    case 'back':
    case 'forward':
    case 'reload': {
      const result = await call(flags, `page.${command}`, tabParams);
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} ${command}: ${bold(result.title || result.url)} ${dim(result.url)}`);
      return;
    }

    case 'snapshot': {
      const result = await call(flags, 'page.snapshot', {
        ...tabParams,
        includeElements: !flags['text-only'],
        includeHidden: Boolean(flags.all || flags['include-hidden']),
        maxElements: Number(flags['max-elements'] || 300),
        maxChars: Number(flags['max-chars'] || 12000),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      return printSnapshot(result);
    }

    case 'text': {
      const result = await call(flags, 'page.text', {
        ...tabParams,
        maxChars: Number(flags['max-chars'] || 12000),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(bold(result.title || ''));
      console.log(dim(result.url || ''));
      console.log('');
      console.log(result.text || dim('(no text)'));
      return;
    }

    case 'html': {
      const result = await call(flags, 'page.html', {
        ...tabParams,
        maxChars: Number(flags['max-chars'] || 20000),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(result.html || '');
      if (result.truncated) console.log(dim(`\n(truncated at ${result.html.length} characters)`));
      return;
    }

    case 'click': {
      const target = args[0];
      if (!target) throw new CliError('Usage: freebuff-browser click <ref|selector>', 2);
      const result = await call(flags, 'page.click', {
        ...tabParams,
        ...targetParams(target),
        scroll: !flags['no-scroll'],
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      const what = result.clicked || {};
      console.log(`${green('✓')} clicked ${bold(truncate(what.name || what.tag || target, 60))} ${dim(what.tag ? `<${what.tag}>` : '')}`);
      if (result.navigated) console.log(`  ${dim('navigated to')} ${result.url}`);
      return;
    }

    case 'hover': {
      const target = args[0];
      if (!target) throw new CliError('Usage: freebuff-browser hover <ref|selector>', 2);
      const result = await call(flags, 'page.hover', { ...tabParams, ...targetParams(target) });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} hovering ${bold(truncate(result.hovered?.name || target, 60))}`);
      return;
    }

    case 'type': {
      const target = args[0];
      const text = args.slice(1).join(' ');
      if (!target || !text) throw new CliError('Usage: freebuff-browser type <ref|selector> <text> [--enter]', 2);
      const result = await call(flags, 'page.type', {
        ...tabParams,
        ...targetParams(target),
        text,
        clear: !flags.append,
        submit: Boolean(flags.enter),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} typed into ${bold(truncate(result.element?.name || target, 50))} ${dim(`(value: ${truncate(result.value ?? '', 60)})`)}`);
      if (result.submitted) console.log(`  ${dim('submitted the form')}`);
      if (result.navigated) console.log(`  ${dim('navigated to')} ${result.url}`);
      return;
    }

    case 'press': {
      const key = args[0];
      if (!key) throw new CliError('Usage: freebuff-browser press <key> [--target <ref>]', 2);
      const result = await call(flags, 'page.press', {
        ...tabParams,
        key,
        ...(flags.target ? targetParams(flags.target) : {}),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} pressed ${bold(key)}${result.submitted ? dim(' (submitted the form)') : ''}`);
      return;
    }

    case 'select': {
      const target = args[0];
      const value = args.slice(1).join(' ');
      if (!target || !value) throw new CliError('Usage: freebuff-browser select <ref|selector> <value>', 2);
      const result = await call(flags, 'page.select', { ...tabParams, ...targetParams(target), value });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} selected ${bold(result.selected ?? value)}`);
      return;
    }

    case 'scroll': {
      const direction = args[0] || 'down';
      const result = await call(flags, 'page.scroll', {
        ...tabParams,
        direction,
        amount: Number(flags.amount || 600),
        ...(flags.target ? targetParams(flags.target) : {}),
      });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(`${green('✓')} scrolled ${direction} ${dim(`(${result.scrollY}/${result.scrollHeight})`)}`);
      return;
    }

    case 'wait': {
      const needle = args[0];
      if (!needle) throw new CliError('Usage: freebuff-browser wait <ref|selector|text>', 2);
      const isSelector = flags.text ? false : looksLikeSelector(needle);
      const waitTimeout = Number(flags.timeout || 10000);
      const result = await call(
        flags,
        'page.waitFor',
        {
          ...tabParams,
          selector: isSelector ? needle : undefined,
          text: isSelector ? undefined : needle,
          timeoutMs: waitTimeout,
        },
        // give the page its full wait window before the bridge gives up
        { timeoutMs: waitTimeout + 5000 },
      );
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      if (result.found) console.log(`${green('✓')} found after ${result.elapsedMs}ms ${dim(result.matched || '')}`);
      else {
        console.log(`${yellow('·')} not found after ${result.elapsedMs}ms`);
        process.exitCode = 1;
      }
      return;
    }

    case 'query': {
      const selector = args[0];
      if (!selector) throw new CliError('Usage: freebuff-browser query <selector> [--all]', 2);
      const result = await call(flags, 'page.query', { ...tabParams, selector, all: Boolean(flags.all) });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      if (!result.elements?.length) return console.log(dim('No matches.'));
      for (const el of result.elements) {
        console.log(`${magenta(el.ref || '-')} ${cyan(`<${el.tag}>`)} ${bold(truncate(el.text || '', 80))}`);
        if (el.attributes && Object.keys(el.attributes).length) {
          console.log(`     ${dim(JSON.stringify(el.attributes))}`);
        }
      }
      return;
    }

    case 'shot':
    case 'screenshot': {
      const result = await call(flags, 'page.screenshot', { ...tabParams, format: 'png' });
      if (!result.dataUrl) throw new CliError('The browser did not return an image.');
      const base64 = String(result.dataUrl).split(',')[1] || '';
      const bytes = Buffer.from(base64, 'base64');
      const file = args[0] || `screenshot-${timestamp()}.png`;
      const output = path.resolve(process.cwd(), file);
      fs.writeFileSync(output, bytes);
      if (flags.json) return console.log(JSON.stringify({ ...result, dataUrl: undefined, file: output }, null, 2));
      const size = bytes.length >= 1024 ? `${(bytes.length / 1024).toFixed(1)} KB` : `${bytes.length} B`;
      console.log(`${green('✓')} ${bold(path.relative(process.cwd(), output))} ${dim(size)}`);
      return;
    }

    case 'eval': {
      const expression = args.join(' ');
      if (!expression) throw new CliError('Usage: freebuff-browser eval <javascript>', 2);
      const result = await call(flags, 'page.eval', { ...tabParams, expression });
      if (flags.json) return console.log(JSON.stringify(result, null, 2));
      console.log(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2));
      return;
    }

    case 'raw': {
      const name = args[0];
      if (!name) throw new CliError('Usage: freebuff-browser raw <command> [json]', 2);
      let params = {};
      if (args[1]) {
        try {
          params = JSON.parse(args.slice(1).join(' '));
        } catch {
          throw new CliError('The second argument must be a JSON object.', 2);
        }
      }
      const result = await call(flags, name, params);
      return console.log(JSON.stringify(result, null, 2));
    }

    default:
      throw new CliError(`Unknown command: ${command}\nTry: freebuff-browser help`, 2);
  }
}

main().catch((err) => {
  const message = err instanceof CliError ? err.message : err?.stack || String(err);
  console.error(red(`freebuff-browser: ${message}`));
  process.exit(err instanceof CliError ? err.code : 1);
});
