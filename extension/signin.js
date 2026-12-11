import { ORIGINS, FREE_ORIGINS, endpoints } from './auth.js';
import { setOptIn } from './stats.js';

const $ = id => document.getElementById(id);

$('go').onclick = go;
$('statsYes').onclick = async () => { await setOptIn(true); $('statsAsk').hidden = true; };
$('statsNo').onclick = async () => { await setOptIn(false); $('statsAsk').hidden = true; };
$('again').onclick = () => go(lastMethod);
$('freeLink').onclick = () => showFree(false);
$('freeBack').onclick = () => { showingFree = false; dismissedFree = true; $('freeWhy').hidden = true; $('error').hidden = true; render(); };
$('freeGo').onclick = () => go('free');
const LEAD = $('lead').textContent;
let showingFree = false, dismissedFree = false, lastMethod = 'chatgpt';

function showFree(why) {
  showingFree = true;
  $('freeWhy').hidden = !why;
  $('error').hidden = true;
  render();
}

async function go(method = 'chatgpt') {
  if (method instanceof Event) method = 'chatgpt';
  lastMethod = method;
  dismissedFree = false;
  $('error').hidden = true;
  const ep = await endpoints();
  // The request must come straight from the click, before any other await
  // that could lose the user gesture. endpoints() is local storage only.
  const ok = ep.dev ? true : await chrome.permissions.request({ origins: method === 'free' ? FREE_ORIGINS : ORIGINS }).catch(() => false);
  if (!ok) return showError('The extension needs permission to talk to OpenAI to sign you in.');
  await chrome.runtime.sendMessage({ type: 'start-signin', method });
}

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = false;
}

async function render() {
  const { account, authStatus, statsOptIn } = await chrome.storage.local.get(['account', 'authStatus', 'statsOptIn']);
  $('statsAsk').hidden = statsOptIn !== undefined;
  const state = account ? 'signed_in' : authStatus?.state;
  if (state === 'free_plan' && !showingFree && !dismissedFree) { showingFree = true; $('freeWhy').hidden = false; }
  if (state === 'pending') lastMethod = authStatus.method || 'chatgpt';
  const free = showingFree && !account && state !== 'pending';
  $('free').hidden = !free;
  $('start').hidden = free || state === 'pending' || !!account;
  $('pending').hidden = state !== 'pending' || !!account;
  if (!account) {
    $('title').textContent = free ? 'Set up with ChatGPT Free' : 'Connect your ChatGPT account';
    $('lead').textContent = free ? 'Takes about a minute.' : LEAD;
  }
  $('done').hidden = !account;
  if (account) {
    $('title').textContent = "You're all set";
    $('lead').hidden = true;
    $('okBadge').hidden = false;
    $('noPlus').hidden = true;
    $('who').textContent = account.email || 'your ChatGPT account';
    $('whoPlan').textContent = account.method === 'free' ? ' · ChatGPT Free' : '';
    chrome.storage.local.set({ welcomed: true });
  }
  if (!account && (authStatus?.state === 'error' || authStatus?.state === 'expired')) showError(authStatus.message);
}

chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.account || c.authStatus)) render(); });
render();
