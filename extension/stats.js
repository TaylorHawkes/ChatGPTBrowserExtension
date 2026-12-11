// Anonymous usage counts, sent ONLY if the user said yes (statsOptIn === true).
//
// What goes out: an event name from the fixed list below, a few small values
// from fixed lists (or small numbers), the extension version, and a random
// install ID that isn't linked to your account.
// What never goes out: your questions, ChatGPT's answers, page text, URLs or
// site names, your email or account. The server doesn't store IP addresses.

const ENDPOINT = 'https://chatgptbrowserextension.com/api/e';

// Allowed values for each property. Numbers are clamped; anything else is dropped.
const ALLOWED = {
  method: ['chatgpt', 'free', 'apikey'],
  code: ['denied', 'permission', 'state', 'network', 'not_eligible', 'expired', 'signed_out', 'unauthorized',
         'rate_limit', 'no_permission', 'bad_request', 'server', 'other'],
  via: ['typed', 'quick', 'menu', 'routed', 'forced'],
  result: ['ok', 'error'],
  outcome: ['done', 'stopped', 'error', 'exhausted'],
  choice: ['yes', 'no'],
};
const NUMBERS = { tabs: 10, steps: 99, secs: 3600, approvals: 50, allowed: 50, skipped: 50, days: 3650 };

function clean(props) {
  const out = {};
  for (const [k, v] of Object.entries(props || {})) {
    if (ALLOWED[k]) { if (ALLOWED[k].includes(v)) out[k] = v; else if (k === 'code') out[k] = 'other'; }
    else if (k in NUMBERS && Number.isFinite(v)) out[k] = Math.max(0, Math.min(NUMBERS[k], Math.round(v)));
  }
  return out;
}

export async function statsEnabled() {
  const { statsOptIn } = await chrome.storage.local.get('statsOptIn');
  return statsOptIn === true;
}

export async function track(event, props = {}) {
  try {
    const s = await chrome.storage.local.get(['statsOptIn', 'installId', 'statsQueue']);
    if (s.statsOptIn === false) return;
    const ev = { e: event, p: clean(props), v: chrome.runtime.getManifest().version, t: Date.now() };
    if (s.statsOptIn !== true) {
      // Not answered yet: keep the count on this computer only. It's sent if the
      // user later says yes, and deleted if they say no.
      const q = (s.statsQueue || []).slice(-49);
      q.push(ev);
      await chrome.storage.local.set({ statsQueue: q });
      return;
    }
    await send([ev], s.installId);
  } catch { /* never break the extension over stats */ }
}

async function send(events, id) {
  if (!id) { id = crypto.randomUUID(); await chrome.storage.local.set({ installId: id }); }
  const body = JSON.stringify(events.map(ev => ({ ...ev, id })));
  // Fire and forget; a failed count never affects the extension.
  fetch(ENDPOINT, { method: 'POST', mode: 'no-cors', headers: { 'content-type': 'text/plain' }, body, keepalive: true }).catch(() => {});
}

// Called when the user answers the one-time question (or flips the setting).
export async function setOptIn(yes) {
  const { statsQueue = [], installedAt, installId } = await chrome.storage.local.get(['statsQueue', 'installedAt', 'installId']);
  await chrome.storage.local.set({ statsOptIn: !!yes });
  await chrome.storage.local.remove('statsQueue');
  if (yes) {
    const v = chrome.runtime.getManifest().version;
    await send([{ e: 'opt_in', p: clean({ days: installedAt ? (Date.now() - installedAt) / 86400000 : 0 }), v, t: Date.now() }, ...statsQueue], installId);
  } else {
    await chrome.storage.local.remove('installId');   // a later yes starts a fresh anonymous ID
  }
}

// Coarse error type from a sign-in error message (never the message itself).
export function signinCode(msg = '') {
  if (/denied|cancel|closed|access_denied/i.test(msg)) return 'denied';
  if (/permission/i.test(msg)) return 'permission';
  if (/state|nonce|verifier|mismatch/i.test(msg)) return 'state';
  if (/network|fetch|connect|timeout/i.test(msg)) return 'network';
  if (/plus|pro|eligible|plan/i.test(msg)) return 'not_eligible';
  return 'other';
}
