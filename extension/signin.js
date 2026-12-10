import { ORIGINS, endpoints } from './auth.js';
import { setOptIn } from './stats.js';

const $ = id => document.getElementById(id);

$('go').onclick = go;
$('statsYes').onclick = async () => { await setOptIn(true); $('statsAsk').hidden = true; };
$('statsNo').onclick = async () => { await setOptIn(false); $('statsAsk').hidden = true; };
$('again').onclick = go;
async function go() {
  $('error').hidden = true;
  const ep = await endpoints();
  // The request must come straight from the click, before any other await
  // that could lose the user gesture. endpoints() is local storage only.
  const ok = ep.dev ? true : await chrome.permissions.request({ origins: ORIGINS }).catch(() => false);
  if (!ok) return showError('The extension needs permission to talk to OpenAI to sign you in.');
  await chrome.runtime.sendMessage({ type: 'start-signin' });
}

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = false;
}

async function render() {
  const { account, authStatus, statsOptIn } = await chrome.storage.local.get(['account', 'authStatus', 'statsOptIn']);
  $('statsAsk').hidden = statsOptIn !== undefined;
  const state = account ? 'signed_in' : authStatus?.state;
  $('start').hidden = state === 'pending' || !!account;
  $('pending').hidden = state !== 'pending' || !!account;
  $('done').hidden = !account;
  if (account) {
    $('title').textContent = "You're all set";
    $('lead').hidden = true;
    $('okBadge').hidden = false;
    $('noPlus').hidden = true;
    $('who').textContent = account.email || 'your ChatGPT account';
    chrome.storage.local.set({ welcomed: true });
  }
  if (!account && (authStatus?.state === 'error' || authStatus?.state === 'expired')) showError(authStatus.message);
}

chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.account || c.authStatus)) render(); });
render();
