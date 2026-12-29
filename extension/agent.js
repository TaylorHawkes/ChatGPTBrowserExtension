// "Do it" mode: ChatGPT operates the user's tab step by step. Each step it
// sees the page (elements, text, screenshot), picks actions, and we run them.
// Actions that can't be undone wait for the user's approval.

import { observePage, performAction, installDialogStub, describeTarget } from './pagetools.js';
import { askReason, requested } from './policy.js';
import { nowText } from './prompts.js';

export const MAX_STEPS = 30;
const RISKY_RE = /\b(buy( now)?|purchase|pay( now)?|place (your |my )?order|complete (order|purchase|booking)|submit|send|post|publish|delete|confirm|unsubscribe|cancel (my |your )?(subscription|order|account|membership|plan|booking)|transfer|book( now)?|reserve|sign up|register|create account|save changes|deactivate|close account)\b/i;
const SAFE_RE = /^\W*(search|find|go|look up|filter|apply filters?|show (results|flights|hotels|deals)|see (results|availability|prices)|check (availability|prices)|explore|update (results|search))\W*$/i;
const NAV_ACTIONS = new Set(['click', 'click_at', 'navigate', 'back', 'press', 'type']);

// The running task's Stop signal: every wait ends as soon as the user presses Stop.
let stopSignal = null;
const sleep = ms => new Promise(r => {
  const sig = stopSignal;
  const early = () => { clearTimeout(t); r(); };
  const t = setTimeout(() => { sig?.removeEventListener('abort', early); r(); }, ms);
  sig?.addEventListener('abort', early, { once: true });
});
// Resolves with p, or with undefined as soon as Stop is pressed.
const orStop = p => !stopSignal ? p : Promise.race([p, new Promise(r => stopSignal.aborted ? r() : stopSignal.addEventListener('abort', () => r(), { once: true }))]);
let lastScale = 1; // screenshot pixels -> page CSS pixels

async function inTab(tabId, func, args = [], world = 'ISOLATED') {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world });
  return res?.result;
}

// Wait for the tab to finish loading after an action that may navigate, then
// until the page stops changing (instead of fixed delays).
// Sign-in pages of the big "Sign in with …" providers.
const AUTH_RE = /^https:\/\/(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|github\.com\/login|(www\.|m\.)?facebook\.com\/(v[\d.]+\/)?dialog\/oauth)/i;

// Notice a tab the page opens during an action (target=_blank, window.open).
// If it has an ordinary web address, close it and hand back that address.
// A sign-in popup ("Sign in with Google") is different: it has to stay a popup
// so it can hand the sign-in back to the page, so it's handed back as w.popup.
function watchNewTab(openerId) {
  const made = [];
  const onCreated = t => { if (t.openerTabId === openerId) made.push(t.id); };
  chrome.tabs.onCreated.addListener(onCreated);
  // A window.open() popup may not name its opener, so also catch new popup windows.
  const popups = [];
  const onWindow = win => { if (win.type === 'popup') popups.push(win.id); };
  chrome.windows.onCreated.addListener(onWindow, { windowTypes: ['popup'] });
  const w = {
    url: '',
    popup: null,
    async stop() {
      await sleep(400);
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.windows.onCreated.removeListener(onWindow);
      for (const wid of popups) {
        const [t] = await chrome.tabs.query({ windowId: wid }).catch(() => []);
        if (t && !made.includes(t.id)) made.push(t.id);
      }
      for (const id of made) {
        let t = await chrome.tabs.get(id).catch(() => null);
        for (let i = 0; i < 10 && t && !/^https?:/.test(t.pendingUrl || t.url || ''); i++) {
          await sleep(100); t = await chrome.tabs.get(id).catch(() => null);
        }
        const url = t && (t.pendingUrl || t.url || '');
        const win = t && await chrome.windows.get(t.windowId).catch(() => null);
        if (!w.popup && !w.url && t && (win?.type === 'popup' || AUTH_RE.test(url))) { w.popup = id; continue; }
        if (!w.url && /^https?:/.test(url)) { w.url = url; await chrome.tabs.remove(id).catch(() => {}); }
      }
    },
  };
  return w;
}

async function settle(tabId, beforeUrl) {
  await sleep(150);
  const t0 = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('The tab was closed.');
    if (tab.status === 'complete') break;
    if (Date.now() - t0 > 15000 || stopSignal?.aborted) break;
    await sleep(150);
  }
  if (!stopSignal?.aborted) await orStop(inTab(tabId, domQuiet, [300, 2500]).catch(() => sleep(400)));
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

// Another tab's visible text, for read_tab (runs in that tab).
function readTabText(max) {
  const t = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  return { title: document.title, url: location.href, text: t.slice(0, max) };
}

// The task is one running conversation with the model, like a chat: each step adds
// a user message (results of the last actions + the page now) and the model's reply
// (its thought, what it found, its actions), with its reasoning handed back too.
// So it remembers what it already saw and checked. Old page dumps and screenshots
// are the bulky part: they're swapped for one-line stubs, in batches rather than
// every step, so the start of the conversation stays identical and stays cached.
const KEEP_PAGES = 2, TRIM_PAGES_AT = 6;     // full page dumps kept / when to trim
const KEEP_SHOTS = 2, TRIM_SHOTS_AT = 5;     // screenshots kept / when to trim
const MAX_CHARS = 350000;                    // safety cap for the whole conversation's text

class Conversation {
  constructor() { this.turns = []; }         // {role, head, page, tail, stub, image, reasoning, text}
  user(head, page, tail, stub, image) { this.turns.push({ role: 'user', head, page, tail, stub, image }); }
  model(text, reasoning = []) { this.turns.push({ role: 'assistant', text, reasoning }); }
  trim() {
    const pages = this.turns.filter(t => t.page && !t.stubbed);
    if (pages.length >= TRIM_PAGES_AT) pages.slice(0, -KEEP_PAGES).forEach(t => { t.stubbed = true; });
    const shots = this.turns.filter(t => t.image);
    if (shots.length >= TRIM_SHOTS_AT) shots.slice(0, -KEEP_SHOTS).forEach(t => { t.image = null; t.shotGone = true; });
    // Still too big (huge pages): keep only the latest page and screenshot.
    if (this.chars() > MAX_CHARS) {
      this.turns.filter(t => t.page && !t.stubbed).slice(0, -1).forEach(t => { t.stubbed = true; });
      this.turns.filter(t => t.image).slice(0, -1).forEach(t => { t.image = null; t.shotGone = true; });
    }
  }
  chars() { return this.turns.reduce((n, t) => n + (t.text || '').length + (t.head || '').length + (t.stubbed ? 0 : (t.page || '').length), 0); }
  input() {
    const out = [];
    for (const t of this.turns) {
      if (t.role === 'assistant') {
        out.push(...t.reasoning);
        out.push({ role: 'assistant', content: [{ type: 'output_text', text: t.text }] });
        continue;
      }
      const page = t.stubbed ? t.stub : t.page;
      const text = [t.head, page, t.tail].filter(Boolean).join('\n') + (t.shotGone ? '\n(Screenshot from this step removed to save space.)' : '');
      const content = [{ type: 'input_text', text }];
      if (t.image) content.push({ type: 'input_image', image_url: t.image });
      out.push({ role: 'user', content });
    }
    return out;
  }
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

// One model call over the shared "llm" port. Resolves with { text, reasoning }.
function callModel(input, signal, onBusy) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'llm' });
    let out = '';
    const onAbort = () => { port.disconnect(); reject(new DOMException('stopped', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
    port.onMessage.addListener(m => {
      if (m.type === 'delta') out += m.text;
      else if (m.type === 'busy') onBusy?.();
      else if (m.type === 'done') { signal.removeEventListener('abort', onAbort); port.disconnect(); resolve({ text: out, reasoning: m.reasoning || [] }); }
      else if (m.type === 'error') { signal.removeEventListener('abort', onAbort); port.disconnect(); const e = new Error(m.message); e.code = m.code; reject(e); }
    });
    port.postMessage({ task: 'agent', input });
  });
}

// Is this an action that can't be undone? Returns { label } (the button's own
// text, for deciding whether to ask) or null.
async function riskyTarget(tabId, a, fallback) {
  const t = a.id != null && (a.type === 'click' || a.type === 'type' || a.type === 'press')
    ? await inTab(tabId, describeTarget, [a.id]).catch(() => null) : null;
  const label = (t && t.text) || fallback;
  // Searching, filtering and checking availability never need a question,
  // even when a site builds its search box as a POST form.
  if (SAFE_RE.test(label)) return null;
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
    case 'switch_tab': return `work in tab ${a.tab}`;
    case 'read_tab': return `read tab ${a.tab}`;
    case 'open_tab': return `open ${a.url} in a new background tab`;
    case 'press': return `press ${a.key}`;
    default: return a.type;
  }
}

// "May I submit the order?" style questions: the panel shows Yes / No buttons for these.
export function isPermissionQuestion(q = '') {
  // Judge only the last sentence: "No order was placed. If you want a real order, what ZIP code should I search in?"
  // is not a yes/no question, even though it contains "should I".
  const last = (String(q).trim().match(/[^.!?\n]*[.!?]*\s*$/) || [''])[0].trim();
  if (!/\?\s*(\(yes\/no\))?\s*$/i.test(last)) return false;
  if (/\b(which|what|where|when|who|whose|how|or)\b/i.test(last.replace(/\b(would you like|do you want|or not)\b/gi, ''))) return false;
  return /\b(would you like me to|should i|do you want me to|do you approve|shall i|may i|can i|ok to|okay to|want me to|confirm|go ahead|proceed)\b/i.test(last);
}

// A yes/no permission question answered with a plain yes.
function approvesAction(question, answer) {
  const asked = isPermissionQuestion(question);
  const yes = /^\s*(y|yes|yeah|yea|yep|yup|sure|ok|okay|go ahead|do it|send( it)?|submit( it)?|confirm(ed)?|approved?|please do|sounds good|perfect)\b/i.test(answer || '');
  const but = /\b(no|not|don'?t|wait|stop|but|change|instead|except)\b/i.test(answer || '');
  return asked && yes && !but;
}

// "Place the $19.50 order?" when the user already said "order me a pizza": the model is asking
// to confirm a final step the user asked for. Don't bother them; the Approve button still
// appears before anything that pays, sends or can't be undone (policy.js decides that).
const FINAL_Q = /^\W*((would you like me to|should i|shall i|do you want me to|want me to|ok to|okay to|ready to)\s+)?(go ahead and\s+)?(place|submit|send|book|reserve|confirm|complete|order|buy|purchase|post|finish|sign up|register)\b/i;
// "Just do it": a yes/no question about an ordinary step ("Save the annotation?",
// "...Would you like me to click Save?"). Paying, deleting and account changes
// always keep their question; sending keeps it unless the user asked to send.
const JFDI_Q = /(^|[.!:\n]\s*)((would you like me to|should i|shall i|do you want me to|want me to|ok to|okay to|ready to|can i)\s+)?(go ahead and\s+)?(click|press|save|submit|apply|update|confirm|continue|proceed|finish|complete|move on|go to the next|next|send|post|publish|register|sign up)\b[^?]*\?\s*$/i;
const ALWAYS_ASK_Q = /\b(pay|payment|buy|purchase|order|checkout|card|delete|remove|erase|account|password|transfer|wire)\b/i;
export function needlessConfirm(question, userWords, mode = 'smart') {
  const q = String(question || '').trim();
  if (!/\?\s*$/.test(q)) return false;
  const last = q.split(/(?<=[.!])\s+/).pop();   // the actual question, after any summary
  if (/\b(which|what|where|when|who|how many|how much)\b/i.test(last)) return false;
  if (mode === 'jfdi' && JFDI_Q.test(q) && !ALWAYS_ASK_Q.test(last)) {
    if (/\b(send|post|publish|reply|email|message)\b/i.test(last)) return requested(userWords, last, null);
    return true;
  }
  if (!FINAL_Q.test(q) || /\b(delete|remove|erase|account)\b/i.test(q)) return false;   // deleting keeps its chat question
  return requested(userWords, q, null);
}

// ui: { thought(text), step(text, ok, note), approve(text) -> 'allow'|'skip'|'stop', ask(text) -> answer|null, done(text), status(text) }
export async function runAgent({ task, tabId, ui, signal, screenshots = true, autonomy = 'smart', otherTabs = async () => '' }) {
  let lastTyped = '';   // shown on the approval card before something is sent
  let userWords = task; // the request plus the user's answers: what counts as "asked for"
  const convo = new Conversation();
  let notes = [];          // results and messages for the next user turn
  let n = 0;               // numbers the action results across the whole task
  const note = line => notes.push(line);
  const logResult = line => notes.push(`${++n}. ${line}`);
  const visits = {};       // page address -> steps it was seen at
  let lastTabs = null;
  const doneCount = {};
  let shotUrl = null, shotStep = 0, needLook = false;
  let approvedUntil = 0;   // a yes in chat approves the next final action until this step
  let lastObs = null;
  let parseFailures = 0;
  let nudges = 0;          // times we sent a needless "Place the order?" back to the model
  stopSignal = signal;
  const cameFrom = [];     // tabs we left for another one (switch_tab, open_tab, a sign-in popup)
  for (let step = 1; step <= MAX_STEPS; step++) {
    if (signal.aborted) return { stopped: true };
    if (cameFrom.length && !(await chrome.tabs.get(tabId).catch(() => null))) {
      // The tab we were working in closed (a sign-in window closes itself when it's done):
      // carry on in the tab we came from.
      let back = null;
      while (cameFrom.length && !back) back = await chrome.tabs.get(cameFrom.pop()).catch(() => null);
      if (back) {
        tabId = back.id;
        await settle(tabId, '').catch(() => {});
        logResult(`That tab closed (a sign-in window closes itself when done); back on “${(back.title || back.url).slice(0, 60)}”.`);
        ui.step('That tab closed; back on the page', true);
      }
    }
    ui.status('Looking at the page…');
    let obs;
    try {
      await inTab(tabId, installDialogStub, [], 'MAIN').catch(() => {});
      obs = await orStop(inTab(tabId, observePage, [{}]));
      if (signal.aborted) return { stopped: true };
      if (obs?.copied) ui.step(`Copied to clipboard: ${obs.copied.slice(0, 200)}`, true);
      if (!obs) throw new Error('no result');
    } catch (e) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) { ui.done('The tab was closed, so I stopped.'); return { error: true, code: 'tab_closed' }; }
      obs = { url: tab.url, error: /Cannot access|cannot be scripted|chrome:\/\//i.test(e.message) ? 'browser page' : e.message };
    }
    lastObs = obs;
    // Screenshots are the biggest part of each request, so send one only when
    // it's likely to help: a new page, after a failure or a position click,
    // and at least every third step.
    const wantShot = screenshots && !obs.error && (obs.url !== shotUrl || needLook || step - shotStep >= 3);
    const image = wantShot ? await orStop(screenshot(tabId)) : null;
    if (signal.aborted) return { stopped: true };
    if (image) { shotUrl = obs.url; shotStep = step; needLook = false; }
    ui.status('Thinking…');
    let decision;
    try {
      const tabsNow = await otherTabs(tabId).catch(() => '');
      const head = [];
      if (!convo.turns.length) {
        head.push(`TASK: ${task}`, `NOW: ${nowText()}`);
        if (autonomy === 'jfdi') head.push('MODE: the user turned on "Just do it". Don\'t ask in chat before ordinary steps of this task, such as saving, submitting a form they asked you to fill, or moving to the next item: just do them (mark them "risky": true). Still ask before paying, deleting, or sending something they didn\'t ask for.');
        head.push('');
      }
      if (tabsNow && tabsNow !== lastTabs) head.push('OTHER OPEN TABS (use read_tab / switch_tab with the number only if the task needs them):', tabsNow, '');
      lastTabs = tabsNow || lastTabs;
      if (notes.length) head.push('RESULTS:', ...notes, '');
      const key = (obs.url || '').split('#')[0];
      if (visits[key]?.length) head.push(`(You were on this page before, at step ${visits[key].join(', ')}. Use what you already found there instead of checking it again.)`, '');
      (visits[key] = visits[key] || []).push(step);
      head.push('CURRENT PAGE');
      const tail = ['', `STEP: ${step} (stop by ${MAX_STEPS})`];
      if (screenshots && !image && !obs.error) tail.push('(No new screenshot this step: the page is the same one you saw, described above.)');
      const stub = `(Page at step ${step}: “${(obs.title || '').slice(0, 80)}” ${obs.url || ''}. Its full text was removed to save space; what you noted about it in your reply still stands.)`;
      convo.user(head.join('\n'), pageReport(obs), tail.join('\n'), stub, image);
      notes = [];
      convo.trim();
      const reply = await callModel(convo.input(), signal, () => ui.status('OpenAI is busy, retrying…'));
      convo.model(reply.text, reply.reasoning);
      const text = reply.text;
      try { decision = parseDecision(text); } catch (pe) { pe.text = text; throw pe; }
    } catch (e) {
      if (e.name === 'AbortError' || signal.aborted) return { stopped: true };
      if (e.message === 'no JSON' || e instanceof SyntaxError) {
        if (++parseFailures <= 2) { note(`(Your last reply wasn't valid JSON. Reply with one JSON object only.)`); step--; continue; }
        // Still plain text: treat it as the model talking to the user, never show a parse error.
        const said = (e.text || '').replace(/```[\s\S]*?```/g, '').trim();
        // Never show the user raw JSON or code: only plain sentences.
        if (said && !/[{}\[\]]/.test(said.slice(0, 200))) {
          const answer = await ui.ask(said);
          if (answer == null || signal.aborted) return { stopped: true };
          note(`You said: ${said}\nUser answered: ${answer}`);
          parseFailures = 0;
          continue;
        }
        ui.done("I lost track of this task. Please try again, or tell me the next step.");
        return { error: true, code: 'lost' };
      }
      ui.error(e.message || 'Something went wrong.', e.code);
      return { error: true, code: e.code || 'other' };
    }
    if (decision.thought) ui.thought(decision.thought);
    if (decision.status === 'done' && !decision.actions.length) { ui.done(decision.message || 'Done.'); return { done: true, message: decision.message }; }
    if (decision.status === 'ask' && !decision.actions.length) {
      // Re-read the mode: the user may have ticked "Just do it" during this task.
      const askMode = (await chrome.storage.sync.get('settings')).settings?.autonomy === 'jfdi' ? 'jfdi' : autonomy;
      if (nudges < (askMode === 'jfdi' ? 6 : 2) && needlessConfirm(decision.message, userWords, askMode)) {
        nudges++;
        note(askMode === 'jfdi'
          ? `You asked "${decision.message}", but the user turned on "Just do it": they don't want questions before ordinary steps like saving, submitting a form they asked you to fill, or moving to the next item. Don't ask in chat: do it now (mark it "risky": true if it submits or saves). Only paying, deleting and sending something they didn't ask for still need a question.`
          : `You asked "${decision.message}", but the user already asked for this. Don't ask in chat: do that final action now with "risky": true (the user approves it with one click).`);
        continue;
      }
    }
    if (decision.status === 'ask' && !decision.actions.length) {
      const answer = await ui.ask(decision.message || 'How should I continue?');
      if (answer == null || signal.aborted) return { stopped: true };
      note(`You asked: ${decision.message}\nUser answered: ${answer}`);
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
        if (choice === 'skip') { logResult(`SKIPPED by the user: ${label}. Don't try it again; continue another way or finish.`); ui.step(`Skipped: ${label}`, false); continue; }
        }
      }
      const before = (await chrome.tabs.get(tabId).catch(() => ({}))).url;
      let result;
      try {
        if (a.type === 'switch_tab' || a.type === 'read_tab') {
          const t = await chrome.tabs.get(Number(a.tab)).catch(() => null);
          if (!t || !/^https?:/.test(t.url || t.pendingUrl || '')) throw new Error('no such web tab');
          if (t.discarded || t.status === 'unloaded') { await chrome.tabs.reload(t.id).catch(() => {}); await settle(t.id, '').catch(() => {}); }
          if (a.type === 'read_tab') {
            const page = await inTab(t.id, readTabText, [6000]).catch(e => ({ error: e.message }));
            if (page?.error) throw new Error(`couldn't read that tab (${page.error})`);
            note(`Contents of tab ${t.id} “${page.title}” (${page.url}):\n"""${page.text}"""`);
            result = { ok: true, did: `Read “${(page.title || t.url).slice(0, 60)}”` };
          } else {
            // The sidebar belongs to the user's tab, so work there in the background:
            // the user stays put and keeps the sidebar (progress, Stop, Allow) in view.
            if (t.id !== tabId) cameFrom.push(tabId);
            tabId = t.id;
            result = { ok: true, did: `Working in “${(t.title || t.url).slice(0, 60)}”` };
          }
        } else if (a.type === 'open_tab') {
          if (!/^https?:\/\//i.test(a.url || '')) throw new Error('only http(s) addresses are allowed');
          const cur = await chrome.tabs.get(tabId).catch(() => null);
          const t = await chrome.tabs.create({ url: a.url, active: false, ...(cur ? { windowId: cur.windowId, index: cur.index + 1 } : {}) });
          cameFrom.push(tabId);
          tabId = t.id;
          await settle(t.id, '').catch(() => {});
          result = { ok: true, did: `Opened ${a.url} in a new tab` };
        } else if (a.type === 'navigate') {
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
          const spawned = watchNewTab(tabId);
          try { result = await orStop(inTab(tabId, performAction, [{ ...a, _label: known?.label, _scale: lastScale }])); }
          finally { await spawned.stop(); }
          // A link that opens a new tab: load it in this tab instead, so the user
          // keeps watching the work with the sidebar beside it.
          if (result?.ok && spawned.popup) {
            cameFrom.push(tabId);
            tabId = spawned.popup;
            await settle(tabId, '').catch(() => {});
            result.note = [result.note, 'a sign-in window opened; you are now working in it, and you go back to the page when it closes'].filter(Boolean).join('; ');
          } else if (result?.ok && spawned.url) {
            await chrome.tabs.update(tabId, { url: spawned.url });
            result.note = [result.note, 'it opened in a new tab, so it was loaded in this tab instead'].filter(Boolean).join('; ');
          }
        }
      } catch (e) {
        result = { ok: false, error: (e.message || String(e)).replace(/^Error: /, '') };
      }
      if (signal.aborted && !result) return { stopped: true };
      if (!result) result = { ok: false, error: 'no result from the page' };
      if (result.ok && a.type === 'type' && String(a.text || '').length > 15) lastTyped = String(a.text);
      let after = before;
      if (result.ok && NAV_ACTIONS.has(a.type)) after = await settle(tabId, before).catch(() => before);
      if (signal.aborted) { if (a.type !== 'wait') ui.step(result.ok ? result.did : `Couldn't ${label}`, result.ok); return { stopped: true }; }
      const changed = after && after !== before;
      const line = result.ok
        ? `${result.did}${result.note ? ` (${result.note})` : ''}${changed ? ` → page is now ${after}` : ''}`
        : `FAILED to ${label}: ${result.error}`;
      logResult(line);
      if (!result.ok || a.type === 'click_at') needLook = true;
      const times = (doneCount[line] = (doneCount[line] || 0) + 1);
      if (times === 3 || times === 5) note(`(You have now done "${line}" ${times} times. Repeating it isn't working: try a clearly different approach, or finish and tell the user what you found and what you couldn't get.)`);
      ui.step(result.ok ? result.did : `Couldn't ${label}: ${result.error}`, result.ok);
      // A new page invalidates the remaining element ids.
      if (changed || !result.ok) break;
    }
    if (decision.status === 'done') { ui.done(decision.message || 'Done.'); return { done: true, message: decision.message }; }
    if (decision.status === 'ask') {
      // Same check as above, for a question asked right after this turn's actions ("...Save it?").
      const askMode = (await chrome.storage.sync.get('settings')).settings?.autonomy === 'jfdi' ? 'jfdi' : autonomy;
      if (nudges < (askMode === 'jfdi' ? 6 : 2) && needlessConfirm(decision.message, userWords, askMode)) {
        nudges++;
        note(askMode === 'jfdi'
          ? `You asked "${decision.message}", but the user turned on "Just do it": don't ask in chat before ordinary steps like saving or moving to the next item. Do it now (mark it "risky": true if it submits or saves).`
          : `You asked "${decision.message}", but the user already asked for this. Don't ask in chat: do that final action now with "risky": true (the user approves it with one click).`);
        continue;
      }
      const answer = await ui.ask(decision.message || 'How should I continue?');
      if (answer == null || signal.aborted) return { stopped: true };
      note(`You asked: ${decision.message}\nUser answered: ${answer}`);
      userWords += '\n' + answer;
      if (approvesAction(decision.message, answer)) approvedUntil = step + 2;
    }
  }
  ui.done(`I stopped after ${MAX_STEPS} steps without finishing. Tell me how to continue, or try a more specific task.`);
  return { exhausted: true };
}
