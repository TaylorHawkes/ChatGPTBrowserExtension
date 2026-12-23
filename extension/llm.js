// Calls OpenAI's Responses API from the user's browser, with either their
// ChatGPT sign-in (billed to their plan) or an API key they pasted themselves.

import { endpoints, accessToken, getAccount, isFreePlan } from './auth.js';

export class LlmError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function credentials() {
  const account = await getAccount();
  if (account) {
    const token = await accessToken();
    if (token) return { kind: 'chatgpt', token, free: account.method === 'free', freePlan: isFreePlan(account), accountId: account.accountId };
  }
  const { apiKey } = await chrome.storage.local.get('apiKey');
  if (apiKey) return { kind: 'apikey', token: apiKey };
  throw new LlmError('signed_out', 'Sign in with ChatGPT to get answers.');
}

async function hasApiAccess(ep, cred) {
  if (ep.dev) return true;
  return chrome.permissions.contains({ origins: [cred?.free ? 'https://chatgpt.com/*' : 'https://api.openai.com/*'] });
}

const SESSION = crypto.randomUUID();
// Waits between retries while OpenAI is overloaded (about a minute in all).
const BUSY_WAIT = [1500, 4000, 8000, 15000, 25000];
const pause = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('stopped', 'AbortError')); }, { once: true });
});

// Where requests go, and the headers they need. Free accounts use ChatGPT's
// Codex endpoint, which also wants the ChatGPT account ID.
function route(ep, cred) {
  const headers = { authorization: `Bearer ${cred.token}` };
  if (!cred.free) return { base: ep.api, headers };
  if (cred.accountId) headers['chatgpt-account-id'] = cred.accountId;
  headers.originator = 'chatgpt_browser_extension';
  // The Codex endpoint only reuses its prompt cache for requests in the same
  // session, which makes repeat steps of a task cheaper and faster.
  headers.session_id = SESSION;
  return { base: ep.freeApi, headers, free: true };
}

// Models the user can call. The list is cached for a day.
export async function listModels(force = false) {
  const { models } = await chrome.storage.local.get('models');
  const isFree = (await getAccount())?.method === 'free';
  if (!force && models?.at > Date.now() - 86400000 && models.ids?.length && !!models.free === isFree) return models.ids;
  const ep = await endpoints();
  const cred = await credentials();
  const modelsUrl = cred.free ? `${ep.freeApi}/models?client_version=1.0.0` : `${ep.api}/models`;
  let r = await fetch(modelsUrl, { headers: { ...route(ep, cred).headers, accept: 'application/json' } });
  if ((r.status === 400 || r.status === 401) && cred.kind === 'chatgpt') {
    const token = await accessToken(true);
    if (token) r = await fetch(modelsUrl, { headers: { ...route(ep, { ...cred, token }).headers, accept: 'application/json' } });
  }
  if (!r.ok) throw await apiError(r);
  const data = await r.json();
  // ChatGPT-plan tokens get {models: [{slug, visibility}]}; API keys get the
  // standard {data: [{id}]} list.
  const raw = data.models
    ? data.models.map(m => ({ id: m.slug || m.id, visibility: m.visibility }))
    : (data.data || []).map(m => ({ id: m.id, visibility: m.visibility }));
  const ids = raw
    .filter(m => m.id && (!m.visibility || m.visibility === 'list'))
    .map(m => m.id)
    .filter(id => cred.kind === 'chatgpt' || /^(gpt|o\d)/.test(id))
    .filter(id => !/(audio|realtime|tts|transcribe|image|embedding|search-preview|moderation|dall-e|whisper|codex|reserve)/.test(id));
  await chrome.storage.local.set({ models: { ids, at: Date.now(), free: !!cred.free } });
  return ids;
}

const ver = id => (id.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;

// Pick the model for a kind of task: "fast" for Google answers and rewrites,
// "smart" for page chat. The user can override both in settings.
export async function pickModel(kind) {
  const { settings = {} } = await chrome.storage.sync.get('settings');
  const chosen = kind === 'fast' ? settings.fastModel : kind === 'agent' ? (settings.agentModel || settings.chatModel) : settings.chatModel;
  let ids = await listModels().catch(() => []);
  if (chosen && (!ids.length || ids.includes(chosen))) return chosen;
  const account = await getAccount();
  if (account?.method === 'free') {
    // Free accounts get a monthly allowance. The "luna" models are fast and
    // use far less of it than the larger ones, so use them for everything.
    // Paid plans signed in the same way get the everyday "sol" model for answers.
    const luna = ids.filter(id => /luna/i.test(id)).sort((a, b) => ver(b) - ver(a));
    const sol = ids.filter(id => /sol/i.test(id)).sort((a, b) => ver(b) - ver(a));
    if (!isFreePlan(account) && kind !== 'fast' && sol.length) return sol[0];
    return luna[0] || ids[0] || 'gpt-6-luna';
  }
  if (!ids.length) return 'gpt-6.2-sol';
  // API keys list every model in no set order, including special-purpose
  // ones. Keep general chat models and put the newest version first.
  const general = ids.filter(id => /^(gpt|o\d)/i.test(id) && !/healthcare|audio|realtime|transcribe|tts|search|embed|image|moderation|codex|instruct|\d{4}-\d{2}-\d{2}/i.test(id));
  if (general.length) ids = general.sort((a, b) => ver(b) - ver(a));
  // "Sol" models are OpenAI's fast everyday models; "mini" style names are
  // the fast ones on older API lists.
  const everyday = ids.find(id => /sol/i.test(id));
  const small = ids.find(id => /mini|nano|luna|lite/i.test(id));
  const big = ids.find(id => !/mini|nano|luna|lite/i.test(id));
  return kind === 'fast' ? (everyday || small || ids[0]) : (everyday || big || ids[0]);
}

// ChatGPT gives apps like this one their own allowance, separate from chatgpt.com.
const LIMIT_MSG = "You've reached your ChatGPT plan's usage limit for apps like this one. It's separate from chatgpt.com, which still works, and resets within a few hours. To keep going now, you can add an OpenAI API key in Settings.";

// Free accounts have a monthly allowance; say when it comes back.
function freeLimitMsg(err = {}, freePlan = true) {
  const at = err.resets_at ? err.resets_at * 1000 : err.resets_in_seconds ? Date.now() + err.resets_in_seconds * 1000 : 0;
  if (!freePlan) {
    // A paid plan signed in through OpenAI's sign-in for apps: its limits reset within hours or days.
    const when = at ? ` It resets ${at - Date.now() < 864e5 ? 'at ' + new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'on ' + new Date(at).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}.` : ' It resets soon.';
    return `You've reached your ChatGPT plan's usage limit for apps like this one.${when} chatgpt.com still works meanwhile, or you can add an OpenAI API key in Settings.`;
  }
  const when = at ? ` It comes back on ${new Date(at).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}.` : '';
  return `You've used this month's free ChatGPT allowance for apps.${when} ChatGPT Plus gives you much more, or you can add an OpenAI API key in Settings.`;
}

async function apiError(r, free = false, freePlan = true) {
  let body = {};
  try { body = await r.json(); } catch {}
  const code = body.error?.code || body.error?.type || body.code || '';
  const msg = body.error?.message || body.message || body.detail || '';
  if (free && (r.status === 429 || /usage_limit/.test(code) || /usage limit/i.test(msg)))
    return new LlmError('rate_limit', freeLimitMsg(body.error, freePlan));
  if (code === 'subscription_sharing_user_not_eligible')
    return new LlmError('not_eligible', 'Your ChatGPT plan can\'t be used in other apps yet. ChatGPT Plus or Pro is required.');
  if (/usage limit/i.test(msg) || /usage_limit|rate_limit/.test(code))
    return new LlmError('rate_limit', LIMIT_MSG);
  if (r.status === 401) return new LlmError('unauthorized', 'Your ChatGPT sign-in expired. Please sign in again.');
  if (r.status === 429) return new LlmError('rate_limit', msg && /quota|billing/i.test(msg) ? msg : 'You\'ve hit your ChatGPT usage limit for now. It resets after a few hours.');
  if (r.status === 403) return new LlmError('forbidden', msg || 'ChatGPT refused this request.');
  const e = new LlmError('api_' + r.status, msg || `OpenAI returned an error (${r.status}).`);
  e.status = r.status;
  e.raw = msg;
  return e;
}

// Stream a response. Yields text deltas. `input` is a Responses API input array.
// `capture`, if given, receives the model's reasoning items (encrypted, since nothing is
// stored on OpenAI's side) so a multi-step task can hand them back on the next call.
export async function* streamResponse({ instructions, input, kind = 'smart', webSearch = false, signal, onBusy, capture }) {
  const ep = await endpoints();
  let cred = await credentials();
  if (!(await hasApiAccess(ep, cred))) throw new LlmError('no_permission', 'Allow the extension to reach OpenAI to continue.');
  const model = await pickModel(kind);
  let opts = { webSearch, reasoning: kind === 'fast' || kind === 'agent', cacheKey: true, include: !!capture, replay: true };
  let retriedAuth = false, busyTries = 0;

  for (let attempt = 0; attempt < 6; attempt++) {
    const rt = route(ep, cred);
    // Earlier reasoning handed back by a multi-step task. Dropped if the endpoint refuses it.
    const inp = opts.replay ? input : input.filter(i => i.type !== 'reasoning');
    const body = { model, instructions, input: inp, stream: true, store: false };
    // Newer API models put top-level instructions after the input, where they are never
    // cached. As the first (developer) message they are cached and reused between steps.
    if (!rt.free && instructions) {
      delete body.instructions;
      body.input = [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] }, ...inp];
    }
    if (opts.reasoning) body.reasoning = { effort: 'low' };
    // Route repeat calls with the same instructions to the same prompt cache.
    if (opts.cacheKey) body.prompt_cache_key = `cbe-${kind}`;
    if (opts.webSearch) body.tools = [{ type: 'web_search' }];
    if (opts.include && opts.reasoning) body.include = ['reasoning.encrypted_content'];
    const t0 = Date.now();
    const r = await fetch(`${rt.base}/responses`, {
      method: 'POST',
      headers: { ...rt.headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!r.ok) {
      // OpenAI is briefly overloaded or hiccuped: wait a moment and try again
      // instead of showing the user an error.
      if ((r.status >= 500 || /overloaded/i.test(await r.clone().text().catch(() => ''))) && busyTries < BUSY_WAIT.length) {
        onBusy?.(); await pause(BUSY_WAIT[busyTries++], signal); attempt--; continue;
      }
      const err = await apiError(r, cred.free, cred.freePlan);
      // A ChatGPT-plan token that OpenAI has invalidated early comes back as a
      // bare "400 Bad Request" rather than 401. Refresh once and retry.
      const staleToken = err.status === 400 && /^bad request$/i.test((err.raw || '').trim());
      if ((err.code === 'unauthorized' || staleToken) && cred.kind === 'chatgpt' && !retriedAuth) {
        retriedAuth = true;
        const token = await accessToken(true);
        if (token) { cred = { ...cred, token }; continue; }
      }
      // Some models or plans reject optional extras. Drop them and retry.
      if (err.status === 400 && opts.webSearch && /tool|web_search/i.test(err.raw || '')) { opts.webSearch = false; continue; }
      if (err.status === 400 && opts.reasoning && /reasoning|effort/i.test(err.raw || '')) { opts.reasoning = false; continue; }
      if (err.status === 400 && opts.cacheKey && /prompt_cache_key/i.test(err.raw || '')) { opts.cacheKey = false; continue; }
      if (err.status === 400 && opts.include && /include|encrypted/i.test(err.raw || '') && !/reasoning item|item with id/i.test(err.raw || '')) { opts.include = false; continue; }
      if ((err.status === 400 || err.status === 404) && opts.replay && input.some(i => i.type === 'reasoning') && /reasoning|encrypted|item/i.test(err.raw || '')) { opts.replay = false; continue; }
      throw err;
    }
    let sent = false;
    try {
      for await (const d of readSse(r.body, cred.free, cred.freePlan, capture)) { sent = true; yield d; }
    } catch (e) {
      // Overloaded before any text arrived: retry quietly.
      if (!sent && e.code === 'failed' && /overloaded|server_error|try again later|temporarily/i.test(e.message) && busyTries < BUSY_WAIT.length) {
        onBusy?.(); await pause(BUSY_WAIT[busyTries++], signal); attempt--; continue;
      }
      throw e;
    } finally { usage.modelMs += Date.now() - t0; }
    return;
  }
  throw new LlmError('failed', 'Something went wrong. Please try again.');
}

async function* readSse(stream, free = false, freePlan = true, capture = null) {
  const items = [];
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let done = false;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(data); } catch { continue; }
      if (ev.type === 'response.output_text.delta') yield ev.delta;
      else if (ev.type === 'response.output_item.done' && ev.item) items.push(ev.item);
      else if (ev.type === 'response.completed') {
        done = true; recordUsage(ev.response?.usage);
        if (capture) capture.reasoning = keepReasoning(items.length ? items : ev.response?.output || []);
      }
      else if (ev.type === 'response.failed' || ev.type === 'error') {
        const m = ev.response?.error?.message || ev.error?.message || ev.message || 'The answer failed. Please try again.';
        if (/usage limit|usage_limit/i.test(m)) throw new LlmError('rate_limit', free ? freeLimitMsg(ev.response?.error || ev.error, freePlan) : LIMIT_MSG);
        throw new LlmError('failed', m);
      }
    }
  }
  if (!done) throw new LlmError('incomplete', 'The answer was cut off. Please try again.');
}

// Reasoning items worth handing back: only encrypted ones (nothing is stored server-side),
// without ids, which would point at items OpenAI never kept.
function keepReasoning(items) {
  return items.filter(i => i?.type === 'reasoning' && i.encrypted_content)
    .map(({ id, status, ...rest }) => rest);
}

// Token counts per call, for the test suite and for tuning (kept in memory only).
export const usage = { calls: 0, input: 0, cached: 0, output: 0, reasoning: 0, modelMs: 0 };
function recordUsage(u) {
  if (!u) return;
  usage.calls++;
  usage.input += u.input_tokens || 0;
  usage.cached += u.input_tokens_details?.cached_tokens || 0;
  usage.output += u.output_tokens || 0;
  usage.reasoning += u.output_tokens_details?.reasoning_tokens || 0;
}

// Plain helper for a whole user turn.
export const userText = text => ({ role: 'user', content: [{ type: 'input_text', text }] });
export const assistantText = text => ({ role: 'assistant', content: [{ type: 'output_text', text }] });
