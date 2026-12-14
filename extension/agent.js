// "Do it" mode: ChatGPT operates the user's tab step by step. Each step it
// sees the page (elements, text, screenshot), picks actions, and we run them.
// Actions that can't be undone wait for the user's approval.

import { observePage, performAction, installDialogStub, describeTarget } from './pagetools.js';
import { askReason } from './policy.js';

export const MAX_STEPS = 30;
const RISKY_RE = /\b(buy( now)?|purchase|pay( now)?|place (your |my )?order|complete (order|purchase|booking)|submit|send|post|publish|delete|confirm|unsubscribe|cancel (my |your )?(subscription|order|account|membership|plan|booking)|transfer|book( now)?|reserve|sign up|register|create account|save changes|deactivate|close account)\b/i;
const NAV_ACTIONS = new Set(['click', 'click_at', 'navigate', 'back', 'press', 'type']);

const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastScale = 1; // screenshot pixels -> page CSS pixels

async function inTab(tabId, func, args = [], world = 'ISOLATED') {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world });
  return res?.result;
}

// Wait for the tab to finish loading after an action that may navigate, then
// until the page stops changing (instead of fixed delays).
async function settle(tabId, beforeUrl) {
  await sleep(150);
  const t0 = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('The tab was closed.');
    if (tab.status === 'complete') break;
    if (Date.now() - t0 > 15000) break;
    await sleep(150);
  }
  await inTab(tabId, domQuiet, [300, 2500]).catch(() => sleep(400));
  return (await chrome.tabs.get(tabId)).url;
}

// Resolves once the page has had no DOM changes for quietMs (or after maxMs).
function domQuiet(quietMs, maxMs) {
  return new Promise(resolve => {
    let timer;
    const end = () => { obs.disconnect(); clearTimeout(cap); resolve(true); };
    const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(end, quietMs); });
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(end, quietMs);
    const cap = setTimeout(end, maxMs);
  });
}

async function screenshot(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) return null;
    const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    // Downscale to keep requests small.
    const bmp = await createImageBitmap(await (await fetch(url)).blob());
    const scale = Math.min(1, 1100 / bmp.width);
    lastScale = tab.width ? tab.width / (bmp.width * scale) : 1 / scale;
    const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.65 });
    return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  } catch {
    return null;
  }
}

function pageReport(obs) {
  if (obs.error) return `URL: ${obs.url}\n(This page can't be read or controlled: ${obs.error}. Navigate to a normal web page.)`;
  const lines = [
    `URL: ${obs.url}`,
    `Title: ${obs.title}`,
    `Scroll: ${obs.scrollY}px of ${obs.height}px (window height ${obs.viewport}px)`,
  ];
  if (obs.copied) lines.push(`The page just copied this to the clipboard: ${obs.copied}`);
  if (obs.dialogs?.length) lines.push('The page showed dialogs: ' + obs.dialogs.map(d => `${d.type}: "${d.message}"`).join('; '));
  lines.push('', 'ELEMENTS ([id] kind "label" details; ↓ below / ↑ above the visible area):');
  for (const e of obs.elements) {
    let l = `[${e.id}] ${e.kind} "${e.label}"`;
    if (e.value !== undefined && e.value !== '') l += ` value="${e.value}"`;
    if (e.options) l += ` options: ${e.options.join(' | ')}`;
    if (e.checked !== undefined) l += e.checked ? ' (checked)' : ' (unchecked)';
    if (e.disabled) l += ' (disabled)';
    if (e.href && !/^javascript:/i.test(e.href)) l += ` -> ${e.href}`;
    if (e.submits) l += ` (submits ${e.submits.toUpperCase()} form)`;
    if (!e.inView) l += e.y > obs.scrollY ? ' ↓' : ' ↑';
    lines.push(l);
  }
  if (obs.total > obs.elements.length) lines.push(`(${obs.total - obs.elements.length} more elements not listed; scroll to reach them)`);
  const cut = obs.textTotal > (obs.text || '').length;
  // On-screen text is only needed when the full text below is cut off.
  if (cut || obs.scrollY > 0) lines.push('', 'TEXT ON SCREEN:', obs.visibleText || '(none)');
  lines.push('', cut ? `PAGE TEXT (from the top; only the first ${obs.text.length} of ${obs.textTotal} characters):` : 'PAGE TEXT (the whole page):', obs.text || '(none)');
  if (cut) lines.push(`(PAGE TEXT IS CUT OFF: ${obs.textTotal - obs.text.length} more characters are not shown. Before saying something isn't on this page, or giving a count or "all of" answer, scroll down: TEXT ON SCREEN will then show what's there.)`);
  return lines.join('\n');
}

// Parts that stay the same between steps come first, so the model provider
// can reuse its cache of them.
function buildPrompt(task, history, obs, step) {
  return [
    `TASK: ${task}`,
    '',
    'DONE SO FAR:',
    history.length ? history.slice(-25).join('\n') : '(nothing yet)',
    '',
    'CURRENT PAGE',
    pageReport(obs),
    '',
    `STEP: ${step} (stop by ${MAX_STEPS})`,
  ].join('\n');
}

// The first complete {...} in the reply (models sometimes send several in a row).
function firstObject(s) {
  const a = s.indexOf('{');
  if (a < 0) return null;
  let depth = 0, str = false, esc = false;
  for (let i = a; i < s.length; i++) {
    const c = s[i];
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return s.slice(a, i + 1);
  }
  return null;
}

function parseDecision(text) {
  const s = text.replace(/^```(?:json)?/m, '').replace(/```\s*$/m, '');
  const obj = firstObject(s);
  if (!obj) throw new Error('no JSON');
  const d = JSON.parse(obj);
  d.actions = Array.isArray(d.actions) ? d.actions.slice(0, 4) : [];
  d.status = ['continue', 'done', 'ask'].includes(d.status) ? d.status : (d.actions.length ? 'continue' : 'done');
  return d;
}

// One model call over the shared "llm" port. Resolves with the full text.
function callModel(text, image, signal) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'llm' });
    let out = '';
    const onAbort = () => { port.disconnect(); reject(new DOMException('stopped', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
    port.onMessage.addListener(m => {
      if (m.type === 'delta') out += m.text;
      else if (m.type === 'done') { signal.removeEventListener('abort', onAbort); port.disconnect(); resolve(out); }
      else if (m.type === 'error') { signal.removeEventListener('abort', onAbort); port.disconnect(); const e = new Error(m.message); e.code = m.code; reject(e); }
    });
    port.postMessage({ task: 'agent', text, image });
  });
}

// Is this an action that can't be undone? Returns { label } (the button's own
// text, for deciding whether to ask) or null.
async function riskyTarget(tabId, a, fallback) {
  const t = a.id != null && (a.type === 'click' || a.type === 'type' || a.type === 'press')
    ? await inTab(tabId, describeTarget, [a.id]).catch(() => null) : null;
  const label = (t && t.text) || fallback;
  if (a.risky) return { label };
  if (!t) return null;
  if (a.type === 'click' || (a.type === 'type' && a.enter) || a.type === 'press') {
    // A real link to another page is just navigation; buttons are judged by their text.
    const plainLink = t.tag === 'a' && t.href && !/^(#|javascript:)/i.test(t.href);
    if (a.type === 'click' && !plainLink && RISKY_RE.test(t.text)) return { label };
    const submits = a.type !== 'click' || t.type === 'submit' || (t.tag === 'button' && t.formMethod && t.type !== 'button');
    if (submits && t.formMethod === 'post' && !t.formSearch) return { label };
  }
  return null;
}

function describeAction(a, obs) {
  const el = obs?.elements?.find(e => String(e.id) === String(a.id));
  const name = el ? `“${el.label || el.kind}”` : a.id != null ? `element ${a.id}` : '';
  switch (a.type) {
    case 'click': return `click ${name}`;
    case 'type': return `type “${String(a.text).slice(0, 60)}” into ${name}${a.enter ? ' and press Enter' : ''}`;
    case 'select': return `choose “${a.option}” in ${name}`;
    case 'check': return `${a.checked === false ? 'uncheck' : 'check'} ${name}`;
    case 'navigate': return `go to ${a.url}`;
    case 'press': return `press ${a.key}`;
    default: return a.type;
  }
}

// "May I submit the order?" style questions: the panel shows Yes / No buttons for these.
export function isPermissionQuestion(q = '') {
  return /\?\s*(\(yes\/no\))?\s*$/i.test(q.trim()) && !/^\W*(which|what|where|when|who|how)\b/i.test(q.trim()) && /\b(would you like me to|should i|do you want me to|do you approve|shall i|may i|can i|ok to|okay to|want me to|confirm|go ahead|proceed)\b/i.test(q);
}

// A yes/no permission question answered with a plain yes.
function approvesAction(question, answer) {
  const asked = isPermissionQuestion(question);
  const yes = /^\s*(y|yes|yeah|yea|yep|yup|sure|ok|okay|go ahead|do it|send( it)?|submit( it)?|confirm(ed)?|approved?|please do|sounds good|perfect)\b/i.test(answer || '');
  const but = /\b(no|not|don'?t|wait|stop|but|change|instead|except)\b/i.test(answer || '');
  return asked && yes && !but;
}

// ui: { thought(text), step(text, ok, note), approve(text) -> 'allow'|'skip'|'stop', ask(text) -> answer|null, done(text), status(text) }
export async function runAgent({ task, tabId, ui, signal, screenshots = true, autonomy = 'smart' }) {
  let lastTyped = '';   // shown on the approval card before something is sent
  let userWords = task; // the request plus the user's answers: what counts as "asked for"
  const history = [];
  const doneCount = {};
  let shotUrl = null, shotStep = 0, needLook = false;
  let approvedUntil = 0;   // a yes in chat approves the next final action until this step
  let lastObs = null;
  let parseFailures = 0;
  for (let step = 1; step <= MAX_STEPS; step++) {
    if (signal.aborted) return { stopped: true };
    ui.status('Looking at the page…');
    let obs;
    try {
      await inTab(tabId, installDialogStub, [], 'MAIN').catch(() => {});
      obs = await inTab(tabId, observePage, [{}]);
      if (obs?.copied) ui.step(`Copied to clipboard: ${obs.copied.slice(0, 200)}`, true);
      if (!obs) throw new Error('no result');
    } catch (e) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) { ui.done('The tab was closed, so I stopped.'); return { error: true }; }
      obs = { url: tab.url, error: /Cannot access|cannot be scripted|chrome:\/\//i.test(e.message) ? 'browser page' : e.message };
    }
    lastObs = obs;
    // Screenshots are the biggest part of each request, so send one only when
    // it's likely to help: a new page, after a failure or a position click,
    // and at least every third step.
    const wantShot = screenshots && !obs.error && (obs.url !== shotUrl || needLook || step - shotStep >= 3);
    const image = wantShot ? await screenshot(tabId) : null;
    if (image) { shotUrl = obs.url; shotStep = step; needLook = false; }
    ui.status('Thinking…');
    let decision;
    try {
      const text = await callModel(buildPrompt(task, history, obs, step) + (screenshots && !image && !obs.error ? '\n(No new screenshot this step: the page is the same one you saw, described above.)' : ''), image, signal);
      try { decision = parseDecision(text); } catch (pe) { pe.text = text; throw pe; }
    } catch (e) {
      if (e.name === 'AbortError' || signal.aborted) return { stopped: true };
      if (e.message === 'no JSON' || e instanceof SyntaxError) {
        if (++parseFailures <= 2) { history.push(`(Your last reply wasn't valid JSON. Reply with one JSON object only.)`); step--; continue; }
        // Still plain text: treat it as the model talking to the user, never show a parse error.
        const said = (e.text || '').replace(/```[\s\S]*?```/g, '').trim();
        // Never show the user raw JSON or code: only plain sentences.
        if (said && !/[{}\[\]]/.test(said.slice(0, 200))) {
          const answer = await ui.ask(said);
          if (answer == null || signal.aborted) return { stopped: true };
          history.push(`You said: ${said}\nUser answered: ${answer}`);
          parseFailures = 0;
          continue;
        }
        ui.done("I lost track of this task. Please try again, or tell me the next step.");
        return { error: true };
      }
      ui.error(e.message || 'Something went wrong.', e.code);
      return { error: true };
    }
    if (decision.thought) ui.thought(decision.thought);
    if (decision.status === 'done' && !decision.actions.length) { ui.done(decision.message || 'Done.'); return { done: true, message: decision.message }; }
    if (decision.status === 'ask' && !decision.actions.length) {
      const answer = await ui.ask(decision.message || 'How should I continue?');
      if (answer == null || signal.aborted) return { stopped: true };
      history.push(`You asked: ${decision.message}\nUser answered: ${answer}`);
      userWords += '\n' + answer;
      if (approvesAction(decision.message, answer)) approvedUntil = step + 2;
      continue;
    }

    // Run the actions.
    for (const a of decision.actions) {
      if (signal.aborted) return { stopped: true };
      const label = describeAction(a, obs);
      const risky = await riskyTarget(tabId, a, obs?.elements?.find(e => String(e.id) === String(a.id))?.label || label);
      // Re-read the mode: the user may have ticked "Just do it" on an earlier card.
      const mode = risky && (await chrome.storage.sync.get('settings')).settings?.autonomy === 'jfdi' ? 'jfdi' : autonomy;
      const reason = risky && askReason({ task: userWords, label: risky.label, action: a, mode });
      if (reason) {
        // The user already said yes to this in the chat ("Send it?" → "yes"):
        // that counts as approval for the next final action, once.
        if (step <= approvedUntil) {
          approvedUntil = 0;
          ui.step(`Approved in chat: ${label}`, true);
        } else {
        const choice = await ui.approve(label, { reason, draft: reason === 'send' ? lastTyped : '' });
        if (choice === 'stop' || signal.aborted) { ui.done('Stopped. Nothing else was done.'); return { stopped: true }; }
        if (choice === 'skip') { history.push(`${history.length + 1}. SKIPPED by the user: ${label}. Don't try it again; continue another way or finish.`); ui.step(`Skipped: ${label}`, false); continue; }
        }
      }
      const before = (await chrome.tabs.get(tabId).catch(() => ({}))).url;
      let result;
      try {
        if (a.type === 'navigate') {
          if (!/^https?:\/\//i.test(a.url || '')) throw new Error('only http(s) addresses are allowed');
          await chrome.tabs.update(tabId, { url: a.url });
          result = { ok: true, did: `Opened ${a.url}` };
        } else if (a.type === 'back') {
          await chrome.tabs.goBack(tabId);
          result = { ok: true, did: 'Went back' };
        } else if (a.type === 'wait') {
          await sleep(Math.min(10, Number(a.seconds) || 1) * 1000);
          result = { ok: true, did: `Waited ${Math.min(10, Number(a.seconds) || 1)}s` };
        } else {
          const known = obs?.elements?.find(e => String(e.id) === String(a.id));
          result = await inTab(tabId, performAction, [{ ...a, _label: known?.label, _scale: lastScale }]);
        }
      } catch (e) {
        result = { ok: false, error: (e.message || String(e)).replace(/^Error: /, '') };
      }
      if (!result) result = { ok: false, error: 'no result from the page' };
      if (result.ok && a.type === 'type' && String(a.text || '').length > 15) lastTyped = String(a.text);
      let after = before;
      if (result.ok && NAV_ACTIONS.has(a.type)) after = await settle(tabId, before).catch(() => before);
      const changed = after && after !== before;
      const line = result.ok
        ? `${result.did}${result.note ? ` (${result.note})` : ''}${changed ? ` → page is now ${after}` : ''}`
        : `FAILED to ${label}: ${result.error}`;
      history.push(`${history.length + 1}. ${line}`);
      if (!result.ok || a.type === 'click_at') needLook = true;
      const times = (doneCount[line] = (doneCount[line] || 0) + 1);
      if (times === 3 || times === 5) history.push(`(You have now done "${line}" ${times} times. Repeating it isn't working: try a clearly different approach, or finish and tell the user what you found and what you couldn't get.)`);
      ui.step(result.ok ? result.did : `Couldn't ${label}: ${result.error}`, result.ok);
      // A new page invalidates the remaining element ids.
      if (changed || !result.ok) break;
    }
    if (decision.status === 'done') { ui.done(decision.message || 'Done.'); return { done: true, message: decision.message }; }
    if (decision.status === 'ask') {
      const answer = await ui.ask(decision.message || 'How should I continue?');
      if (answer == null || signal.aborted) return { stopped: true };
      history.push(`You asked: ${decision.message}\nUser answered: ${answer}`);
      userWords += '\n' + answer;
      if (approvesAction(decision.message, answer)) approvedUntil = step + 2;
    }
  }
  ui.done(`I stopped after ${MAX_STEPS} steps without finishing. Tell me how to continue, or try a more specific task.`);
  return { exhausted: true };
}
