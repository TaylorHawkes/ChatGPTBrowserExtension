// Functions injected into web pages with chrome.scripting.executeScript. Each
// one must be self-contained: it runs in the page, not in the extension.

// Read the page: title, URL, selected text, main text, visible form fields and
// tables. Fields get a data-cbe-ref attribute so actions can target them later.
export function extractPage(maxChars) {
  const clean = s => (s || '').replace(/[ \t ]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  const selection = clean(String(getSelection() || '')).slice(0, 6000);

  const candidates = [...document.querySelectorAll('article, main, [role="main"], #content, .content, #main')];
  let root = candidates.map(e => [e, (e.innerText || '').length]).sort((a, b) => b[1] - a[1])[0]?.[0];
  let text = clean(root?.innerText);
  const bodyText = clean(document.body?.innerText);
  if (!root || text.length < 600 || text.length < bodyText.length * 0.25) text = bodyText;
  // Video pages: include the description and visible transcript text if any.
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars);

  const labelFor = e => {
    const byFor = e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`);
    const wrap = e.closest('label');
    const aria = e.getAttribute('aria-label') || (e.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.innerText).filter(Boolean).join(' ');
    let t = clean(byFor?.innerText || aria || wrap?.innerText || e.placeholder || e.title || e.name || e.id || '');
    if (!t) {
      // Nearby text: previous sibling or the field's container heading.
      const prev = e.previousElementSibling?.innerText || e.parentElement?.previousElementSibling?.innerText || '';
      t = clean(prev);
    }
    return t.slice(0, 80);
  };
  window.__cbeRefN ||= 0;
  const fields = [];
  const skip = /^(hidden|password|file|submit|button|image|reset)$/i;
  for (const e of document.querySelectorAll('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
    if (fields.length >= 80) break;
    if (e.tagName === 'INPUT' && skip.test(e.type)) continue;
    if (e.disabled || e.readOnly) continue;
    const r = e.getBoundingClientRect();
    const style = getComputedStyle(e);
    const radioOrCheck = /^(checkbox|radio)$/i.test(e.type);
    if (!radioOrCheck && (r.width < 2 || r.height < 2 || style.visibility === 'hidden' || style.display === 'none')) continue;
    if (!e.dataset.cbeRef) e.dataset.cbeRef = 'f' + (++window.__cbeRefN);
    const f = { ref: e.dataset.cbeRef, type: e.tagName === 'SELECT' ? 'select' : e.isContentEditable ? 'richtext' : (e.type || e.tagName).toLowerCase(), label: labelFor(e) };
    if (e.tagName === 'SELECT') { f.value = e.selectedOptions[0]?.text || ''; f.options = [...e.options].map(o => o.text.trim()).filter(Boolean).slice(0, 40); }
    else if (radioOrCheck) { f.value = e.checked ? 'checked' : 'unchecked'; if (e.type === 'radio') f.label = `${e.name}: ${f.label}`; }
    else if (e.isContentEditable) f.value = clean(e.innerText).slice(0, 200);
    else f.value = (e.value || '').slice(0, 200);
    fields.push(f);
  }

  const tables = [...document.querySelectorAll('table')].filter(t => t.rows.length > 1).slice(0, 10).map((t, index) => {
    t.dataset.cbeTable = index;
    return { index, rows: t.rows.length, head: clean([...t.rows[0].cells].map(c => c.innerText).join(' | ')).slice(0, 120) };
  });

  return { title: document.title, url: location.href, selection, text, truncated, fields, tables };
}

// Apply the actions the user approved. Returns one result per action.
export function applyActions(actions) {
  const results = [];
  const norm = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const setNative = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter ? setter.call(el, value) : (el.value = value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const flash = el => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const r = el.getBoundingClientRect();
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'absolute', left: r.left + scrollX - 6 + 'px', top: r.top + scrollY - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px',
      border: '3px solid #10a37f', borderRadius: '8px', boxShadow: '0 0 0 4000px rgba(0,0,0,.08)', zIndex: 2147483647, pointerEvents: 'none', transition: 'opacity .6s',
    });
    box.className = 'cbe-highlight';
    document.body.appendChild(box);
    setTimeout(() => (box.style.opacity = '0'), 3500);
    setTimeout(() => box.remove(), 4200);
  };

  for (const a of actions) {
    try {
      if (a.type === 'fill') {
        const el = document.querySelector(`[data-cbe-ref="${CSS.escape(String(a.ref))}"]`);
        if (!el) { results.push({ ok: false, error: 'Field not found' }); continue; }
        if (el.type === 'password') { results.push({ ok: false, error: 'Passwords are never filled' }); continue; }
        const v = String(a.value ?? '');
        if (el.tagName === 'SELECT') {
          const opt = [...el.options].find(o => norm(o.text) === norm(v)) || [...el.options].find(o => norm(o.text).includes(norm(v)) || norm(o.value) === norm(v));
          if (!opt) { results.push({ ok: false, error: `No option "${v}"` }); continue; }
          el.value = opt.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (/^(checkbox|radio)$/i.test(el.type)) {
          const want = /^(true|yes|checked|on|1)$/i.test(v);
          if (el.checked !== want) el.click();
        } else if (el.isContentEditable) {
          el.focus();
          document.execCommand('selectAll', false);
          document.execCommand('insertText', false, v);
        } else {
          el.focus();
          setNative(el, v);
        }
        el.style.outline = '2px solid #10a37f';
        setTimeout(() => (el.style.outline = ''), 2500);
        results.push({ ok: true });
      } else if (a.type === 'highlight') {
        const target = norm(a.text);
        if (!target) { results.push({ ok: false, error: 'Nothing to find' }); continue; }
        // Find the smallest visible element whose text contains the target.
        let best = null;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        for (let n = walker.currentNode; n; n = walker.nextNode()) {
          if (n.closest('script,style,noscript,.cbe-highlight')) continue;
          const t = norm(n.innerText || n.value || n.getAttribute?.('aria-label'));
          if (!t.includes(target)) continue;
          const r = n.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          if (!best || t.length <= norm(best.innerText || best.value || '').length) best = n;
        }
        if (!best) { results.push({ ok: false, error: `Couldn't find "${a.text}"` }); continue; }
        flash(best);
        results.push({ ok: true });
      } else if (a.type === 'extract_table') {
        const t = document.querySelector(`table[data-cbe-table="${Number(a.index) || 0}"]`) || document.querySelectorAll('table')[Number(a.index) || 0];
        if (!t) { results.push({ ok: false, error: 'Table not found' }); continue; }
        const q = s => /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        const csv = [...t.rows].map(r => [...r.cells].map(c => q(c.innerText.replace(/\s+/g, ' ').trim())).join(',')).join('\n');
        flash(t);
        results.push({ ok: true, csv });
      } else {
        results.push({ ok: false, error: `Unknown action ${a.type}` });
      }
    } catch (e) {
      results.push({ ok: false, error: String(e.message || e) });
    }
  }
  return results;
}

// ---- Browser control ("Do it" mode) ----

// Snapshot of the page for the agent: interactive elements with stable ids,
// the visible text, scroll position and any dialogs the page tried to show.
export function observePage(opts) {
  const maxEls = opts?.maxEls || 200, maxText = opts?.maxText || 14000;
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const vh = innerHeight, vw = innerWidth;
  window.__cbeId ||= 0;
  const sel = 'a[href], button, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="combobox"], [contenteditable="true"], [contenteditable=""], [onclick], [tabindex]:not([tabindex="-1"])';
  const seen = new Set();
  const items = [];
  // Link targets, kept short: a path for this site, host + path for others,
  // without tracking parameters. Nothing for "#" and script links.
  const shortHref = e => {
    const raw = e.getAttribute('href') || '';
    if (!raw || raw === '#' || /^javascript:/i.test(raw)) return '';
    try {
      const u = new URL(e.href);
      if (!/^https?:$/.test(u.protocol)) return raw.slice(0, 60);
      const q = [...u.searchParams].filter(([k]) => !/^(utm_|ref|regsource|fbclid|gclid|mc_|spm|ved|ei|sa|usg)/i.test(k));
      const search = q.length ? '?' + new URLSearchParams(q).toString() : '';
      const s = (u.origin === location.origin ? '' : u.host) + u.pathname + (search.length <= 40 ? search : '') + (u.origin === location.origin && u.pathname === location.pathname ? u.hash : '');
      return s.slice(0, 70);
    } catch { return raw.slice(0, 60); }
  };
  const labelOf = e => {
    const byFor = e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`);
    const aria = e.getAttribute('aria-label') || (e.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.innerText).filter(Boolean).join(' ');
    const own = e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT' ? '' : e.innerText;
    const img = e.querySelector?.('img[alt]')?.alt;
    return clean(aria || byFor?.innerText || own || e.closest('label')?.innerText || e.placeholder || e.title || img || e.value || e.name || '').slice(0, 90);
  };
  for (const e of document.querySelectorAll(sel)) {
    if (seen.has(e)) continue;
    seen.add(e);
    if (e.closest('cbe-writer')) continue;
    if (e.tagName === 'INPUT' && e.type === 'hidden') continue;
    const r = e.getBoundingClientRect();
    const st = getComputedStyle(e);
    const tiny = r.width < 2 || r.height < 2;
    const isBox = e.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(e.type);
    if ((tiny && !isBox) || st.visibility === 'hidden' || st.display === 'none' || (st.opacity === '0' && !isBox)) continue;
    // Skip elements nested in another clickable element with the same text.
    const parent = e.parentElement?.closest(sel);
    if (parent && seen.has(parent) && clean(parent.innerText) === clean(e.innerText) && !/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName)) continue;
    if (!e.dataset.cbeId) e.dataset.cbeId = String(++window.__cbeId);
    const inView = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    const tag = e.tagName.toLowerCase();
    const role = e.getAttribute('role');
    let kind = role || (tag === 'a' ? 'link' : tag === 'input' ? `input[${(e.type || 'text').toLowerCase()}]` : tag);
    if (e.isContentEditable && tag !== 'input' && tag !== 'textarea') kind = 'editor';
    const item = { id: e.dataset.cbeId, kind, label: labelOf(e), inView, y: Math.round(r.top + scrollY) };
    if (tag === 'a') item.href = shortHref(e);
    if (tag === 'select') { item.options = [...e.options].map(o => clean(o.text)).slice(0, 25); item.value = clean(e.selectedOptions[0]?.text); }
    else if (isBox || role === 'checkbox' || role === 'switch' || role === 'radio') item.checked = isBox ? e.checked : e.getAttribute('aria-checked') === 'true';
    else if (tag === 'input' || tag === 'textarea') item.value = e.type === 'password' ? (e.value ? '••••' : '') : (e.value || '').slice(0, 200);
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (e.type === 'submit' || (tag === 'button' && e.form && (e.type || 'submit') === 'submit')) item.submits = (e.form?.method || 'get').toLowerCase();
    items.push(item);
  }
  // Custom widgets (quiz answers, cards, chips) are often plain elements with a
  // click handler. Include visible ones that look clickable and aren't inside
  // something already listed.
  let extra = 0;
  for (const e of document.body.querySelectorAll('div, span, li, img, svg, p, td, label')) {
    if (extra >= 60) break;
    if (seen.has(e) || e.closest(sel) || e.closest('cbe-writer')) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > vh || r.width > vw * 0.9) continue;
    const st = getComputedStyle(e);
    if (st.cursor !== 'pointer' || getComputedStyle(e.parentElement || e).cursor === 'pointer' && e.parentElement !== document.body) continue;
    if (e.querySelector(sel)) continue;
    const label = labelOf(e) || e.getAttribute('alt') || '';
    if (!label && e.tagName !== 'IMG') continue;
    seen.add(e);
    if (!e.dataset.cbeId) e.dataset.cbeId = String(++window.__cbeId);
    items.push({ id: e.dataset.cbeId, kind: 'clickable', label: label.slice(0, 90), inView: true, y: Math.round(r.top + scrollY) });
    extra++;
  }
  // Everything on screen (in page order), then the nearest off-screen
  // elements; the agent scrolls to reach the rest.
  const top = scrollY, bottom = scrollY + vh;
  const dist = e => (e.y < top ? top - e.y : e.y - bottom);
  const onScreen = items.filter(e => e.inView).sort((a, b) => a.y - b.y).slice(0, maxEls);
  const offScreen = items.filter(e => !e.inView).sort((a, b) => dist(a) - dist(b)).slice(0, Math.min(opts?.maxOff ?? 50, maxEls - onScreen.length));
  const els = onScreen.concat(offScreen.sort((a, b) => a.y - b.y));

  // Text: what's on screen first, then the rest of the page.
  const visible = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n = 0;
  for (let t = walker.nextNode(); t && n < 3500; t = walker.nextNode()) {
    const p = t.parentElement;
    if (!p || p.closest('script,style,noscript,cbe-writer')) continue;
    const s = clean(t.textContent);
    if (!s) continue;
    const r = p.getBoundingClientRect();
    if (r.bottom > 0 && r.top < vh && r.width > 0) { visible.push(s); n += s.length + 1; }
  }
  const fullText = clean(document.body?.innerText);
  const text = fullText.slice(0, maxText);
  const dialogs = JSON.parse(document.documentElement.dataset.cbeDialogs || '[]');
  document.documentElement.dataset.cbeDialogs = '[]';
  const copied = document.documentElement.dataset.cbeCopied || '';
  delete document.documentElement.dataset.cbeCopied;
  return {
    url: location.href, title: document.title, scrollY: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: vh,
    elements: els, total: items.length, visibleText: visible.join(' ').slice(0, 3500), text, textTotal: fullText.length, dialogs, copied,
  };
}

// Page dialogs (alert/confirm/prompt) would freeze the page for the agent.
// Replace them in the page's own world and record what they said.
export function installDialogStub() {
  if (window.__cbeDialogStub) return;
  window.__cbeDialogStub = true;
  const rec = (type, msg) => {
    const list = JSON.parse(document.documentElement.dataset.cbeDialogs || '[]');
    list.push({ type, message: String(msg ?? '').slice(0, 300) });
    document.documentElement.dataset.cbeDialogs = JSON.stringify(list.slice(-5));
  };
  // Remember what the page puts on the clipboard ("Copy link" buttons), so
  // the agent can read it without clipboard permission.
  const copied = t => { if (t) document.documentElement.dataset.cbeCopied = String(t).slice(0, 2000); };
  try {
    const wt = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (wt) navigator.clipboard.writeText = t => { copied(t); return wt(t); };
    const w = navigator.clipboard?.write?.bind(navigator.clipboard);
    if (w) navigator.clipboard.write = items => {
      for (const it of items || []) {
        const type = it.types?.find(t => /text\/plain/i.test(t)) || it.types?.find(t => /text\/html/i.test(t));
        if (type) it.getType(type).then(b => b.text()).then(t => copied(/html/.test(type) ? t.replace(/<[^>]+>/g, ' ') : t)).catch(() => {});
      }
      return w(items);
    };
    const sd = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (type, v) { if (/text\/plain/i.test(type)) copied(v); return sd.call(this, type, v); };
    document.addEventListener('copy', () => setTimeout(() => { const sel = String(getSelection() || ''); if (sel && !document.documentElement.dataset.cbeCopied) copied(sel); }), true);
  } catch {}
  window.alert = m => rec('alert', m);
  window.confirm = m => { rec('confirm (answered OK)', m); return true; };
  window.prompt = (m, d) => { rec('prompt (answered with default)', m); return d ?? ''; };
}

// Perform one agent action on the page.
export function performAction(a) {
  try {
    return run();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  function run() {
  let el = a.id != null ? document.querySelector(`[data-cbe-id="${CSS.escape(String(a.id))}"]`) : null;
  // Apps that redraw their lists give elements new ids. Find the same control
  // again by its label (only if exactly one matches).
  if (!el && a._label) {
    const norm = x => (x || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const want = norm(a._label);
    const hits = [...document.querySelectorAll('a[href], button, input, textarea, select, [role], [contenteditable], [onclick], [tabindex]')].filter(e =>
      [e.getAttribute('aria-label'), e.innerText, e.placeholder, e.value, e.title].some(v => norm(v) === want) && e.getBoundingClientRect().width > 0);
    if (hits.length === 1) el = hits[0];
  }
  const need = () => { if (!el) throw new Error(`element ${a.id} not found (the page may have changed)`); };
  const describe = e => {
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName);
    const byFor = e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)?.innerText;
    const t = e.getAttribute('aria-label') || (field ? byFor || e.labels?.[0]?.innerText || e.placeholder || e.name || e.title : e.innerText || e.value || e.title) || e.tagName;
    return t.replace(/\s+/g, ' ').trim().slice(0, 60);
  };
  const fire = (e, type, init = {}) => e.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));
  const setValue = (e, v) => {
    const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : e.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter ? setter.call(e, v) : (e.value = v);
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const key = (e, k) => {
    const code = { Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', ArrowDown: 'ArrowDown', ArrowUp: 'ArrowUp', Backspace: 'Backspace', ' ': 'Space' }[k] || k;
    const keyCode = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, Backspace: 8, ' ': 32 }[k] || 0;
    for (const type of ['keydown', 'keypress', 'keyup']) e.dispatchEvent(new KeyboardEvent(type, { key: k, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true }));
  };
  const flash = e => {
    const old = e.style.outline;
    e.style.outline = '3px solid #10a37f';
    setTimeout(() => (e.style.outline = old), 900);
  };

  switch (a.type) {
    case 'click': {
      need();
      if (el.disabled) throw new Error('that element is disabled');
      el.scrollIntoView({ block: 'center', inline: 'center' });
      // Keep the agent in this tab: open new-tab links here instead.
      const link = el.closest('a[target]');
      if (link && link.target !== '_self') link.target = '_self';
      flash(el);
      const r = el.getBoundingClientRect();
      const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      fire(el, 'pointerover', at); fire(el, 'mouseover', at);
      fire(el, 'pointerdown', at); fire(el, 'mousedown', at);
      if (el.focus) el.focus({ preventScroll: true });
      fire(el, 'pointerup', at); fire(el, 'mouseup', at);
      el.click();
      return { ok: true, did: `Clicked “${describe(el)}”` };
    }
    case 'type': {
      need();
      if (el.type === 'password') throw new Error('typing passwords is not allowed');
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const ident = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`.toLowerCase();
      if (/^cc-(number|csc|exp)/.test(ac) || /(card ?number|cardnumber|credit ?card|\bcvc\b|\bcvv\b|security code|\bcsc\b)/.test(ident))
        throw new Error('typing payment card details is not allowed');
      el.scrollIntoView({ block: 'center' });
      el.focus();
      let text = String(a.text ?? '');
      // Date fields only take YYYY-MM-DD; accept "01/15/2027" or "January 15, 2027" too.
      if (el.tagName === 'INPUT' && el.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(text.trim())) {
        const t = text.trim();
        const m = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
        let d = null;
        if (m) d = +m[1] > 12 ? [m[3], m[2], m[1]] : [m[3], m[1], m[2]];
        else { const p = new Date(t); if (!isNaN(p)) d = [p.getFullYear(), p.getMonth() + 1, p.getDate()]; }
        if (d) text = `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
      }
      if (el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
        if (a.clear !== false) document.execCommand('selectAll', false);
        text.split('\n').forEach((line, i) => { if (i) document.execCommand('insertLineBreak'); if (line) document.execCommand('insertText', false, line); });
      } else {
        setValue(el, a.clear === false ? (el.value || '') + text : text);
      }
      flash(el);
      // Date, time and number fields silently drop text they can't take.
      if (el.tagName === 'INPUT' && text && !el.value && /^(date|time|datetime-local|month|week|number)$/.test(el.type))
        throw new Error(`this ${el.type} field didn't accept “${text}”` + (el.type === 'date' ? ' (use YYYY-MM-DD)' : el.type === 'time' ? ' (use HH:MM, 24-hour)' : ''));
      if (a.enter) {
        key(el, 'Enter');
        // Synthetic Enter doesn't submit forms; do it the way a browser would.
        if (el.form && el.tagName === 'INPUT') el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
      }
      return { ok: true, did: `Typed “${text.slice(0, 50)}${text.length > 50 ? '…' : ''}” into “${describe(el)}”${a.enter ? ' and pressed Enter' : ''}` };
    }
    case 'select': {
      need();
      const want = String(a.option ?? '').toLowerCase().trim();
      if (el.tagName === 'SELECT') {
        const opt = [...el.options].find(o => o.text.trim().toLowerCase() === want) || [...el.options].find(o => o.text.toLowerCase().includes(want) || o.value.toLowerCase() === want);
        if (!opt) throw new Error(`no option “${a.option}”`);
        setValue(el, opt.value);
        return { ok: true, did: `Chose “${opt.text.trim()}” in “${describe(el)}”` };
      }
      throw new Error('not a dropdown; click it and then click the option instead');
    }
    case 'check': {
      need();
      const want = a.checked !== false;
      const cur = el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.getAttribute('aria-checked') === 'true';
      if (cur !== want) { el.scrollIntoView({ block: 'center' }); el.click(); }
      return { ok: true, did: `${want ? 'Checked' : 'Unchecked'} “${describe(el)}”` };
    }
    case 'scroll': {
      if (el) { el.scrollIntoView({ block: 'center' }); return { ok: true, did: `Scrolled to “${describe(el)}”` }; }
      const dy = (a.direction === 'up' ? -1 : 1) * innerHeight * 0.85;
      const before = scrollY;
      scrollBy(0, dy);
      return { ok: true, did: `Scrolled ${a.direction === 'up' ? 'up' : 'down'}`, note: scrollY === before ? 'page did not move (already at the end)' : undefined };
    }
    case 'press': {
      const target = el || document.activeElement || document.body;
      key(target, a.key || 'Enter');
      if ((a.key || 'Enter') === 'Enter' && target.form && target.tagName === 'INPUT') target.form.requestSubmit ? target.form.requestSubmit() : target.form.submit();
      return { ok: true, did: `Pressed ${a.key || 'Enter'}` };
    }
    case 'click_at': {
      const x = Number(a.x) * (a._scale || 1), y = Number(a.y) * (a._scale || 1);
      const target = document.elementFromPoint(x, y);
      if (!target) throw new Error('nothing at that point');
      const at = { clientX: x, clientY: y, button: 0 };
      for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) fire(target, t, at);
      return { ok: true, did: `Clicked at (${Math.round(x)}, ${Math.round(y)}) on “${describe(target)}”` };
    }
    case 'hover': {
      need();
      el.scrollIntoView({ block: 'center' });
      fire(el, 'pointerover'); fire(el, 'mouseover'); fire(el, 'mouseenter');
      return { ok: true, did: `Hovered “${describe(el)}”` };
    }
    default:
      throw new Error(`unknown action “${a.type}”`);
  }
  }
}

// Text, role and form details for an element, so the extension can decide
// whether an action needs the user's approval.
export function describeTarget(id) {
  const el = document.querySelector(`[data-cbe-id="${CSS.escape(String(id))}"]`);
  if (!el) return null;
  const form = el.form || el.closest('form');
  return {
    text: (el.getAttribute('aria-label') || el.innerText || el.value || el.title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    tag: el.tagName.toLowerCase(), type: (el.type || '').toLowerCase(),
    formMethod: form ? (form.getAttribute('method') || 'get').toLowerCase() : null,
    formSearch: !!(form && (form.getAttribute('role') === 'search' || form.querySelector('input[type=search]') || /search|query|find/i.test(form.action || ''))),
    href: el.closest('a')?.getAttribute('href') || null,
  };
}
