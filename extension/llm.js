// Calls OpenAI's Responses API from the user's browser, with either their
// ChatGPT sign-in (billed to their plan) or an API key they pasted themselves.

import { endpoints, accessToken, getAccount } from './auth.js';

export class LlmError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function credentials() {
  const account = await getAccount();
  if (account) {
    const token = await accessToken();
    if (token) return { kind: 'chatgpt', token };
  }
  const { apiKey } = await chrome.storage.local.get('apiKey');
  if (apiKey) return { kind: 'apikey', token: apiKey };
  throw new LlmError('signed_out', 'Sign in with ChatGPT to get answers.');
}

async function hasApiAccess(ep) {
  if (ep.dev) return true;
  return chrome.permissions.contains({ origins: ['https://api.openai.com/*'] });
}

// Models the user can call. The list is cached for a day.
export async function listModels(force = false) {
  const { models } = await chrome.storage.local.get('models');
  if (!force && models?.at > Date.now() - 86400000 && models.ids?.length) return models.ids;
  const ep = await endpoints();
  const cred = await credentials();
  let r = await fetch(`${ep.api}/models`, { headers: { authorization: `Bearer ${cred.token}`, accept: 'application/json' } });
  if ((r.status === 400 || r.status === 401) && cred.kind === 'chatgpt') {
    const token = await accessToken(true);
    if (token) r = await fetch(`${ep.api}/models`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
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
    .filter(id => !/(audio|realtime|tts|transcribe|image|embedding|search-preview|moderation|dall-e|whisper|codex)/.test(id));
  await chrome.storage.local.set({ models: { ids, at: Date.now() } });
  return ids;
}

// Pick the model for a kind of task: "fast" for Google answers and rewrites,
// "smart" for page chat. The user can override both in settings.
export async function pickModel(kind) {
  const { settings = {} } = await chrome.storage.sync.get('settings');
  const chosen = kind === 'fast' ? settings.fastModel : kind === 'agent' ? (settings.agentModel || settings.chatModel) : settings.chatModel;
  let ids = await listModels().catch(() => []);
  if (chosen && (!ids.length || ids.includes(chosen))) return chosen;
  if (!ids.length) return 'gpt-6.2-sol';
  // API keys list every model in no set order, including special-purpose
  // ones. Keep general chat models and put the newest version first.
  const ver = id => (id.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;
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

async function apiError(r) {
  let body = {};
  try { body = await r.json(); } catch {}
  const code = body.error?.code || body.error?.type || body.code || '';
  const msg = body.error?.message || body.message || '';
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
export async function* streamResponse({ instructions, input, kind = 'smart', webSearch = false, signal }) {
  const ep = await endpoints();
  if (!(await hasApiAccess(ep))) throw new LlmError('no_permission', 'Allow the extension to reach OpenAI to continue.');
  let cred = await credentials();
  const model = await pickModel(kind);
  let opts = { webSearch, reasoning: kind === 'fast' || kind === 'agent', cacheKey: true };
  let retriedAuth = false;

  for (let attempt = 0; attempt < 6; attempt++) {
    const body = { model, instructions, input, stream: true, store: false };
    if (opts.reasoning) body.reasoning = { effort: 'low' };
    // Route repeat calls with the same instructions to the same prompt cache.
    if (opts.cacheKey) body.prompt_cache_key = `cbe-${kind}`;
    if (opts.webSearch) body.tools = [{ type: 'web_search' }];
    const t0 = Date.now();
    const r = await fetch(`${ep.api}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred.token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!r.ok) {
      const err = await apiError(r);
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
      throw err;
    }
    try { yield* readSse(r.body); } finally { usage.modelMs += Date.now() - t0; }
    return;
  }
  throw new LlmError('failed', 'Something went wrong. Please try again.');
}

async function* readSse(stream) {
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
      else if (ev.type === 'response.completed') { done = true; recordUsage(ev.response?.usage); }
      else if (ev.type === 'response.failed' || ev.type === 'error') {
        const m = ev.response?.error?.message || ev.error?.message || ev.message || 'The answer failed. Please try again.';
        if (/usage limit/i.test(m)) throw new LlmError('rate_limit', LIMIT_MSG);
        throw new LlmError('failed', m);
      }
    }
  }
  if (!done) throw new LlmError('incomplete', 'The answer was cut off. Please try again.');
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
