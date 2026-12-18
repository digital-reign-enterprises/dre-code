// Injected into active tabs on demand to inspect interactive elements,
// execute clicks/typing/key/scroll/wait actions, run the Click-to-Edit picker,
// and show user confirmation toasts.
(() => {
  if (window.__dreContentBridgeInstalled) return;
  window.__dreContentBridgeInstalled = true;

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cssPath(el) {
    if (!(el instanceof Element)) return '';
    if (el.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id)) {
      return `#${el.id}`;
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(cur.id)) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const cls = typeof cur.className === 'string'
        ? cur.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('dre-')).slice(0, 2)
        : [];
      if (cls.length > 0) seg += '.' + cls.join('.');
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function findTarget(params) {
    if (params.ref) {
      const byRef = document.querySelector(`[data-dre-ref="${CSS.escape(String(params.ref))}"]`);
      if (byRef) return byRef;
    }
    if (params.selector) {
      const bySel = document.querySelector(String(params.selector));
      if (bySel) return bySel;
    }
    if (params.text) {
      const needle = String(params.text).trim().toLowerCase();
      const candidates = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
      for (const el of candidates) {
        if (!isVisible(el)) continue;
        const label = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '').trim().toLowerCase();
        if (label && label.includes(needle)) return el;
      }
    }
    if (typeof params.x === 'number' && typeof params.y === 'number') {
      return document.elementFromPoint(params.x, params.y);
    }
    return null;
  }

  function flashHighlight(el) {
    if (!(el instanceof HTMLElement)) return;
    requestAnimationFrame(() => {
      const prevOutline = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      el.style.outline = '2px solid #35e0a1';
      el.style.outlineOffset = '2px';
      setTimeout(() => {
        el.style.outline = prevOutline;
        el.style.outlineOffset = prevOffset;
      }, 450);
    });
  }

  function readPage(params) {
    const root = params.selector ? document.querySelector(String(params.selector)) : document.body;
    if (!root) {
      throw new Error(`Selector not found: ${params.selector}`);
    }
    const includeHidden = Boolean(params.includeHidden);
    const maxChars = typeof params.maxChars === 'number' ? params.maxChars : 12000;

    // Clear stale refs
    const oldRefs = document.querySelectorAll('[data-dre-ref]');
    for (let i = 0; i < oldRefs.length; i++) {
      oldRefs[i].removeAttribute('data-dre-ref');
    }

    const rawCandidates = Array.from(root.querySelectorAll(INTERACTIVE_SELECTOR));
    const elements = [];
    let refIndex = 0;
    for (const el of rawCandidates) {
      if (!includeHidden && !isVisible(el)) continue;
      refIndex += 1;
      if (refIndex > 250) break;
      const ref = `e${refIndex}`;
      el.setAttribute('data-dre-ref', ref);
      const rect = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      const rawText = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      const item = {
        ref,
        tag,
        ...(el.getAttribute('role') ? { role: el.getAttribute('role') } : {}),
        ...(rawText ? { text: rawText } : {}),
        ...(el.getAttribute('type') ? { type: el.getAttribute('type') } : {}),
        ...(el.getAttribute('placeholder') ? { placeholder: el.getAttribute('placeholder') } : {}),
        ...(tag === 'a' && el.getAttribute('href') ? { href: el.getAttribute('href') } : {}),
        ...(el.hasAttribute('disabled') ? { disabled: true } : {}),
        ...('value' in el && typeof el.value === 'string' && el.value ? { value: el.value.slice(0, 200) } : {}),
        ...('checked' in el && typeof el.checked === 'boolean' ? { checked: el.checked } : {}),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        },
        selector: cssPath(el)
      };
      elements.push(item);
    }

    const text = (root.innerText || root.textContent || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxChars);
    const selection = window.getSelection ? String(window.getSelection() || '').trim().slice(0, 4000) : '';

    return {
      url: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight) },
      ...(selection ? { selection } : {}),
      elementCount: elements.length,
      elements,
      text
    };
  }

  function clickElement(params) {
    const el = findTarget(params);
    if (!el) {
      throw new Error('Target element not found for click.');
    }
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    flashHighlight(el);
    const rect = el.getBoundingClientRect();
    const cx = typeof params.x === 'number' ? params.x : rect.left + rect.width / 2;
    const cy = typeof params.y === 'number' ? params.y : rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', opts));
    if (params.doubleClick) {
      el.dispatchEvent(new MouseEvent('dblclick', opts));
    }
    return {
      clicked: true,
      tag: el.tagName.toLowerCase(),
      selector: cssPath(el),
      text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      url: location.href
    };
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function typeIntoElement(params) {
    const el = findTarget(params) || document.activeElement;
    if (!el || !(el instanceof HTMLElement)) {
      throw new Error('Target input element not found.');
    }
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    flashHighlight(el);
    el.focus({ preventScroll: true });

    const text = typeof params.text === 'string' ? params.text : '';
    const clear = params.clear !== false;

    if (el instanceof HTMLSelectElement) {
      const targetOpt = String(params.selectOption ?? text);
      const match = Array.from(el.options).find(
        (opt) => opt.value === targetOpt || opt.text.trim().toLowerCase() === targetOpt.toLowerCase()
      );
      if (!match) throw new Error(`Option "${targetOpt}" not found in <select>.`);
      setNativeValue(el, match.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { typed: true, tag: 'select', value: el.value };
    }

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const nextVal = clear ? text : (el.value || '') + text;
      setNativeValue(el, nextVal);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      const nextText = clear ? text : (el.innerText || '') + text;
      el.innerText = nextText;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    } else {
      throw new Error(`Element <${el.tagName.toLowerCase()}> is not editable.`);
    }

    if (params.pressEnter) {
      const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
      el.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
      el.dispatchEvent(new KeyboardEvent('keyup', enterOpts));
      if (el.form && typeof el.form.requestSubmit === 'function') {
        try {
          el.form.requestSubmit();
        } catch (_) {
          // ignore if blocked
        }
      }
    }

    return {
      typed: true,
      tag: el.tagName.toLowerCase(),
      selector: cssPath(el),
      valueLength: text.length
    };
  }

  function pressKey(params) {
    const el = findTarget(params) || document.activeElement || document.body;
    if (el instanceof HTMLElement && typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
    const key = String(params.key || 'Enter');
    const opts = {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      ctrlKey: Boolean(params.ctrl),
      shiftKey: Boolean(params.shift),
      altKey: Boolean(params.alt),
      metaKey: Boolean(params.meta),
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return { pressed: key, target: el instanceof Element ? cssPath(el) : 'document' };
  }

  function scrollPage(params) {
    const dir = params.direction || 'down';
    const amount = typeof params.amount === 'number' ? params.amount : 600;
    const target = findTarget(params);
    if (target && target !== document.body && target !== document.documentElement) {
      if (dir === 'top') target.scrollTop = 0;
      else if (dir === 'bottom') target.scrollTop = target.scrollHeight;
      else if (dir === 'up') target.scrollBy({ top: -amount, behavior: 'instant' });
      else if (dir === 'down') target.scrollBy({ top: amount, behavior: 'instant' });
      else if (dir === 'left') target.scrollBy({ left: -amount, behavior: 'instant' });
      else if (dir === 'right') target.scrollBy({ left: amount, behavior: 'instant' });
      return { scrolled: true, target: cssPath(target), scrollTop: target.scrollTop, scrollLeft: target.scrollLeft };
    }
    if (dir === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
    else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else if (dir === 'up') window.scrollBy({ top: -amount, behavior: 'instant' });
    else if (dir === 'down') window.scrollBy({ top: amount, behavior: 'instant' });
    else if (dir === 'left') window.scrollBy({ left: -amount, behavior: 'instant' });
    else if (dir === 'right') window.scrollBy({ left: amount, behavior: 'instant' });
    return {
      scrolled: true,
      x: Math.round(window.scrollX),
      y: Math.round(window.scrollY),
      maxY: Math.round(document.documentElement.scrollHeight)
    };
  }

  async function waitForCondition(params) {
    if (typeof params.ms === 'number' && !params.selector && !params.text) {
      const delay = Math.min(15000, Math.max(50, params.ms));
      await new Promise((r) => setTimeout(r, delay));
      return { waitedMs: delay };
    }
    const timeoutMs = Math.min(20000, Math.max(200, typeof params.timeoutMs === 'number' ? params.timeoutMs : 8000));
    const state = params.state || 'visible';

    const check = () => {
      if (params.selector) {
        const el = document.querySelector(String(params.selector));
        if (state === 'hidden') return !el || !isVisible(el);
        if (state === 'attached') return Boolean(el);
        return Boolean(el && isVisible(el));
      }
      if (params.text) {
        const txt = document.body ? document.body.innerText || '' : '';
        return txt.includes(String(params.text));
      }
      return true;
    };

    if (check()) return { matched: true, elapsedMs: 0 };

    const started = Date.now();
    return new Promise((resolve, reject) => {
      let done = false;
      const observer = new MutationObserver(() => {
        if (!done && check()) {
          done = true;
          clearTimeout(timer);
          observer.disconnect();
          resolve({ matched: true, elapsedMs: Date.now() - started });
        }
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        observer.disconnect();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${params.selector || params.text || 'condition'}.`));
      }, timeoutMs);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    });
  }

  // Interactive Click-to-Edit element picker
  let pickerActive = false;
  function startPicker() {
    if (pickerActive) return { started: true };
    pickerActive = true;

    const box = document.createElement('div');
    box.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #35e0a1;background:rgba(53,224,161,0.12);border-radius:4px;transition:all 60ms ease;';
    const tip = document.createElement('div');
    tip.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483647;background:#0c0d0f;color:#eceef2;border:1px solid #35e0a1;border-radius:5px;padding:3px 7px;font:11px/1.35 Consolas,monospace;box-shadow:0 4px 16px rgba(0,0,0,0.5);max-width:340px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    document.documentElement.appendChild(box);
    document.documentElement.appendChild(tip);

    const prevCursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = 'crosshair';
    let lastTarget = null;

    const cleanup = () => {
      pickerActive = false;
      document.documentElement.style.cursor = prevCursor;
      box.remove();
      tip.remove();
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };

    const onMove = (e) => {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      if (!target || target === box || target === tip) return;
      lastTarget = target;
      const rect = target.getBoundingClientRect();
      requestAnimationFrame(() => {
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        const sel = cssPath(target);
        tip.textContent = `${sel} (${Math.round(rect.width)}×${Math.round(rect.height)})`;
        tip.style.left = `${Math.min(window.innerWidth - 260, Math.max(8, rect.left))}px`;
        tip.style.top = `${rect.top > 28 ? rect.top - 26 : rect.bottom + 6}px`;
      });
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup();
      }
    };

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = lastTarget || document.elementFromPoint(e.clientX, e.clientY);
      cleanup();
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const cs = window.getComputedStyle(target);
      const payload = {
        url: location.href,
        title: document.title,
        selector: cssPath(target),
        tag: target.tagName.toLowerCase(),
        text: (target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 1000),
        html: (target.outerHTML || '').slice(0, 8000),
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        styles: {
          display: cs.display,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          fontSize: cs.fontSize,
          fontFamily: cs.fontFamily
        }
      };
      void chrome.runtime.sendMessage({ type: 'PICKED_ELEMENT', payload });
      showToast(`Picked ${payload.selector} — sent to DRE Code`);
    };

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    showToast('Click any element to send to DRE Code (Esc to cancel)');
    return { started: true };
  }

  function showToast(message) {
    const existing = document.getElementById('__dre_bridge_toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.id = '__dre_bridge_toast';
    toast.textContent = message;
    toast.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#111215;color:#eceef2;border:1px solid #35e0a1;border-radius:8px;padding:9px 14px;font:500 12px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,0.45);';
    document.documentElement.appendChild(toast);
    setTimeout(() => toast.remove(), 2600);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      try {
        switch (message?.type) {
          case 'READ_PAGE':
            sendResponse({ ok: true, result: readPage(message.params || {}) });
            break;
          case 'CLICK':
            sendResponse({ ok: true, result: clickElement(message.params || {}) });
            break;
          case 'TYPE':
            sendResponse({ ok: true, result: typeIntoElement(message.params || {}) });
            break;
          case 'PRESS_KEY':
            sendResponse({ ok: true, result: pressKey(message.params || {}) });
            break;
          case 'SCROLL':
            sendResponse({ ok: true, result: scrollPage(message.params || {}) });
            break;
          case 'WAIT':
            sendResponse({ ok: true, result: await waitForCondition(message.params || {}) });
            break;
          case 'START_PICKER':
            sendResponse({ ok: true, result: startPicker() });
            break;
          case 'SHOW_TOAST':
            showToast(String(message.text || 'Sent to DRE Code'));
            sendResponse({ ok: true });
            break;
          default:
            sendResponse({ ok: false, error: `Unknown content command: ${message?.type}` });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  });
})();
