// The ChatGPT sidebar: chat about the current page (and other tabs), quick
// prompts, and page actions the user approves one by one.

import { extractPage } from './pagetools.js';
import { isFreePlan, planLabel } from './auth.js';
import { runAgent } from './agent.js';
import { track, setOptIn, sendReport, sharesTasks, mayPrompt, notePrompt, siteOf } from './stats.js';

const $ = id => document.getElementById(id);
const log = $('log'), input = $('input'), contextEl = $('context'), quick = $('quick');
const MAX_PAGE_CHARS = 60000;
// The sidebar used to come with these three buttons. Almost nobody used them,
// so they're gone; settings saved back then still hold copies, which are skipped.
const OLD_DEFAULTS = [
  'Summarize|Summarize this page in a few bullet points.',
  'Key points|What are the key points and takeaways of this page?',
  'Explain simply|Explain this page in simple terms, like I\'m new to the topic.',
];
const ownPrompts = list => (list || []).filter(p => p.prompt && !OLD_DEFAULTS.includes(`${p.name}|${p.prompt}`));

let tabId = null;
let chatKey = '';
let messages = [];          // [{role, text}]
let usePage = true;         // include the current tab
let extraTabs = new Map();  // tabId -> title
let port = null;
let settings = {};
let agentCtrl = null;       // AbortController while a task runs
let nextVia = null;          // how the next message was started (for anonymous counts)
let waiting = null;         // pending {resolve} for an agent question or approval

// Typing works from the first moment; a message sent before startup finishes waits for it.
let ready;
const readyP = new Promise(r => { ready = r; });
$('composer').onsubmit = e => { e.preventDefault(); send(input.value); };
input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
});
input.addEventListener('input', grow);
let started = false, queued = false;
init().finally(() => { started = true; ready(); });

async function init() {
  // Each tab has its own sidebar (?tab=<id>, set by background.js), with its own conversation.
  // (Tests also open it in a normal tab with ?tab=.)
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  const [tab] = forced ? [] : await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = forced || tab?.id;
  chatKey = 'chat:' + tabId;
  settings = await loadSettings();
  applyFont();
  const saved = (await chrome.storage.session.get(chatKey))[chatKey];
  if (saved?.messages?.length) { messages = saved.messages; messages.forEach(m => bubble(m.role, m.text, true)); }
  await renderAccount();
  track('panel_open');
  renderContext();
  renderQuick();
  bind();
  takePending();
}

async function loadSettings() {
  const { settings = {} } = await chrome.storage.sync.get('settings');
  return { fontSize: 'm', prompts: null, ...settings };
}

function applyFont() {
  document.body.dataset.font = settings.fontSize || 'm';
}

// ---- Account / sign-in state ----
async function renderAccount() {
  const { account, apiKey, welcomed, statsOptIn } = await chrome.storage.local.get(['account', 'apiKey', 'welcomed', 'statsOptIn']);
  const signedIn = !!(account || apiKey);
  // The counts question is shown after the first good answer or finished task (see goodMoment).
  if (!signedIn || statsOptIn !== undefined) $('statsAsk').hidden = true;
  $('signedOut').hidden = signedIn;
  $('composerWrap').hidden = !signedIn;
  log.hidden = !signedIn;
  const plan = $('plan');
  plan.replaceChildren();
  if (account) {
    const free = isFreePlan(account);
    plan.append(text('span', `${account.method === 'free' ? planLabel(account) : 'Using ChatGPT plan'} · ${account.email || 'signed in'}${free ? '' : ' · '}`));
    if (!free) {
      const a = text('a', 'Manage usage');
      a.href = 'https://chatgpt.com/settings/usage';
      a.target = '_blank';
      plan.append(a);
    }
    plan.append(' · ');
    const fb = text('button', 'Feedback', 'fb-link');
    fb.type = 'button';
    fb.onclick = () => { $('feedback').hidden = false; $('fbText').focus(); };
    plan.append(fb);
    if (!welcomed) {
      if (free) {
        $('welcome').querySelector('h2').textContent = "You're all set with ChatGPT Free";
        $('welcome').querySelector('p').textContent = "Ask about any page, or have it do things for you. It's included with your free plan, and OpenAI's monthly allowance is plenty for everyday use.";
        $('welcome').querySelectorAll('p')[1].hidden = true;
      }
      $('welcome').hidden = false;
    }
  } else if (apiKey) {
    plan.append(text('span', 'Using your OpenAI API key'));
  }
}

function bind() {
  $('signIn').onclick = () => chrome.runtime.sendMessage({ type: 'open-signin' });
  $('useKey').onclick = () => chrome.runtime.openOptionsPage();
  $('settings').onclick = () => chrome.runtime.openOptionsPage();
  $('welcomeOk').onclick = () => { chrome.storage.local.set({ welcomed: true }); $('welcome').hidden = true; };
  $('statsYes').onclick = async () => { await chrome.storage.local.set({ shareTasks: true }); await setOptIn(true); $('statsAsk').hidden = true; track('prompt', { which: 'stats', choice: 'yes' }); };
  $('statsNo').onclick = async () => { await chrome.storage.local.set({ shareTasks: false }); await setOptIn(false); $('statsAsk').hidden = true; };
  $('shareYes').onclick = async () => { await chrome.storage.local.set({ shareTasks: true }); $('shareAsk').hidden = true; track('prompt', { which: 'share', choice: 'yes' }); };
  $('shareNo').onclick = async () => { await chrome.storage.local.set({ shareTasks: false }); $('shareAsk').hidden = true; track('prompt', { which: 'share', choice: 'no' }); };
  $('fbCancel').onclick = () => { $('feedback').hidden = true; };
  $('fbForm').onsubmit = async e => {
    e.preventDefault();
    const topic = $('fbForm').querySelector('input[name=topic]:checked')?.value || 'other';
    await sendReport({ kind: 'feedback', topic, comment: $('fbText').value, email: $('fbEmail').value.trim() });
    $('fbText').value = ''; $('fbEmail').value = ''; $('feedback').hidden = true;
    notice('Thanks, your feedback was sent to the developer.', 'OK').querySelector('button').onclick = e2 => e2.target.closest('.notice').remove();
  };
  $('newChat').onclick = () => { stop(); messages = []; log.replaceChildren(); save(); input.focus(); };
  // "New chat" only shows once there's a conversation to clear.
  const syncNewChat = () => { $('newChat').hidden = !log.children.length; };
  new MutationObserver(syncNewChat).observe(log, { childList: true });
  syncNewChat();
  $('stop').onclick = stop;
  window.addEventListener('resize', grow);   // the sidebar opens narrow, then widens
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && (changes.account || changes.apiKey || changes.welcomed || changes.statsOptIn)) renderAccount();
    if (area === 'sync' && changes.settings) { settings = await loadSettings(); applyFont(); renderQuick(); }
    if (area === 'session' && changes['pending:' + tabId]?.newValue) takePending();
  });
  // Drop added tabs that get closed.
  chrome.tabs.onRemoved.addListener(id => { if (extraTabs.delete(id)) renderContext(); });
  // Chrome can swap a tab for a new one with a new id (when it unloads or preloads it): follow it.
  chrome.tabs.onReplaced.addListener((added, removed) => {
    if (extraTabs.has(removed)) { const t = extraTabs.get(removed); extraTabs.delete(removed); extraTabs.set(added, t); renderContext(); }
  });
  // Keep the "this page" chip current as the user navigates.
  chrome.tabs.onUpdated.addListener((id, info) => { if (id === tabId && (info.title || info.url)) renderContext(); });
}

function grow() {
  // Empty: back to one line. (Chrome counts the placeholder in scrollHeight, so while the
  // sidebar is still opening and narrow, an empty box would otherwise stay several lines tall.)
  if (!input.value) { input.style.height = ''; return; }
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
}

// A prompt handed over by the right-click menu or the Google panel.
async function takePending() {
  const key = 'pending:' + tabId;
  const p = (await chrome.storage.session.get(key))[key];
  if (!p || Date.now() - p.at > 60000) return;
  await chrome.storage.session.remove(key);
  if (p.usePage !== undefined) { usePage = p.usePage; renderContext(); }
  nextVia = 'menu';
  send(p.mode === 'do' ? '/do ' + p.prompt : p.prompt);
}

// ---- Context chips ----
async function renderContext() {
  // No chips: the sidebar always reads the tab you're on, and knows your other tabs by name.
  contextEl.replaceChildren();
  contextEl.hidden = true;
  return;
  const tab = tabId && (await chrome.tabs.get(tabId).catch(() => null));
  const page = chip(usePage ? '✓' : '+', tab?.title ? `This page: ${tab.title}` : 'This page', usePage);
  page.title = usePage ? 'The current page is included. Click to leave it out.' : 'Include the current page';
  page.onclick = () => { usePage = !usePage; renderContext(); };
  contextEl.append(page);
  for (const [id, title] of extraTabs) {
    const c = chip('✕', title, true);
    c.title = 'Remove this tab';
    c.onclick = () => { extraTabs.delete(id); renderContext(); };
    contextEl.append(c);
  }
  const add = chip('+', 'Add tabs', false);
  add.onclick = pickTabs;
  contextEl.append(add);
}

function chip(icon, label, on) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'chip' + (on ? ' on' : '');
  b.append(text('span', icon), text('span', label.length > 48 ? label.slice(0, 46) + '…' : label));
  return b;
}

async function pickTabs() {
  // Listing other tabs and reading them needs access to all sites.
  if (!(await ensureAllSites('To add other tabs, allow the extension to read the pages you choose.'))) return;
  const tabs = (await chrome.tabs.query({ currentWindow: true })).filter(t => t.id !== tabId && /^https?:/.test(t.url || ''));
  const menu = document.createElement('div');
  menu.className = 'picker';
  if (!tabs.length) menu.append(text('p', 'No other web tabs open in this window.'));
  for (const t of tabs) {
    const l = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = extraTabs.has(t.id);
    cb.onchange = () => { cb.checked ? extraTabs.set(t.id, t.title) : extraTabs.delete(t.id); };
    l.append(cb, text('span', t.title || t.url));
    menu.append(l);
  }
  const done = text('button', 'Done');
  done.type = 'button';
  done.className = 'btn';
  done.onclick = () => { menu.remove(); renderContext(); };
  menu.append(done);
  contextEl.after(menu);
}

async function ensureAllSites(why) {
  if (await chrome.permissions.contains({ origins: ['<all_urls>'] })) return true;
  return new Promise(resolve => {
    const card = notice(why, 'Allow');
    card.querySelector('button').onclick = async () => {
      const ok = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
      card.remove();
      resolve(ok);
    };
  });
}

// ---- Quick prompts ----
function renderQuick() {
  quick.replaceChildren();
  const prompts = ownPrompts(settings.prompts);
  quick.hidden = !prompts.length;
  for (const p of prompts) {
    const b = text('button', p.name);
    b.type = 'button';
    b.className = 'qp';
    b.title = p.prompt;
    b.onclick = () => { nextVia = 'quick'; send(p.prompt); };
    quick.append(b);
  }
}

// ---- Reading pages ----
async function readTab(id) {
  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: id }, func: extractPage, args: [MAX_PAGE_CHARS] });
    return result || null;
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

// Your other open tabs, kept short: number, title, address and a one-line description.
// ChatGPT can ask to read one in full (questions) or switch to it (tasks).
const tabDesc = new Map();   // url -> meta description
async function tabsOverview(current) {
  const all = (await chrome.tabs.query({}).catch(() => [])).filter(t => t.id !== current && /^https?:/.test(t.url || ''));
  all.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const list = all.slice(0, 25);
  await Promise.all(list.filter(t => !t.discarded && t.status === 'complete' && !tabDesc.has(t.url)).map(t =>
    Promise.race([
      chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => (document.querySelector('meta[name="description"],meta[property="og:description"]')?.content || '').replace(/\s+/g, ' ').trim().slice(0, 120) })
        .then(([r]) => tabDesc.set(t.url, r?.result || '')),
      new Promise(r => setTimeout(r, 400)),
    ]).catch(() => {})));
  return list.map(t => {
    let where = t.url;
    try { const u = new URL(t.url); where = (u.host + u.pathname).replace(/\/$/, '').slice(0, 70); } catch {}
    const d = tabDesc.get(t.url);
    return `[tab ${t.id}] ${(t.title || '').slice(0, 80)} — ${where}${d ? ` — ${d}` : ''}`;
  }).join('\n');
}

// Chrome leaves tabs asleep after a restart and unloads ones you haven't looked at
// in a while (Memory Saver). There's no page in them to read, so load the tab in
// the background, give the page a moment to draw itself, and read it then.
async function wakeAndRead(id) {
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (!tab || !/^https?:/.test(tab.url || tab.pendingUrl || '')) return null;
  await chrome.tabs.reload(id).catch(() => {});
  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    await new Promise(r => setTimeout(r, 400));
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) return null;
    if (t.status === 'complete') break;
  }
  await new Promise(r => setTimeout(r, 1500));   // pages like X fill in after loading
  const p = await readTab(id);
  if (p && !p.error && p.title) extraTabs.set(id, p.title);
  return p;
}

async function gatherPages() {
  const pages = [];
  const notes = [];
  if (usePage && tabId) {
    let p = await readTab(tabId);
    if (p?.error && /Cannot access|permission/i.test(p.error)) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      // Our own site is where "Try it" opens the sidebar: no need to ask for access there, ChatGPT already knows about the extension.
      const ours = /^https:\/\/chatgptbrowserextension\.com\//.test(tab?.url || '');
      if (/^https?:/.test(tab?.url || '') && !ours && (await ensureAllSites('To read this page, allow the extension to read the pages you ask about.'))) p = await readTab(tabId);
    }
    // No page to read (a new tab, Chrome's own pages): just answer, without a note on every message.
    if (p && !p.error) pages.push(p);
  }
  // Extra tabs get a smaller share each so the request stays a sensible size.
  for (const id of extraTabs.keys()) {
    let p = await readTab(id);
    if (!p || p.error) p = await wakeAndRead(id);
    if (p && !p.error) { if (p.text.length > 25000) { p.text = p.text.slice(0, 25000); p.truncated = true; } pages.push(p); }
    else notes.push(`Couldn't read "${extraTabs.get(id)}".`);
  }
  return { pages, notes };
}

// ---- Sending ----
async function send(raw) {
  const q = (raw || '').trim();
  if (!q) return;
  if (!started) {             // pressed Enter before startup finished: send once it has
    if (queued) return;
    queued = true; await readyP; queued = false;
  }
  // The agent asked something: this message is the answer.
  if (waiting?.kind === 'ask') {
    input.value = '';
    grow();
    const w = waiting; waiting = null;
    w.reply(q);
    w.resolve(q);
    return;
  }
  if (port || agentCtrl) return;
  // "/do …" always acts in the tab; "/ask …" always just answers.
  const force = /^\/(do|ask)\s+/i.exec(q)?.[1]?.toLowerCase();
  const body = force ? q.replace(/^\/(do|ask)\s+/i, '') : q;
  const via = nextVia || (force ? 'forced' : 'typed'); nextVia = null;
  if (force === 'do') return doTask(body, { via });
  track('ask', { via, tabs: extraTabs.size });
  input.value = '';
  grow();
  messages.push({ role: 'user', text: body });
  bubble('user', body, true);
  const out = bubble('assistant', '', false);
  out.body.append(text('p', 'Reading the page…', 'muted pulse'));
  const { pages, notes } = await gatherPages();
  for (const n of notes) out.el.before(text('p', n, 'note'));
  out.body.replaceChildren(text('p', 'Thinking…', 'muted pulse'));
  toggleBusy(true);
  const tabsList = await tabsOverview(tabId).catch(() => '');

  let answer = '';
  let frame = 0;
  const stream = (pagesNow, tabsNow) => {
  answer = '';
  port = chrome.runtime.connect({ name: 'llm' });
  port.onMessage.addListener(async m => {
    if (m.type === 'busy') { if (!answer) out.body.replaceChildren(text('p', 'OpenAI is busy, retrying…', 'muted pulse')); return; }
    if (m.type === 'delta') {
      answer += m.text;
      // ChatGPT needs one of the other tabs: read it, then ask again with it included.
      const rd = READ_RE.exec(answer);
      if (rd) {
        cancelAnimationFrame(frame);
        port.disconnect();
        port = null;
        let ids = [];
        try { ids = (JSON.parse(rd[1]).tabs || []).map(Number).slice(0, 3); } catch {}
        const more = [...pagesNow];
        for (const id of ids) {
          const t = await chrome.tabs.get(id).catch(() => null);
          if (!t) continue;
          out.body.replaceChildren(text('p', `Reading “${(t.title || t.url).slice(0, 50)}”…`, 'muted shimmer'));
          let p = await readTab(id);
          if (!p || p.error) p = await wakeAndRead(id);
          if (p && !p.error) { if (p.text?.length > 25000) { p.text = p.text.slice(0, 25000); p.truncated = true; } more.push(p); }
        }
        out.body.replaceChildren(text('p', 'Thinking…', 'muted pulse'));
        stream(more, '');
        return;
      }
      if (tabsNow && '```cbe-read'.startsWith(answer.trimStart())) return;
      // ChatGPT decided this is something to do in the browser: hand over.
      const d = DO_RE.exec(answer);
      if (d) {
        cancelAnimationFrame(frame);
        port.disconnect();
        port = null;
        let task = body;
        try { task = JSON.parse(d[1]).task || body; } catch {}
        messages.pop();
        out.el.remove();
        toggleBusy(false);
        doTask(task, { shown: true, original: body, via: 'routed' });
        return;
      }
      const head = answer.trimStart();
      if ('```cbe-do'.startsWith(head) || head.startsWith('```cbe-do')) return; // a hand-over is arriving
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; showAnswer(out, answer, false, pagesNow); });
    } else if (m.type === 'done') {
      cancelAnimationFrame(frame);
      track('answer', { result: 'ok' });
      goodMoment(1);
      finishAnswer(out, answer, pagesNow);
    } else if (m.type === 'error') {
      cancelAnimationFrame(frame);
      track('answer', { result: 'error', code: m.code });
      // Keep any partial answer, but always say what went wrong.
      if (answer) finishAnswer(out, answer, pagesNow);
      else { messages.pop(); out.el.remove(); }
      errorCard(m, q);
      toggleBusy(false);
      port?.disconnect();
      port = null;
    }
  });
  port.postMessage({ task: 'chat', messages: trimHistory(messages), pages: pagesNow, route: force !== 'ask', tabs: tabsNow });
  };
  stream(pages, tabsList);
}

// Keep the last 20 turns; long chats don't need the whole history.
const trimHistory = m => m.slice(-20);

function finishAnswer(out, answer, pages) {
  showAnswer(out, answer, true, pages);
  messages.push({ role: 'assistant', text: answer });
  save();
  toggleBusy(false);
  port?.disconnect();
  port = null;
}

function stop() {
  if (agentCtrl) {
    agentCtrl.abort();
    if (waiting) { const w = waiting; waiting = null; w.resolve(w.kind === 'approve' ? 'stop' : null); }
    return;
  }
  if (!port) return;
  port.disconnect();
  port = null;
  toggleBusy(false);
  const last = log.lastElementChild;
  if (last?.classList.contains('assistant')) {
    const t = last.querySelector('.body').innerText.trim();
    if (t && !/^(Thinking|Reading)/.test(t)) messages.push({ role: 'assistant', text: t + ' …' });
    else { messages.pop(); last.remove(); }
  }
  save();
}

function toggleBusy(b) {
  $('send').hidden = b;
  $('stop').hidden = !b;
}

const DO_RE = /```cbe-do\s*([\s\S]*?)```/;
const READ_RE = /```cbe-read\s*([\s\S]*?)```/;

function showAnswer(out, answer, final) {
  const visible = answer.replace(/```cbe-do[\s\S]*$/, '').trim();
  cbeMarkdown.renderInto(out.body, visible || '…', final);
  if (final) out.el.append(answerTools(visible));
  log.scrollTop = log.scrollHeight;
}

// Small line icons under each answer, like ChatGPT's own: copy, feedback, retry.
const ICONS = {
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  // Thumbs from Lucide (ISC license).
  up: '<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>',
  down: '<path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/>',
  more: '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>',
  retry: '<path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 0 1-13.7 5.6L4 15.5M4 20v-4.5h4.5"/>',
};
function iconButton(name, label) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ib';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return b;
}
const setIcon = (b, name) => { b.querySelector('svg').innerHTML = ICONS[name]; };

function answerTools(answer) {
  const bar = document.createElement('div');
  bar.className = 'tools';
  const copy = iconButton('copy', 'Copy');
  copy.onclick = () => navigator.clipboard.writeText(answer).then(() => { setIcon(copy, 'check'); setTimeout(() => setIcon(copy, 'copy'), 1500); });
  bar.append(copy);
  const question = ([...messages].reverse().find(m => m.role === 'user')?.text || '').replace(/^\/ask\s+/, '');
  thumbs(bar, () => ({ kind: 'answer', task: question }));
  const retry = iconButton('retry', 'Retry');
  retry.onclick = () => retryAnswer(bar.closest('.msg'), question);
  bar.append(retry);
  return bar;
}

// "…": a small menu of extras. Items are [label, onClick]; a null action is a plain line (like a time).
function moreMenu(bar, items) {
  const more = iconButton('more', 'More');
  const wrap = text('span', '', 'fb-wrap');
  wrap.append(more);
  const close = () => wrap.querySelector('.fb-menu')?.remove();
  more.onclick = e => {
    e.stopPropagation();
    if (wrap.querySelector('.fb-menu')) return close();
    const menu = text('div', '', 'fb-menu');
    for (const [label, act] of items) {
      if (!act) { menu.append(text('p', label, 'menu-note')); continue; }
      const b = text('button', label);
      b.type = 'button';
      b.onclick = () => { close(); act(b); };
      menu.append(b);
    }
    wrap.append(menu);
    document.addEventListener('click', close, { once: true });
  };
  bar.append(wrap);
}

// Ask the last question again: this answer (and its question) make way for a fresh one.
function retryAnswer(el, question) {
  if (port || agentCtrl || !question) return;
  const answers = log.querySelectorAll('.msg.assistant');
  if (answers[answers.length - 1] !== el) { nextVia = 'retry'; return send('/ask ' + question); }
  let prev = el.previousElementSibling;
  while (prev && !prev.matches('.msg.user')) { const p = prev.previousElementSibling; if (prev.matches('.note')) prev.remove(); prev = p; }
  prev?.remove();
  el.remove();
  if (messages.at(-1)?.role === 'assistant') messages.pop();
  if (messages.at(-1)?.role === 'user') messages.pop();
  nextVia = 'retry';
  send('/ask ' + question);
}

// ---- Feedback on answers and tasks ----
async function currentSite() {
  try { return siteOf((await chrome.tabs.get(tabId)).url); } catch { return ''; }
}

// One quiet feedback icon that opens "Good answer / Bad answer". Good sends just the
// rating (plus the request if the user shares tasks); bad opens the report box.
// Two plain thumbs, always visible. After a click the chosen one stays (darker) and the other goes away.
function thumbs(bar, info) {
  const up = iconButton('up', 'Good answer'), down = iconButton('down', 'Bad answer');
  up.classList.add('fb-good'); down.classList.add('fb-bad');
  const chosen = (keep, drop) => { keep.classList.add('on'); keep.disabled = true; keep.title = 'Thanks for the feedback'; drop.remove(); };
  up.onclick = async () => {
    chosen(up, down);
    const base = info(), share = await sharesTasks();
    sendReport({ kind: base.kind, rating: 'up', outcome: base.outcome || '', ...(share ? { task: base.task, site: await currentSite() } : {}) });
  };
  down.onclick = () => {
    chosen(down, up);
    reportBox(bar.parentElement, { ...info(), rating: 'down' });
  };
  bar.append(up, down);
}

// Shows exactly what would be sent, with an optional comment. Nothing goes out unless they press Send.
async function reportBox(container, info) {
  if (container.querySelector('.report')) return;
  const site = info.site ?? await currentSite();
  const box = document.createElement('div');
  box.className = 'report';
  box.append(text('p', 'Send this to the developer so it can be fixed:'));
  const ul = document.createElement('ul');
  if (info.task) ul.append(text('li', `What you asked: “${info.task.slice(0, 300)}”`));
  if (site) ul.append(text('li', `The site: ${site}`));
  if (info.steps?.length) ul.append(text('li', `What it did: ${info.steps.length} steps (button and field names; anything typed is left out)`));
  box.append(ul);
  const ta = document.createElement('textarea');
  ta.rows = 2; ta.maxLength = 2000; ta.placeholder = 'What went wrong? (optional)';
  box.append(ta);
  const row = document.createElement('div');
  const send = text('button', 'Send', 'btn primary'), cancel = text('button', 'Cancel', 'btn');
  send.onclick = async () => {
    await sendReport({ ...info, site, comment: ta.value });
    box.replaceChildren(text('p', 'Thanks, sent. This helps fix it.'));
  };
  cancel.onclick = () => box.remove();
  row.append(send, ' ', cancel);
  box.append(row);
  container.append(box);
  log.scrollTop = log.scrollHeight;
}

// ---- Errors ----
// Free accounts (connected through Codex) need chatgpt.com access and have a monthly allowance.
let freeAccount = false, freePlan = false;
const syncFree = () => chrome.storage.local.get('account').then(({ account }) => { freeAccount = account?.method === 'free'; freePlan = isFreePlan(account); });
syncFree();
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.account) syncFree(); });
function errorCard(m, q) {
  if (m.code === 'signed_out' || m.code === 'unauthorized') { renderAccount(); return notice(m.message, 'Sign in').querySelector('button').onclick = () => chrome.runtime.sendMessage({ type: 'open-signin' }); }
  if (m.code === 'no_permission') {
    const c = notice(m.message, 'Allow');
    c.querySelector('button').onclick = async () => {
      const origin = freeAccount ? 'https://chatgpt.com/*' : 'https://api.openai.com/*';
      if (await chrome.permissions.request({ origins: [origin] }).catch(() => false)) { c.remove(); send(q); }
    };
    return;
  }
  if (m.code === 'rate_limit') {
    // Out of the plan's app allowance: show where to check it, and offer chatgpt.com meanwhile.
    const c = notice(m.message, freePlan ? 'See ChatGPT Plus' : 'Check usage');
    c.querySelector('button').onclick = () => window.open(freePlan ? 'https://chatgpt.com/#pricing' : 'https://chatgpt.com/settings/usage', '_blank');
    const alt = text('button', 'Ask in ChatGPT instead');
    alt.className = 'btn';
    alt.onclick = () => window.open('https://chatgpt.com/?q=' + encodeURIComponent(q), '_blank');
    c.append(alt);
    return;
  }
  const c = notice(m.message, m.code === 'not_eligible' ? 'Open ChatGPT' : 'Try again');
  c.querySelector('button').onclick = () => {
    if (m.code === 'not_eligible') window.open('https://chatgpt.com/?q=' + encodeURIComponent(q), '_blank');
    else { c.remove(); send(q); }
  };
}

// ---- Rating ask: once after things went well (a finished task counts 3, a good answer 1).
// "Not now" asks once more two weeks later; after that, or after "Rate it", never again.
const REVIEWS = 'https://chromewebstore.google.com/detail/chatgpt-browser-extension/nhddlbkakdlmkogdnmbadepphblklknl/reviews';
const RATE_AFTER = 4, RATE_AGAIN_DAYS = 14;
// The "Enjoying it? Rate it" card is switched off for now (Taylor, Dec 2026). Flip to turn it back on.
const ASK_FOR_RATING = false;
// The "share the tasks you ask it to do?" question is switched off for now too (Taylor, Dec 2026).
const ASK_TO_SHARE_TASKS = false;
// The "Help improve the extension? Share anonymous usage counts" question is off too (Taylor, Dec 2026).
// Counts can still be turned on in Settings.
const ASK_FOR_STATS = false;
async function goodMoment(points) {
  // First good moment: ask about anonymous counts (shown at most twice, never on the same day as another ask).
  const { statsOptIn } = await chrome.storage.local.get('statsOptIn');
  if (statsOptIn === undefined) {
    if (ASK_FOR_STATS && $('statsAsk').hidden && $('shareAsk').hidden && $('rateAsk').hidden && await mayPrompt('stats')) { $('statsAsk').hidden = false; notePrompt('stats'); }
    return;
  }
  if (!ASK_FOR_RATING) return;
  const { rate = { good: 0, state: 'new' } } = await chrome.storage.local.get('rate');
  if (rate.state === 'done' || rate.state === 'never') return;
  rate.good += points;
  const due = rate.good >= RATE_AFTER && (rate.state === 'new' || Date.now() - (rate.at || 0) > RATE_AGAIN_DAYS * 864e5);
  await chrome.storage.local.set({ rate });
  if (due && $('statsAsk').hidden && $('shareAsk').hidden && await mayPrompt('rate')) { $('rateAsk').hidden = false; notePrompt('rate'); track('prompt', { which: 'rate', choice: 'shown' }); }
}
async function rateChoice(yes) {
  const { rate = { good: 0, state: 'new' } } = await chrome.storage.local.get('rate');
  $('rateAsk').hidden = true;
  track('prompt', { which: 'rate', choice: yes ? 'yes' : rate.state === 'later' ? 'no' : 'later' });
  if (yes) { rate.state = 'done'; window.open(REVIEWS, '_blank'); }
  else { rate.state = rate.state === 'later' ? 'never' : 'later'; rate.at = Date.now(); rate.good = 0; }
  await chrome.storage.local.set({ rate });
}
$('rateYes').onclick = () => rateChoice(true);
$('rateNo').onclick = () => rateChoice(false);

function notice(msg, label) {
  const c = document.createElement('div');
  c.className = 'notice';
  c.append(text('p', msg));
  const b = text('button', label);
  b.className = 'btn primary';
  c.append(b);
  (log.hidden ? $('signedOut') : log).append(c);
  log.scrollTop = log.scrollHeight;
  return c;
}

// ---- Rendering helpers ----
function bubble(role, content, final) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  const body = document.createElement('div');
  body.className = 'body';
  el.append(body);
  if (role === 'user') body.textContent = content;
  else if (content) showAnswer({ el, body }, content, final, []);
  log.append(el);
  log.scrollTop = log.scrollHeight;
  return { el, body };
}

function text(tag, t, cls) {
  const e = document.createElement(tag);
  if (t) e.textContent = t;
  if (cls) e.className = cls;
  return e;
}

function save() {
  if (chatKey) chrome.storage.session.set({ [chatKey]: { messages: messages.slice(-40) } });
}

// ---- "Do it" mode ----
async function doTask(task, opts = {}) {
  if (!(await ensureAllSites('To click and type on pages for you, Chrome needs your OK once. The task starts right after.'))) return;
  input.value = '';
  grow();
  messages.push({ role: 'user', text: `[Task for the browser] ${opts.original || task}` });
  if (!opts.shown) bubble('user', task, true);
  const card = document.createElement('div');
  card.className = 'msg assistant task';
  // Like ChatGPT: while it works, one quiet line says what it's doing right now and
  // updates in place. When it's done that line goes away and only the result stays;
  // the full list of steps is one click away under "…".
  card.innerHTML = '<div class="task-live"><span class="live-dot"></span><span class="task-now shimmer">Starting…</span></div><span class="task-status" hidden>Starting…</span><span class="task-time" hidden></span><ol class="task-steps" hidden></ol><div class="task-slot"></div><div class="body"></div>';
  log.append(card);
  const steps = card.querySelector('.task-steps'), statusEl = card.querySelector('.task-status'), slot = card.querySelector('.task-slot'), body = card.querySelector('.body');
  const nowEl = card.querySelector('.task-now');
  // One short line: the first sentence, without the trailing period.
  let said = false;   // once ChatGPT has said what it's doing, keep that up instead of "Thinking…"
  const now = (t, generic = false) => {
    if (generic && said) return;
    if (!generic) said = true;
    nowEl.textContent = (String(t).split(/(?<=[.!?])\s/)[0] || '').replace(/[.…]+$/, '').slice(0, 90) + '…';
  };
  const scroll = () => (log.scrollTop = log.scrollHeight);
  const addStep = (t, cls) => { const li = text('li', t, cls); steps.append(li); now(t); scroll(); return li; };
  const tally = { steps: 0, approvals: 0, allowed: 0, skipped: 0, t0: Date.now() };
  track('doit_start', { via: opts.via || 'typed' });
  const timeEl = card.querySelector('.task-time');
  const took = () => { const s = Math.round((Date.now() - tally.t0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  let final = '';
  const ui = {
    status: t => { statusEl.textContent = t; now(t, /^(Looking at the page|Thinking)/.test(t)); },
    thought: t => addStep(t, 'thought'),
    step: (t, ok) => { tally.steps++; return addStep(t, ok ? 'ok' : 'bad'); },
    approve: (label, info = {}) => new Promise(resolve => {
      statusEl.textContent = 'Waiting for you'; now('Waiting for you');
      tally.approvals++;
      const box = document.createElement('div');
      box.className = 'approve';
      const why = {
        pay: 'This pays. Payments always ask first.',
        send: 'Other people will see this. Check what it wrote:',
        account: 'This deletes or closes an account.',
        unrequested: "You didn't ask for this step. Check the page first.",
      }[info.reason] || 'This may not be undoable. Check the page first.';
      box.append(text('p', `ChatGPT wants to ${label}.`), text('p', why, 'small'));
      if (info.draft) box.append(text('blockquote', info.draft.slice(0, 600), 'draft'));
      const row = document.createElement('div');
      // "Just do it" from here on (never offered for payments, which always ask).
      let jfdi = null;
      if (info.reason && info.reason !== 'pay' && settings.autonomy !== 'jfdi') {
        const l = document.createElement('label');
        l.className = 'jfdi small';
        jfdi = document.createElement('input');
        jfdi.type = 'checkbox';
        l.append(jfdi, document.createTextNode(' Just do it from now on (you can change this in Settings)'));
        box.append(l);
      }
      for (const [k, l, cls] of [['allow', 'Allow', 'btn primary'], ['skip', 'Skip', 'btn'], ['stop', 'Stop', 'btn']]) {
        const b = text('button', l, cls);
        b.onclick = async () => {
          box.remove(); waiting = null;
          if (k === 'allow') tally.allowed++; else if (k === 'skip') tally.skipped++;
          if (jfdi?.checked) {
            settings.autonomy = 'jfdi';
            const { settings: saved = {} } = await chrome.storage.sync.get('settings');
            await chrome.storage.sync.set({ settings: { ...saved, autonomy: 'jfdi' } });
            track('prompt', { which: 'jfdi', choice: 'yes' });
          }
          resolve(k);
        };
        row.append(b);
      }
      box.append(row);
      slot.append(box);
      waiting = { kind: 'approve', resolve };
      scroll();
    }),
    ask: q => new Promise(resolve => {
      statusEl.textContent = 'Waiting for your answer'; now('Waiting for your answer');
      const box = document.createElement('div');
      box.className = 'ask';
      cbeMarkdown.renderInto(box, q, true);
      // Steps only the user can do (a "verify you're human" check, signing in):
      // one click to carry on once they've done it in the tab.
      const go = document.createElement('button');
      go.type = 'button'; go.className = 'btn primary continue'; go.textContent = 'Done, continue';
      go.onclick = () => { if (waiting?.kind === 'ask') { waiting.reply('Done, continue'); waiting.resolve('I did that in the tab. Continue the task.'); waiting = null; } };
      let extra = null;
      const userStep = /\b(verif|captcha|robot|human|sign in|log in|signed in|logged in|in the tab|press continue|then continue)/i.test(q);
      // No answer buttons: people just type ("yes", "medium", or "no, use the form on this page").
      // Only a step the user does in the tab gets a one-click "Done, continue".
      if (userStep || /\bcomplete\b/i.test(q)) box.append(go);
      slot.append(box);
      // The user's answer goes right under the question, inside this task, so the
      // conversation reads in order (not after the task's final result).
      const reply = t => { const b = bubble('user', t, true); box.after(b.el); scroll(); };
      waiting = { kind: 'ask', reply, resolve: v => { box.classList.add('answered'); go.remove(); extra?.remove(); resolve(v); } };
      $('input').placeholder = 'Answer ChatGPT…';
      toggleBusy(false);
      $('stop').hidden = false;
      input.focus();
      scroll();
    }).finally(() => { $('input').placeholder = 'Tell ChatGPT what to do in this tab…'; toggleBusy(true); }),
    done: t => { final = t; cbeMarkdown.renderInto(body, t, true); scroll(); },
    error: (t, code) => {
      final = t;
      body.append(text('p', t, 'err'));
      if (code === 'signed_out' || code === 'unauthorized') { const b = text('button', 'Sign in', 'btn primary'); b.onclick = () => chrome.runtime.sendMessage({ type: 'open-signin' }); body.append(b); }
    },
  };
  agentCtrl = new AbortController();
  toggleBusy(true);
  let res = {};
  try {
    res = await runAgent({ task, tabId, ui, otherTabs: tabsOverview, signal: agentCtrl.signal, screenshots: settings.agentScreenshots !== false, autonomy: settings.autonomy === 'jfdi' ? 'jfdi' : 'smart' });
  } catch (e) {
    ui.error(e.message || String(e));
    res = { error: true, code: 'crash' };
  } finally {
    agentCtrl = null;
    waiting = null;
    timeEl.textContent = `${tally.steps} step${tally.steps === 1 ? '' : 's'} · ${took()}`;
    toggleBusy(false);
    card.querySelector('.task-live')?.remove();
    statusEl.textContent = res.done ? 'Finished' : res.stopped ? 'Stopped' : res.exhausted ? 'Paused' : 'Ended';
    track('doit_end', { outcome: res.done ? 'done' : res.stopped ? 'stopped' : res.exhausted ? 'exhausted' : 'error',
      steps: tally.steps, secs: (Date.now() - tally.t0) / 1000, approvals: tally.approvals, allowed: tally.allowed, skipped: tally.skipped, ...(res.done || res.stopped || res.exhausted ? {} : { code: /^api_5/.test(res.code || '') ? 'server' : res.code || 'other' }) });
    if (res.stopped && !final) ui.done('Stopped.');
    const outcome = res.done ? 'done' : res.stopped ? 'stopped' : res.exhausted ? 'exhausted' : 'error';
    const info = () => ({ kind: 'task', outcome, task: opts.original || task, n: tally.steps, secs: (Date.now() - tally.t0) / 1000,
      steps: [...steps.querySelectorAll('li:not(.thought)')].map(li => li.textContent) });
    {
      if (res.done && !final) ui.done('Done.');
      const bar = document.createElement('div');
      bar.className = 'tools';
      const copy = iconButton('copy', 'Copy');
      copy.onclick = () => navigator.clipboard.writeText(final || '').then(() => { setIcon(copy, 'check'); setTimeout(() => setIcon(copy, 'copy'), 1500); });
      if (final) bar.append(copy);
      thumbs(bar, info);
      const retry = iconButton('retry', 'Try again');
      retry.onclick = () => {
        if (port || agentCtrl) return;
        const q = card.previousElementSibling;
        if (log.lastElementChild === card) { q?.matches('.msg.user') && q.remove(); card.remove(); messages.splice(-2, 2); }
        doTask(task, { ...opts, shown: false, via: 'retry' });
      };
      bar.append(retry);
      moreMenu(bar, [
        [`${tally.steps} step${tally.steps === 1 ? '' : 's'} · ${took()}`, null],
        ['View steps', b => { steps.hidden = !steps.hidden; b.textContent = steps.hidden ? 'View steps' : 'Hide steps'; }],
      ]);
      if (!res.done) {
        const r = text('button', 'Report a problem', 'report-link');
        r.onclick = () => { r.remove(); reportBox(card, { ...info(), rating: 'down' }); };
        bar.append(r);
      }
      card.append(bar);
      if (await sharesTasks()) sendReport({ ...info(), auto: true, site: await currentSite() });
    }
    if (res.done) {
      goodMoment(3);
      const { statsOptIn, shareTasks } = await chrome.storage.local.get(['statsOptIn', 'shareTasks']);
      if (ASK_TO_SHARE_TASKS && statsOptIn === true && shareTasks === undefined && $('rateAsk').hidden && await mayPrompt('share')) { $('shareAsk').hidden = false; notePrompt('share'); track('prompt', { which: 'share', choice: 'shown' }); }
    }
    messages.push({ role: 'assistant', text: final || statusEl.textContent });
    save();
    scroll();
  }
}
