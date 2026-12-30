// Service worker: routes model requests, runs sign-in, and wires up the
// sidebar, right-click menu and writing helper.

import { maybeFinish, startSignIn, signOut, noteAuthTab, authTabClosed } from './auth.js';
import { streamResponse, userText, assistantText, listModels, LlmError, usage } from './llm.js';
import { AGENT, chatInstructions, LIVE_RE } from './prompts.js';

// ---- Sign-in: catch the redirect in the sign-in tab ----
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) maybeFinish(tabId, info.url).then(done => { if (!done) noteAuthTab(tabId, info.url); });
});
chrome.tabs.onRemoved.addListener(tabId => { authTabClosed(tabId); });

// ---- Install / startup ----
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  // Installs from before installedAt existed start counting from this update.
  if (reason === 'update') chrome.storage.local.get('installedAt').then(({ installedAt }) => { if (!installedAt) chrome.storage.local.set({ installedAt: Date.now() }); });
  if (reason === 'install') {
    chrome.storage.local.set({ installedAt: Date.now() });
    // Open the welcome page on our website (counted like any site visit), which hands the tab
    // straight back to the extension's sign-in page. If the site doesn't answer in time, go there directly.
    const v = chrome.runtime.getManifest().version;
    const tab = await chrome.tabs.create({ url: `${SITE}/welcome/?v=${v}&x=${chrome.runtime.id}` }).catch(() => null);
    if (tab) {
      await chrome.storage.session.set({ welcomeTab: tab.id }).catch(() => {});
      setTimeout(() => toSignin(tab.id, 'timeout'), 8000);
    } else chrome.tabs.create({ url: SIGNIN_WELCOME });
  }
  // v3.1 dropped the Google results panel; clear its old setting.
  if (reason === 'update') chrome.storage.sync.remove(['trigger', 'enable_keypress']).catch(() => {});
  // v3.2 dropped the text-selection helper; remove its registered script.
  if (reason === 'update') await chrome.scripting.unregisterContentScripts({ ids: ['writer'] }).catch(() => {});
  await setup();
});
chrome.runtime.onStartup.addListener(() => { setup(); remindConnect(); });

async function setup() {
  // One sidebar per tab, like OpenAI's and Anthropic's extensions: it shows only on the tabs where
  // you opened it (each with its own conversation), so it's always clear which page it works on.
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  await chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  await menus();
  await connectBadge();
  // On uninstall Chrome opens a one-question "why?" page on our site (nothing else is sent).
  chrome.runtime.setUninstallURL('https://chatgptbrowserextension.com/uninstall/?v=' + chrome.runtime.getManifest().version).catch(() => {});
}

// ---- Not connected yet: a small "!" on the toolbar icon, and one reminder ----
// Many people install, close the sign-in tab and never come back. Until they connect, the icon
// shows "!" (visible when it's pinned). Once, at the first Chrome start 20 h to 7 days after
// install, the Connect page opens again. Never more than that.
async function connected() {
  const { account, apiKey } = await chrome.storage.local.get(['account', 'apiKey']);
  return !!(account || apiKey);
}
async function connectBadge() {
  const on = !(await connected());
  await chrome.action.setBadgeText({ text: on ? '!' : '' }).catch(() => {});
  if (on) await chrome.action.setBadgeBackgroundColor({ color: '#10a37f' }).catch(() => {});
  await chrome.action.setTitle({ title: on ? 'Finish connecting ChatGPT' : 'Open ChatGPT sidebar' }).catch(() => {});
}
async function remindConnect() {
  const { installedAt, connectReminded } = await chrome.storage.local.get(['installedAt', 'connectReminded']);
  const age = Date.now() - (installedAt || 0);
  if (connectReminded || !installedAt || age < 20 * 36e5 || age > 7 * 864e5 || await connected()) return;
  await chrome.storage.local.set({ connectReminded: Date.now() });
  chrome.tabs.create({ url: CONNECT + '&r=1', active: true }).catch(() => {});
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.account || changes.apiKey)) connectBadge();
});

export async function settings() {
  const { settings = {} } = await chrome.storage.sync.get('settings');
  return { contextMenu: true, fontSize: 'm', ...settings };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.settings) menus();
});

// ---- Sidebar ----
// Each tab's sidebar is its own page, tied to that tab (sidepanel.js reads ?tab=).
export const panelPath = tabId => `sidepanel.html?tab=${tabId}`;
function openPanel(tab, pending) {
  // sidePanel.open must run in the same turn as the user's click, so it isn't awaited.
  chrome.sidePanel.setOptions({ tabId: tab.id, path: panelPath(tab.id), enabled: true }).catch(() => {});
  chrome.sidePanel.open({ tabId: tab.id }).catch(e => console.warn('sidePanel.open', e));
  if (pending) chrome.storage.session.set({ ['pending:' + tab.id]: { ...pending, at: Date.now() } });
}

chrome.action.onClicked.addListener(tab => openPanel(tab));

// ---- Right-click menu ----
// Rebuilds can overlap (startup plus a settings change), so run them in order.
let menuChain = Promise.resolve();
function menus() {
  menuChain = menuChain.then(buildMenus).catch(e => console.warn('menus', e));
  return menuChain;
}

async function buildMenus() {
  await chrome.contextMenus.removeAll();
  if (!(await settings()).contextMenu) return;
  chrome.contextMenus.create({ id: 'ask', title: 'Ask ChatGPT about “%s”', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'summarize', title: 'Summarize this page with ChatGPT', contexts: ['page'] });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'ask') openPanel(tab, { prompt: `Explain this: "${info.selectionText}"`, usePage: true });
  else if (info.menuItemId === 'summarize') openPanel(tab, { prompt: 'Summarize this page.', usePage: true });
});

const SITE = 'https://chatgptbrowserextension.com';
const SIGNIN_WELCOME = chrome.runtime.getURL('signin.html?welcome=1');
// Sign-in lives on our website: the extension's sign-in card is embedded in this page.
const CONNECT = `${SITE}/connect/?x=${chrome.runtime.id}`;

// Turn the install tab into the sign-in page, once.
async function toSignin(tabId, why) {
  const { welcomeTab } = await chrome.storage.session.get('welcomeTab').catch(() => ({}));
  if (welcomeTab !== tabId) return;                 // already handled
  await chrome.storage.session.remove('welcomeTab').catch(() => {});
  // The site loaded (why = 'site'): stay on it. If it never loaded (offline), use the extension's own page.
  const url = why === 'site' ? CONNECT : SIGNIN_WELCOME;
  const ok = await chrome.tabs.update(tabId, { url, active: true }).then(() => true, () => false);
  if (!ok && why === 'timeout') chrome.tabs.create({ url });   // the tab was closed
}

// Our website's welcome page asks to continue to sign-in. Only that page, only that request.
chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  const fromWelcome = sender.origin === SITE && (sender.url || '').startsWith(SITE + '/welcome/') && sender.tab;
  if (fromWelcome && msg?.type === 'welcome-continue') {
    toSignin(sender.tab.id, 'site').then(() => reply({ ok: true }));
    return true;
  }
  reply({ ok: false });
});

// ---- Messages ----
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg?.type) {
      case 'open-signin': { chrome.tabs.create({ url: CONNECT }); return { ok: true }; }
      case 'open-signin-old': {
        // Reuse an open sign-in page instead of stacking tabs.
        const url = chrome.runtime.getURL('signin.html');
        const [tab] = await chrome.tabs.query({ url: url + '*' });
        if (tab) chrome.tabs.update(tab.id, { active: true }); else chrome.tabs.create({ url });
        return { ok: true };
      }
      case 'start-signin': await startSignIn(msg.method === 'free' ? 'free' : 'chatgpt', { tabId: msg.tabId, pickAccount: !!msg.pickAccount, returnTo: msg.embed ? CONNECT : '' }); return { ok: true };
      case 'signout': await signOut(); return { ok: true };
      case 'open-options': chrome.runtime.openOptionsPage(); return { ok: true };
      case 'open-panel': if (sender.tab) openPanel(sender.tab, msg.pending); return { ok: true };
      case 'models':
        try { return { ids: await listModels(msg.force) }; } catch (e) { return { error: e.message }; }
      default: return undefined;
    }
  })().then(reply);
  return true;
});

// ---- Model requests (streamed over a port) ----
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'llm') return;
  const ctrl = new AbortController();
  port.onDisconnect.addListener(() => ctrl.abort());
  port.onMessage.addListener(async msg => {
    try {
      const req = build(msg);
      let text = '';
      const capture = req.kind === 'agent' ? {} : undefined;
      for await (const delta of streamResponse({ ...req, capture, signal: ctrl.signal, onBusy: () => post(port, { type: 'busy' }) })) {
        text += delta;
        post(port, { type: 'delta', text: delta });
      }
      post(port, { type: 'done', text, reasoning: capture?.reasoning || [] });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      const code = e instanceof LlmError ? e.code : 'network';
      const message = e instanceof LlmError ? e.message : "Couldn't reach ChatGPT. Check your connection and try again.";
      if (!(e instanceof LlmError)) console.warn('llm', e);
      post(port, { type: 'error', code, message });
    }
  });
});

function build(msg) {
  if (msg.task === 'chat') {
    const input = (msg.messages || []).map(m => (m.role === 'assistant' ? assistantText(m.text) : userText(m.text)));
    const last = msg.messages?.at(-1)?.text || '';
    return { instructions: chatInstructions(msg.pages || [], msg.route, msg.tabs || ''), input, kind: 'smart', webSearch: LIVE_RE.test(last) };
  }
  if (msg.task === 'agent') {
    // The whole task so far: each step's page and results, and the model's own replies.
    const last = msg.input.at(-1);
    measurePrompt(last?.content?.find(c => c.type === 'input_text')?.text || '', !!last?.content?.some(c => c.type === 'input_image'), msg.input);
    return { instructions: AGENT, input: msg.input, kind: 'agent' };
  }
  throw new LlmError('bad_request', 'Unknown request.');
}

// Characters per prompt section, summed over calls (test suite / tuning only).
const promptChars = {};
function measurePrompt(text, image, input = []) {
  const marks = ['TASK:', 'RESULTS:', 'CURRENT PAGE', 'ELEMENTS (', 'TEXT ON SCREEN:', 'PAGE TEXT'];
  promptChars.conversation = (promptChars.conversation || 0) + JSON.stringify(input).replace(/data:image\/[^"]+/g, '').length;
  const at = marks.map(m => [m, text.indexOf(m)]).filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]);
  at.forEach(([m, i], k) => { promptChars[m] = (promptChars[m] || 0) + ((at[k + 1]?.[1] ?? text.length) - i); });
  promptChars.instructions = (promptChars.instructions || 0) + AGENT.length;
  if (image) promptChars.images = (promptChars.images || 0) + 1;
}

function post(port, m) {
  try { port.postMessage(m); } catch { /* the page closed */ }
}

// Handles for the automated test suite (unpacked builds only use them).
globalThis.__cbeTest = {
  openPanel: async (tabId, pending) => openPanel(await chrome.tabs.get(tabId), pending), menus,
  usage: () => ({ ...usage, chars: { ...promptChars } }),
  resetUsage: () => { for (const k in usage) usage[k] = 0; for (const k in promptChars) delete promptChars[k]; },
  // One-shot model call (used by the test suite's AI judge).
  async complete({ instructions, text, image }) {
    const content = [{ type: 'input_text', text }];
    if (image) content.push({ type: 'input_image', image_url: image });
    let out = '';
    for await (const d of streamResponse({ instructions, input: [{ role: 'user', content }], kind: 'smart' })) out += d;
    return out;
  },
};
