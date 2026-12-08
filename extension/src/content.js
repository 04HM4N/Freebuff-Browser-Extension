// Freebuff Browser Bridge — content script.
// Runs in every page (top frame) and does the actual DOM work:
// snapshot, click, type, press, select, scroll, wait, query.
(() => {
  'use strict';
  if (globalThis.__freebuffBridgeLoaded) return;
  globalThis.__freebuffBridgeLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  if (!api?.runtime?.onMessage) return;

  const MAX_REFS = 4000;
  const elToRef = new WeakMap();
  const refs = new Map();
  let refSeq = 0;

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'area[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    'details > summary',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  /* ---------------- helpers ---------------- */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

  function text(value, max = 400) {
    return String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  function refFor(element) {
    let ref = elToRef.get(element);
    if (ref) return ref;
    ref = `e${++refSeq}`;
    elToRef.set(element, ref);
    refs.set(ref, element);
    if (refs.size > MAX_REFS) {
      // Drop the oldest half; the WeakMap keeps refs that are still on the page stable.
      const drop = Math.floor(refs.size / 2);
      let removed = 0;
      for (const key of refs.keys()) {
        if (removed >= drop) break;
        refs.delete(key);
        removed += 1;
      }
    }
    return ref;
  }

  function isVisible(element) {
    if (!element?.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (Number(style.opacity) === 0) return false;
    return true;
  }

  function inViewport(rect) {
    const height = window.innerHeight || document.documentElement.clientHeight || 0;
    const width = window.innerWidth || document.documentElement.clientWidth || 0;
    return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
  }

  function implicitRole(element) {
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute('type') || '').toLowerCase();
    if (tag === 'a' && element.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'summary') return 'button';
    if (tag === 'select') return element.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'file') return 'file';
      return 'textbox';
    }
    if (element.isContentEditable) return 'textbox';
    if (element.hasAttribute('role')) return element.getAttribute('role');
    return tag;
  }

  function accessibleName(element) {
    const aria = element.getAttribute('aria-label');
    if (aria && aria.trim()) return text(aria, 200);

    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const joined = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || '')
        .join(' ');
      if (joined.trim()) return text(joined, 200);
    }

    if (element.labels?.length) {
      const label = text(element.labels[0].innerText, 200);
      if (label) return label;
    }

    const tag = element.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = (element.getAttribute('type') || '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(type) && element.value) return text(element.value, 200);
      const hint =
        element.getAttribute('placeholder') ||
        element.getAttribute('aria-placeholder') ||
        element.getAttribute('title') ||
        element.getAttribute('name') ||
        '';
      if (hint) return text(hint, 200);
      if (element.value && type !== 'password') return text(element.value, 200);
      return '';
    }

    const titleAttr = element.getAttribute('title');
    if (titleAttr && titleAttr.trim()) return text(titleAttr, 200);

    const img = element.querySelector?.('img[alt]');
    const alt = img?.getAttribute('alt');
    if (alt && alt.trim()) return text(alt, 200);

    return text(element.innerText || element.textContent || '', 200);
  }

  function describe(element) {
    if (!element || element === document.body) return null;
    const rect = element.getBoundingClientRect();
    return {
      ref: refFor(element),
      tag: element.tagName.toLowerCase(),
      role: implicitRole(element),
      name: accessibleName(element),
      type: element.getAttribute?.('type') || undefined,
      bounds: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function resolveTarget({ ref, selector } = {}) {
    if (ref) {
      const key = String(ref).trim();
      const element = refs.get(key);
      if (!element) {
        throw new Error(`Unknown ref "${key}". Take a fresh snapshot — refs belong to the current page state.`);
      }
      if (!element.isConnected) {
        refs.delete(key);
        throw new Error(`The element for ref "${key}" is gone. Take a fresh snapshot.`);
      }
      return element;
    }
    if (selector) {
      const raw = String(selector).trim();
      if (raw.startsWith('text=')) {
        const needle = raw.slice(5).trim().toLowerCase();
        const candidates = [...document.querySelectorAll(INTERACTIVE_SELECTOR)];
        const hit =
          candidates.find((el) => accessibleName(el).toLowerCase() === needle) ||
          candidates.find((el) => accessibleName(el).toLowerCase().includes(needle));
        if (!hit) throw new Error(`No clickable element contains the text "${raw.slice(5).trim()}".`);
        return hit;
      }
      let element = null;
      try {
        element = document.querySelector(raw);
      } catch {
        throw new Error(`Invalid CSS selector: ${raw}`);
      }
      if (!element) throw new Error(`No element matches "${raw}".`);
      return element;
    }
    throw new Error('Pass a ref (from page.snapshot) or a CSS selector.');
  }

  async function ensureInView(element) {
    if (isVisible(element) && inViewport(element.getBoundingClientRect())) return;
    try {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {
      element.scrollIntoView();
    }
    await nextFrame();
    await sleep(30);
  }

  function mouseEvents(element, type, extra = {}) {
    const rect = element.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
      button: 0,
      buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0,
      ...extra,
    };
    if (type.startsWith('pointer')) {
      if (typeof PointerEvent === 'function') {
        element.dispatchEvent(new PointerEvent(type, { ...init, pointerType: 'mouse', isPrimary: true }));
      }
    } else {
      element.dispatchEvent(new MouseEvent(type, init));
    }
  }

  function nativeValueSetter(element, value) {
    if (element.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) return setter.call(element, value);
    }
    if (element.tagName === 'INPUT') {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) return setter.call(element, value);
    }
    element.value = value;
    return undefined;
  }

  /* ---------------- page info ---------------- */

  function pageInfo() {
    const active = document.activeElement;
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.max(
          document.body?.scrollHeight || 0,
          document.documentElement?.scrollHeight || 0,
        ),
      },
      activeElement: describe(active),
      selection: String(window.getSelection?.() || '').slice(0, 500),
    };
  }

  function pageText(maxChars = 12000) {
    const body = document.body || document.documentElement;
    const raw = body?.innerText || body?.textContent || '';
    const clean = raw
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return {
      url: location.href,
      title: document.title,
      text: clean.slice(0, maxChars),
      textTruncated: clean.length > maxChars,
      length: clean.length,
    };
  }

  function snapshot({ maxElements = 300, maxChars = 12000, includeElements = true, includeHidden = false } = {}) {
    const found = [...document.querySelectorAll(INTERACTIVE_SELECTOR)];
    const elements = [];
    let total = 0;
    for (const element of found) {
      if (!includeHidden && !isVisible(element)) continue;
      total += 1;
      if (elements.length >= maxElements) continue;
      const rect = element.getBoundingClientRect();
      const tag = element.tagName.toLowerCase();
      const type = (element.getAttribute('type') || '').toLowerCase();
      const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
      const record = {
        ref: refFor(element),
        tag,
        role: implicitRole(element),
        name: accessibleName(element),
      };
      if (type) record.type = type;
      if (isField) {
        record.editable = tag !== 'select';
        record.placeholder = element.getAttribute('placeholder') || undefined;
        if (tag === 'select') {
          record.value = text(element.options[element.selectedIndex]?.text || element.value, 120);
          record.options = [...element.options].slice(0, 25).map((o) => ({
            value: o.value,
            label: text(o.text, 60),
            selected: o.selected,
          }));
        } else if (type === 'password') {
          record.value = element.value ? '••••••' : '';
        } else {
          record.value = text(element.value, 120);
        }
        if (type === 'checkbox' || type === 'radio') record.checked = Boolean(element.checked);
      }
      if (tag === 'a' && element.href) record.href = element.href;
      if (element.disabled || element.getAttribute('aria-disabled') === 'true') record.disabled = true;
      if (element.isContentEditable) record.editable = true;
      record.bounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      record.inViewport = inViewport(rect);
      elements.push(record);
    }

    const textResult = pageText(maxChars);
    const result = {
      url: location.href,
      title: document.title,
      viewport: pageInfo().viewport,
      text: textResult.text,
      textTruncated: textResult.textTruncated,
    };
    if (includeElements) {
      result.elements = elements;
      result.elementCount = total;
      result.elementsTruncated = total > elements.length;
    }
    return result;
  }

  function query({ selector, all = false, maxChars = 500 } = {}) {
    if (!selector) throw new Error('A CSS selector is required.');
    const list = all ? [...document.querySelectorAll(selector)] : [document.querySelector(selector)].filter(Boolean);
    return {
      selector,
      count: list.length,
      elements: list.slice(0, 100).map((element) => {
        const attributes = {};
        for (const attr of element.attributes || []) attributes[attr.name] = text(attr.value, 200);
        return {
          ref: refFor(element),
          tag: element.tagName.toLowerCase(),
          text: text(element.innerText || element.textContent || '', maxChars),
          attributes,
        };
      }),
    };
  }

  /* ---------------- actions ---------------- */

  async function click({ ref, selector, scroll = true, button = 0 } = {}) {
    const element = resolveTarget({ ref, selector });
    if (scroll) await ensureInView(element);
    mouseEvents(element, 'pointerover');
    mouseEvents(element, 'mouseover');
    mouseEvents(element, 'pointerdown');
    mouseEvents(element, 'mousedown', { button });
    element.focus?.({ preventScroll: true });
    mouseEvents(element, 'pointerup');
    mouseEvents(element, 'mouseup', { button });
    const before = location.href;
    if (typeof element.click === 'function') element.click();
    else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    await sleep(30);
    return { clicked: describe(element), url: location.href, urlChanged: location.href !== before };
  }

  async function hover({ ref, selector } = {}) {
    const element = resolveTarget({ ref, selector });
    await ensureInView(element);
    mouseEvents(element, 'pointerover');
    mouseEvents(element, 'mouseover');
    mouseEvents(element, 'pointermove');
    mouseEvents(element, 'mousemove');
    return { hovered: describe(element) };
  }

  async function typeText({ ref, selector, text: value = '', clear = true, submit = false } = {}) {
    const element = resolveTarget({ ref, selector });
    await ensureInView(element);
    element.focus?.({ preventScroll: true });

    const tag = element.tagName.toLowerCase();
    if (tag === 'select') throw new Error('This is a <select>. Use page.select instead.');

    if (element.isContentEditable) {
      const current = element.innerText || '';
      element.textContent = clear ? value : current + value;
      element.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (tag === 'input' || tag === 'textarea') {
      const current = element.value || '';
      nativeValueSetter(element, clear ? value : current + value);
      element.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      throw new Error(`<${tag}> is not an input. Click it first or use a different element.`);
    }

    let submitted = false;
    if (submit) {
      const form = element.form || element.closest('form');
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        submitted = true;
      }
    }
    await sleep(50);
    return {
      element: describe(element),
      value: tag === 'input' || tag === 'textarea' ? element.value : element.textContent,
      submitted,
      url: location.href,
    };
  }

  function press({ ref, selector, key } = {}) {
    if (!key) throw new Error('A key is required (e.g. Enter, Escape, ArrowDown).');
    const element = ref || selector ? resolveTarget({ ref, selector }) : document.activeElement || document.body;
    element.focus?.({ preventScroll: true });
    const init = { key, code: keyCode(key), bubbles: true, cancelable: true, composed: true };
    element.dispatchEvent(new KeyboardEvent('keydown', init));
    element.dispatchEvent(new KeyboardEvent('keypress', init));
    element.dispatchEvent(new KeyboardEvent('keyup', init));
    let submitted = false;
    if (key === 'Enter') {
      const form = element.form || element.closest?.('form');
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        submitted = true;
      }
    }
    return { key, target: describe(element), submitted };
  }

  function keyCode(key) {
    const map = {
      Enter: 'Enter',
      Escape: 'Escape',
      Esc: 'Escape',
      Tab: 'Tab',
      Backspace: 'Backspace',
      Delete: 'Delete',
      ArrowUp: 'ArrowUp',
      ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft',
      ArrowRight: 'ArrowRight',
      Home: 'Home',
      End: 'End',
      PageUp: 'PageUp',
      PageDown: 'PageDown',
      ' ': 'Space',
    };
    if (map[key]) return map[key];
    if (/^[a-z0-9]$/i.test(key)) return `Key${key.toUpperCase()}`;
    return key;
  }

  function selectOption({ ref, selector, value = '', label = '' } = {}) {
    const element = resolveTarget({ ref, selector });
    if (element.tagName.toLowerCase() !== 'select') {
      throw new Error(`<${element.tagName.toLowerCase()}> is not a <select>.`);
    }
    const wanted = String(value || label);
    let option = [...element.options].find((o) => o.value === wanted);
    if (!option) option = [...element.options].find((o) => text(o.text, 200) === text(wanted, 200));
    if (!option) {
      const hint = [...element.options].slice(0, 15).map((o) => `"${text(o.text, 40)}"`).join(', ');
      throw new Error(`No option "${wanted}". Available: ${hint}`);
    }
    element.value = option.value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: option.value, label: text(option.text, 120), element: describe(element) };
  }

  function scroll({ direction = 'down', amount = 600, ref, selector } = {}) {
    if (ref || selector) {
      const element = resolveTarget({ ref, selector });
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      return {
        scrolledTo: describe(element),
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0),
      };
    }
    const step = Math.abs(Number(amount) || 600);
    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
    else if (direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else if (direction === 'up') window.scrollBy({ top: -step, behavior: 'instant' });
    else if (direction === 'left') window.scrollBy({ left: -step, behavior: 'instant' });
    else if (direction === 'right') window.scrollBy({ left: step, behavior: 'instant' });
    else window.scrollBy({ top: step, behavior: 'instant' });
    return {
      direction,
      scrollY: Math.round(window.scrollY),
      scrollX: Math.round(window.scrollX),
      scrollHeight: Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0),
    };
  }

  async function waitFor({ selector, text: needle, timeoutMs = 10000, intervalMs = 120 } = {}) {
    if (!selector && !needle) throw new Error('Pass a selector or a text to wait for.');
    const started = Date.now();
    const limit = Math.min(Math.max(Number(timeoutMs) || 10000, 200), 110000);
    while (Date.now() - started <= limit) {
      if (selector) {
        let hit = null;
        try {
          hit = document.querySelector(selector);
        } catch {
          throw new Error(`Invalid CSS selector: ${selector}`);
        }
        if (hit) return { found: true, kind: 'selector', matched: selector, elapsedMs: Date.now() - started };
      }
      if (needle) {
        const body = `${document.title}\n${document.body?.innerText || ''}`;
        if (body.includes(needle)) {
          return { found: true, kind: 'text', matched: needle, elapsedMs: Date.now() - started };
        }
      }
      await sleep(intervalMs);
    }
    return { found: false, kind: selector ? 'selector' : 'text', matched: selector || needle, elapsedMs: Date.now() - started };
  }

  function historyJump({ direction = 'back' } = {}) {
    if (direction === 'forward') window.history.forward();
    else window.history.back();
    return { direction, url: location.href };
  }

  function html({ maxChars = 20000, selector } = {}) {
    const root = selector ? document.querySelector(selector) : document.documentElement;
    if (!root) throw new Error(`No element matches "${selector}".`);
    const raw = root.outerHTML;
    return { url: location.href, html: raw.slice(0, maxChars), truncated: raw.length > maxChars, length: raw.length };
  }

  /* ---------------- message router ---------------- */

  const actions = {
    'page.info': (params) => pageInfo(params),
    'page.snapshot': (params) => snapshot(params),
    'page.text': (params) => pageText(params?.maxChars),
    'page.html': (params) => html(params || {}),
    'page.query': (params) => query(params || {}),
    'page.click': (params) => click(params || {}),
    'page.hover': (params) => hover(params || {}),
    'page.type': (params) => typeText(params || {}),
    'page.press': (params) => press(params || {}),
    'page.select': (params) => selectOption(params || {}),
    'page.scroll': (params) => scroll(params || {}),
    'page.waitFor': (params) => waitFor(params || {}),
    'page.history': (params) => historyJump(params || {}),
  };

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return undefined;

    if (message.type === 'freebuff:ping') {
      sendResponse({ ok: true, result: { pong: true, url: location.href, readyState: document.readyState } });
      return undefined;
    }

    if (message.type !== 'freebuff:action') return undefined;

    const handler = actions[message.action];
    if (!handler) {
      sendResponse({ ok: false, error: { code: 'unknown_action', message: `Unknown page action: ${message.action}` } });
      return undefined;
    }

    Promise.resolve()
      .then(() => handler(message.params || {}))
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: { code: 'page_error', message: String(error?.message || error) },
        }),
      );
    return true; // keep the channel open for the async answer
  });
})();
