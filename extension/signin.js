import { FREE_ORIGINS, endpoints, planLabel } from './auth.js';
import { track } from './stats.js';

const $ = id => document.getElementById(id);
// Shown inside our website's /connect/ page: no header of its own, and it tells the page its height.
const EMBED = new URLSearchParams(location.search).has('embed');
const COMPACT = EMBED && new URLSearchParams(location.search).has('compact');
const SITE = 'https://chatgptbrowserextension.com';
if (EMBED) {
  document.documentElement.classList.add('embed');
  if (COMPACT) document.documentElement.classList.add('compact');
  // Compact: the content's own height (scrollHeight never drops below the frame's current height).
  const tell = () => parent.postMessage({ type: 'cbe-size', h: COMPACT ? Math.ceil(document.querySelector('.wrap').getBoundingClientRect().height) : document.documentElement.scrollHeight }, SITE);
  new ResizeObserver(tell).observe(document.body);
  parent.postMessage({ type: 'cbe-ready', compact: COMPACT }, SITE);
}

$('go').onclick = () => go('free');
// Open the sidebar right here, so people see where it lives. It has to happen in the click itself.
let thisTab = null;
chrome.tabs.getCurrent().then(t => { thisTab = t; });
$('openPanel').onclick = () => {
  if (!thisTab) return;
  // Same as the toolbar icon: a sidebar for this tab only.
  chrome.sidePanel.setOptions({ tabId: thisTab.id, path: `sidepanel.html?tab=${thisTab.id}`, enabled: true }).catch(() => {});
  chrome.sidePanel.open({ tabId: thisTab.id }).catch(() => {});
  // On our /connect/ page: stay, and point at the practice pizza order beside it.
  if (EMBED) parent.postMessage({ type: 'cbe-panel-open' }, SITE);
  // On the extension's own page (which the sidebar can't read): go to /connect/ for the practice.
  else chrome.tabs.update(thisTab.id, { url: `${SITE}/connect/?x=${chrome.runtime.id}` }).catch(() => {});
};
// Connected the wrong ChatGPT account: sign out and choose on OpenAI's page.
$('otherAccount').onclick = async () => {
  const ok = await chrome.permissions.request({ origins: FREE_ORIGINS }).catch(() => false);
  if (!ok) return;
  await chrome.runtime.sendMessage({ type: 'signout' });
  await chrome.runtime.sendMessage({ type: 'start-signin', method: 'free', tabId: thisTab?.id, pickAccount: true, embed: EMBED });
};
$('again').onclick = () => go(lastMethod);
$('freeBack').onclick = () => { showingFree = false; dismissedFree = true; $('freeWhy').hidden = true; $('error').hidden = true; render(); };
$('freeGo').onclick = () => go('free');
$('pendingGo').onclick = () => go('free');
// Links that would otherwise open inside the embedded card.
$('settingsLink').onclick = e => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
const LEAD = $('lead').textContent;
let showingFree = false, dismissedFree = false, lastMethod = 'free', shownClosed = false;

function showFree(why) {
  showingFree = true;
  $('freeWhy').hidden = !why;
  $('error').hidden = true;
  render();
}

// Everyone signs in the same way: OpenAI's sign-in for apps works with every
// ChatGPT plan (free or paid) and tells us the plan, so nobody has to know theirs.
async function go(method = 'free') {
  if (method instanceof Event) method = 'free';
  lastMethod = method;
  dismissedFree = false;
  $('error').hidden = true;
  const ep = await endpoints();
  // The request must come straight from the click, before any other await
  // that could lose the user gesture. endpoints() is local storage only.
  const ok = ep.dev ? true : await chrome.permissions.request({ origins: FREE_ORIGINS }).catch(() => false);
  if (!ok) {
    track('signin_fail', { method, code: 'permission' });
    return showError('Chrome asked to let the extension talk to OpenAI, and it was turned down. Click the button again and choose "Allow" to sign in.');
  }
  const tab = await chrome.tabs.getCurrent().catch(() => null);
  await chrome.runtime.sendMessage({ type: 'start-signin', method, tabId: tab?.id, embed: EMBED });
}

function showNote(msg) {
  $('error').textContent = msg;
  $('error').classList.add('note');
  $('error').hidden = false;
}

function showError(msg) {
  $('error').classList.remove('note');
  $('error').textContent = msg;
  $('error').hidden = false;
}

async function render() {
  const { account, authStatus } = await chrome.storage.local.get(['account', 'authStatus']);
  const state = account ? 'signed_in' : authStatus?.state;
  if (state === 'free_plan' && !showingFree && !dismissedFree) { showingFree = true; $('freeWhy').hidden = false; }
  if (state === 'pending' || state === 'finishing') lastMethod = authStatus.method || 'chatgpt';
  // The OpenAI tab was closed before signing in finished: back to where they started, with a gentle note.
  if (state === 'closed' && !account && !shownClosed) {
    shownClosed = true;
    showNote("The OpenAI tab was closed before signing in finished. No problem, try again whenever you're ready. It takes about a minute.");
  }
  const free = showingFree && !account && state !== 'pending';
  $('free').hidden = !free;
  const busy = state === 'pending' || state === 'finishing';
  $('start').hidden = free || busy || !!account;
  $('pending').hidden = !busy || !!account;
  $('pendingMsg').textContent = state === 'finishing' ? 'Connecting your ChatGPT account…' : 'Finish signing in on OpenAI\'s page.';
  // Signing in happens in this same tab; someone who comes back here mid-way gets a way to carry on.
  $('pendingGo').hidden = state !== 'pending' || lastMethod !== 'free';
  $('again').hidden = state !== 'pending' || lastMethod === 'free';
  $('pendingTip').hidden = state !== 'pending' || lastMethod !== 'free';
  if (!account) {
    $('title').textContent = free ? 'Set up with ChatGPT Free' : 'Connect your ChatGPT account';
    $('lead').textContent = free ? 'Takes about a minute.' : LEAD;
  }
  $('done').hidden = !account;
  if (account) {
    $('title').textContent = "You're all set";
    $('lead').hidden = true;
    $('noPlus').hidden = true;
    $('who').textContent = account.email || 'your ChatGPT account';
    $('whoPlan').textContent = account.method === 'free' ? ' · ' + planLabel(account) : '';
    chrome.storage.local.set({ welcomed: true });
  }
  if (account) $('error').hidden = true;
  if (!account && (authStatus?.state === 'error' || authStatus?.state === 'expired')) showError(authStatus.message);
  document.body.classList.add('ready');
  if (EMBED) parent.postMessage({ type: 'cbe-state', signedIn: !!account, step: account ? 'done' : free ? 'free' : busy ? state : 'start' }, SITE);
}

chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.account || c.authStatus)) render(); });
render();
