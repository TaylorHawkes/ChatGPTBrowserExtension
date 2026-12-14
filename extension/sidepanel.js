// The ChatGPT sidebar: chat about the current page (and other tabs), quick
// prompts, and page actions the user approves one by one.

import { extractPage } from './pagetools.js';
import { runAgent, isPermissionQuestion } from './agent.js';
import { track, setOptIn, sendReport, sharesTasks, mayPrompt, notePrompt, siteOf } from './stats.js';

const $ = id => document.getElementById(id);
const log = $('log'), input = $('input'), contextEl = $('context'), quick = $('quick');
const MAX_PAGE_CHARS = 60000;
const DEFAULT_PROMPTS = [
  { name: 'Summarize', prompt: 'Summarize this page in a few bullet points.' },
  { name: 'Key points', prompt: 'What are the key points and takeaways of this page?' },
  { name: 'Explain simply', prompt: 'Explain this page in simple terms, like I\'m new to the topic.' },
];

let tabId = null;
let messages = [];          // [{role, text}]
let usePage = true;         // include the current tab
let extraTabs = new Map();  // tabId -> title
let port = null;
let settings = {};
let agentCtrl = null;       // AbortController while a task runs
let nextVia = null;          // how the next message was started (for anonymous counts)
let waiting = null;         // pending {resolve} for an agent question or approval

init();

async function init() {
  // ?tab= lets the page be opened in a normal tab for automated tests.
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  const [tab] = forced ? [] : await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = forced || tab?.id;
  settings = await loadSettings();
  applyFont();
  const saved = (await chrome.storage.session.get('chat:' + tabId))['chat:' + tabId];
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
    const free = account.method === 'free';
    plan.append(text('span', `${free ? 'ChatGPT Free' : 'Using ChatGPT plan'} · ${account.email || 'signed in'}${free ? '' : ' · '}`));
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
  $('stop').onclick = stop;
  $('composer').onsubmit = e => { e.preventDefault(); send(input.value); };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
  });
  input.addEventListener('input', grow);
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && (changes.account || changes.apiKey || changes.welcomed || changes.statsOptIn)) renderAccount();
    if (area === 'sync' && changes.settings) { settings = await loadSettings(); applyFont(); renderQuick(); }
    if (area === 'session' && changes['pending:' + tabId]?.newValue) takePending();
  });
  // Drop added tabs that get closed.
  chrome.tabs.onRemoved.addListener(id => { if (extraTabs.delete(id)) renderContext(); });
  // Keep the "this page" chip current as the user navigates.
  chrome.tabs.onUpdated.addListener((id, info) => { if (id === tabId && (info.title || info.url)) renderContext(); });
}

function grow() {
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
  contextEl.replaceChildren();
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
  const prompts = settings.prompts?.length ? settings.prompts : DEFAULT_PROMPTS;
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

async function gatherPages() {
  const pages = [];
  const notes = [];
  if (usePage && tabId) {
    let p = await readTab(tabId);
    if (p?.error && /Cannot access|permission/i.test(p.error)) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (/^https?:/.test(tab?.url || '') && (await ensureAllSites('To read this page, allow the extension to read the pages you ask about.'))) p = await readTab(tabId);
    }
    if (p && !p.error) pages.push(p);
    else notes.push("I can't read this page (browser and Web Store pages are off-limits), so I'll answer without it.");
  }
  // Extra tabs get a smaller share each so the request stays a sensible size.
  for (const id of extraTabs.keys()) {
    const p = await readTab(id);
    if (p && !p.error) { if (p.text.length > 25000) { p.text = p.text.slice(0, 25000); p.truncated = true; } pages.push(p); }
    else notes.push(`Couldn't read "${extraTabs.get(id)}".`);
  }
  return { pages, notes };
}

// ---- Sending ----
async function send(raw) {
  const q = (raw || '').trim();
  if (!q) return;
  // The agent asked something: this message is the answer.
  if (waiting?.kind === 'ask') {
    input.value = '';
    grow();
    bubble('user', q, true);
    const w = waiting; waiting = null;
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

  let answer = '';
  let frame = 0;
  port = chrome.runtime.connect({ name: 'llm' });
  port.onMessage.addListener(m => {
    if (m.type === 'delta') {
      answer += m.text;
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
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; showAnswer(out, answer, false, pages); });
    } else if (m.type === 'done') {
      cancelAnimationFrame(frame);
      track('answer', { result: 'ok' });
      goodMoment(1);
      finishAnswer(out, answer, pages);
    } else if (m.type === 'error') {
      cancelAnimationFrame(frame);
      track('answer', { result: 'error', code: m.code });
      // Keep any partial answer, but always say what went wrong.
      if (answer) finishAnswer(out, answer, pages);
      else { messages.pop(); out.el.remove(); }
      errorCard(m, q);
      toggleBusy(false);
      port?.disconnect();
      port = null;
    }
  });
  port.postMessage({ task: 'chat', messages: trimHistory(messages), pages, route: force !== 'ask' });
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

function showAnswer(out, answer, final) {
  const visible = answer.replace(/```cbe-do[\s\S]*$/, '').trim();
  cbeMarkdown.renderInto(out.body, visible || '…', final);
  if (final) out.el.append(answerTools(visible));
  log.scrollTop = log.scrollHeight;
}

function answerTools(answer) {
  const bar = document.createElement('div');
  bar.className = 'tools';
  const copy = text('button', 'Copy');
  copy.onclick = () => navigator.clipboard.writeText(answer).then(() => { copy.textContent = 'Copied'; setTimeout(() => (copy.textContent = 'Copy'), 1200); });
  bar.append(copy);
  const question = [...messages].reverse().find(m => m.role === 'user')?.text || '';
  thumbs(bar, () => ({ kind: 'answer', task: question.replace(/^\/ask\s+/, '') }));
  return bar;
}

// ---- Feedback on answers and tasks ----
async function currentSite() {
  try { return siteOf((await chrome.tabs.get(tabId)).url); } catch { return ''; }
}

// 👍 sends just the rating (plus the request if the user shares tasks); 👎 opens the report box.
function thumbs(bar, info) {
  const up = text('button', '👍', 'thumb'), down = text('button', '👎', 'thumb');
  up.title = 'Good'; down.title = 'Not good';
  up.setAttribute('aria-label', 'Good'); down.setAttribute('aria-label', 'Not good');
  up.onclick = async () => {
    up.classList.add('on'); down.disabled = up.disabled = true;
    const base = info(), share = await sharesTasks();
    sendReport({ kind: base.kind, rating: 'up', outcome: base.outcome || '', ...(share ? { task: base.task, site: await currentSite() } : {}) });
    bar.append(text('span', 'Thanks!', 'thanks'));
  };
  down.onclick = () => {
    down.classList.add('on'); down.disabled = up.disabled = true;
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
let freeAccount = false;
const syncFree = () => chrome.storage.local.get('account').then(({ account }) => { freeAccount = account?.method === 'free'; });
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
    const c = notice(m.message, freeAccount ? 'See ChatGPT Plus' : 'Check usage');
    c.querySelector('button').onclick = () => window.open(freeAccount ? 'https://chatgpt.com/#pricing' : 'https://chatgpt.com/settings/usage', '_blank');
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
async function goodMoment(points) {
  // First good moment: ask about anonymous counts (shown at most twice, never on the same day as another ask).
  const { statsOptIn } = await chrome.storage.local.get('statsOptIn');
  if (statsOptIn === undefined) {
    if ($('statsAsk').hidden && $('shareAsk').hidden && $('rateAsk').hidden && await mayPrompt('stats')) { $('statsAsk').hidden = false; notePrompt('stats'); }
    return;
  }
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
  if (tabId) chrome.storage.session.set({ ['chat:' + tabId]: { messages: messages.slice(-40) } });
}

// ---- "Do it" mode ----
async function doTask(task, opts = {}) {
  if (!(await ensureAllSites('To act on pages for you, allow the extension to read and change the sites you use it on.'))) return;
  input.value = '';
  grow();
  messages.push({ role: 'user', text: `[Task for the browser] ${opts.original || task}` });
  if (!opts.shown) bubble('user', task, true);
  const card = document.createElement('div');
  card.className = 'msg assistant task';
  card.innerHTML = '<div class="task-head"><span class="spin"></span><span class="task-status">Starting…</span><span class="task-time"></span><button class="link answer-instead" type="button">Just answer instead</button></div><ol class="task-steps"></ol><div class="task-slot"></div><div class="body"></div>';
  log.append(card);
  // Wrong call? Stop acting and answer the message as a question.
  card.querySelector('.answer-instead').onclick = () => {
    card.dataset.answerInstead = '1';
    stop();
  };
  const steps = card.querySelector('.task-steps'), statusEl = card.querySelector('.task-status'), slot = card.querySelector('.task-slot'), body = card.querySelector('.body');
  const scroll = () => (log.scrollTop = log.scrollHeight);
  const addStep = (t, cls) => { const li = text('li', t, cls); steps.append(li); scroll(); return li; };
  const tally = { steps: 0, approvals: 0, allowed: 0, skipped: 0, t0: Date.now() };
  track('doit_start', { via: opts.via || 'typed' });
  // Live progress so a long task never looks stuck: "· step 4 · 0:38".
  const timeEl = card.querySelector('.task-time');
  const tick = setInterval(() => {
    const s = Math.round((Date.now() - tally.t0) / 1000);
    timeEl.textContent = ` · ${tally.steps ? `step ${tally.steps} · ` : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
  let final = '';
  const ui = {
    status: t => { statusEl.textContent = t; },
    thought: t => addStep(t, 'thought'),
    step: (t, ok) => { tally.steps++; return addStep(t, ok ? 'ok' : 'bad'); },
    approve: (label, info = {}) => new Promise(resolve => {
      statusEl.textContent = 'Waiting for you';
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
      statusEl.textContent = 'Waiting for your answer';
      const box = document.createElement('div');
      box.className = 'ask';
      cbeMarkdown.renderInto(box, q, true);
      // Steps only the user can do (a "verify you're human" check, signing in):
      // one click to carry on once they've done it in the tab.
      const go = document.createElement('button');
      go.type = 'button'; go.className = 'btn primary continue'; go.textContent = 'Done, continue';
      go.onclick = () => { if (waiting?.kind === 'ask') { bubble('user', 'Done, continue', true); waiting.resolve('I did that in the tab. Continue the task.'); waiting = null; } };
      let extra = null;
      const userStep = /\b(verif|captcha|robot|human|sign in|log in|signed in|logged in|in the tab|press continue|then continue)/i.test(q);
      if (userStep || (!isPermissionQuestion(q) && /\bcomplete\b/i.test(q))) box.append(go);
      // A yes/no permission question ("May I submit the order?"): one click, like Allow.
      else if (isPermissionQuestion(q)) {
        const row = document.createElement('div');
        row.className = 'yesno';
        for (const [label, reply, cls] of [['Yes', 'Yes, go ahead.', 'btn primary'], ['No', "No, don't do that.", 'btn']]) {
          const b = text('button', label, cls);
          b.onclick = () => { if (waiting?.kind === 'ask') { bubble('user', label, true); waiting.resolve(reply); waiting = null; } };
          row.append(b);
        }
        box.append(row);
        extra = row;
      }
      slot.append(box);
      waiting = { kind: 'ask', resolve: v => { box.classList.add('answered'); go.remove(); extra?.remove(); resolve(v); } };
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
    res = await runAgent({ task, tabId, ui, signal: agentCtrl.signal, screenshots: settings.agentScreenshots !== false, autonomy: settings.autonomy === 'jfdi' ? 'jfdi' : 'smart' });
  } catch (e) {
    ui.error(e.message || String(e));
  } finally {
    agentCtrl = null;
    waiting = null;
    clearInterval(tick);
    { const t = Math.round((Date.now() - tally.t0) / 1000); timeEl.textContent = ` · ${tally.steps} step${tally.steps === 1 ? '' : 's'} · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }
    toggleBusy(false);
    card.querySelector('.spin')?.remove();
    statusEl.textContent = res.done ? 'Finished' : res.stopped ? 'Stopped' : res.exhausted ? 'Paused' : 'Ended';
    track('doit_end', { outcome: res.done ? 'done' : res.stopped ? 'stopped' : res.exhausted ? 'exhausted' : 'error',
      steps: tally.steps, secs: (Date.now() - tally.t0) / 1000, approvals: tally.approvals, allowed: tally.allowed, skipped: tally.skipped });
    if (res.stopped && !final) ui.done('Stopped.');
    const outcome = res.done ? 'done' : res.stopped ? 'stopped' : res.exhausted ? 'exhausted' : 'error';
    const info = () => ({ kind: 'task', outcome, task: opts.original || task, n: tally.steps, secs: (Date.now() - tally.t0) / 1000,
      steps: [...steps.querySelectorAll('li:not(.thought)')].map(li => li.textContent) });
    if (!card.dataset.answerInstead) {
      const bar = document.createElement('div');
      bar.className = 'tools';
      thumbs(bar, info);
      if (!res.done) {
        const r = text('button', "Didn't work? Report it", 'report-link');
        r.onclick = () => { r.remove(); reportBox(card, { ...info(), rating: 'down' }); };
        bar.append(r);
      }
      card.append(bar);
      if (await sharesTasks()) sendReport({ ...info(), auto: true, site: await currentSite() });
    }
    if (res.done) {
      goodMoment(3);
      const { statsOptIn, shareTasks } = await chrome.storage.local.get(['statsOptIn', 'shareTasks']);
      if (statsOptIn === true && shareTasks === undefined && $('rateAsk').hidden && await mayPrompt('share')) { $('shareAsk').hidden = false; notePrompt('share'); track('prompt', { which: 'share', choice: 'shown' }); }
    }
    messages.push({ role: 'assistant', text: final || statusEl.textContent });
    card.querySelector('.answer-instead')?.remove();
    save();
    scroll();
    if (card.dataset.answerInstead) {
      card.remove();
      messages.splice(-2, 2);
      send('/ask ' + (opts.original || task));
    }
  }
}
