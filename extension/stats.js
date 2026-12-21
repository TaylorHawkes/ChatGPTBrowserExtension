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
  hint: ['yes', 'no'],
  rating: ['up', 'down'],
  kind: ['task', 'answer'],
  code: ['closed', 'tab_closed', 'lost', 'crash', 'denied', 'permission', 'state', 'network', 'not_eligible', 'expired', 'signed_out', 'unauthorized',
         'rate_limit', 'no_permission', 'bad_request', 'server', 'other'],
  via: ['typed', 'quick', 'menu', 'routed', 'forced', 'retry'],
  result: ['ok', 'error'],
  outcome: ['done', 'stopped', 'error', 'exhausted'],
  choice: ['yes', 'no', 'shown', 'later'],
  which: ['stats', 'share', 'rate', 'settings', 'jfdi'],
  // The OpenAI sign-in page someone was on (page name only), to see where sign-ins stall.
  step: ['log-in', 'create-account', 'email-verification', 'about-you', 'add-phone', 'phone-verification', 'choose-an-account', 'consent', 'authorize', 'error', 'other'],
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

// ---- Task reports and feedback (only what the user chose to send) ----
// Sent when the user presses a report/feedback button, or for every task if they
// turned on "share the tasks I ask it to do". Contains what they asked, the site's
// domain, the steps taken with anything typed removed, and their optional comment.
// Never page text, answers, passwords or full URLs.
const REPORT_URL = 'https://chatgptbrowserextension.com/api/r';

export function cleanStep(s = '') {
  return String(s)
    .replace(/^Typed “[\s\S]*?” into/, 'Typed “…” into')
    .replace(/^Copied to clipboard:[\s\S]*/, 'Copied to clipboard')
    .replace(/^Opened (\S+)/, (_, u) => { try { return 'Opened ' + new URL(u).hostname; } catch { return 'Opened a page'; } })
    .slice(0, 160);
}

export function siteOf(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname : ''; } catch { return ''; }
}

export async function sharesTasks() {
  return (await chrome.storage.local.get('shareTasks')).shareTasks === true;
}

export async function sendReport(r) {
  try {
    const { installId, statsOptIn } = await chrome.storage.local.get(['installId', 'statsOptIn']);
    const body = { ...r, v: chrome.runtime.getManifest().version, id: statsOptIn === true && installId ? installId : '' };
    if (body.steps) body.steps = body.steps.map(cleanStep);
    await fetch(REPORT_URL, { method: 'POST', mode: 'no-cors', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body), keepalive: true });
    return true;
  } catch { return false; }
}

// Prompt budget: at most one ask (rating, sharing question...) per day, each at most twice ever.
export async function mayPrompt(name) {
  const { prompts = {} } = await chrome.storage.local.get('prompts');
  if (Date.now() - (prompts.last || 0) < 864e5) return false;
  return (prompts[name] || 0) < 2;
}
export async function notePrompt(name) {
  const { prompts = {} } = await chrome.storage.local.get('prompts');
  prompts.last = Date.now(); prompts[name] = (prompts[name] || 0) + 1;
  await chrome.storage.local.set({ prompts });
}
