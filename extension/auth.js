// Sign in with ChatGPT (OpenAI's OAuth for open-source, locally-run apps).
//
// The extension registers itself on first sign-in with client_id
// "dynamic_agent_client" and gets back its own issued client ID. Answers then go
// straight from the user's browser to OpenAI with the user's token, billed to
// their ChatGPT plan. Nothing passes through our servers.
//
// OpenAI's flow needs an HTTP loopback redirect (127.0.0.1). An extension can't
// listen on a port, so we open the sign-in in a tab and read the code from the
// tab's URL when it reaches the redirect address (nothing needs to answer it).

import { track, signinCode } from './stats.js';

const PROD = { auth: 'https://auth.openai.com', api: 'https://api.openai.com/v1' };
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const APP_NAME = 'ChatGPT Browser Extension';
const REDIRECT = 'http://127.0.0.1:1455/auth/callback';
export const ORIGINS = ['https://auth.openai.com/*', 'https://api.openai.com/*', 'http://127.0.0.1/*'];

// Free ChatGPT accounts can't use the sign-in above (OpenAI limits it to paid
// plans). They connect through ChatGPT's Codex sign-in instead, which OpenAI
// includes in the free plan with a monthly allowance. Requests then go from
// the browser to ChatGPT's Codex endpoint with the user's own token.
const FREE = { clientId: 'app_EMoamEEZ73f0CkXaXp7hrann', redirect: 'http://localhost:1455/auth/callback', api: 'https://chatgpt.com/backend-api/codex' };
export const FREE_ORIGINS = ['https://auth.openai.com/*', 'https://chatgpt.com/*', 'http://localhost/*'];

// Unpacked (development) installs may point at a local mock for testing.
export async function endpoints() {
  const self = await chrome.management.getSelf();
  if (self.installType === 'development') {
    const { dev } = await chrome.storage.local.get('dev');
    if (dev?.authBase && dev?.apiBase) return { auth: dev.authBase, api: dev.apiBase, freeApi: dev.freeApiBase || dev.apiBase, dev: true };
  }
  return { ...PROD, freeApi: FREE.api };
}

const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));

// The app's registration with ChatGPT (host ID + issued client ID) is also
// kept in Chrome's synced storage, which survives uninstalling, so a
// reinstall reconnects as the same app instead of adding another one to the
// user's ChatGPT apps. Tokens stay in local storage only.
async function synced() {
  const { reg = {} } = await chrome.storage.sync.get('reg').catch(() => ({}));
  return reg;
}
async function saveSynced(patch) {
  const reg = { ...(await synced()), ...patch };
  await chrome.storage.sync.set({ reg }).catch(() => {});
}

async function hostId() {
  let { hostId } = await chrome.storage.local.get('hostId');
  if (!hostId) {
    hostId = (await synced()).hostId || 'urn:uuid:' + crypto.randomUUID();
    await chrome.storage.local.set({ hostId });
  }
  await saveSynced({ hostId });
  return hostId;
}

// What to call the user's plan. The free-account sign-in works for every plan
// and tells us which one it is; the older plan sign-in is paid plans only.
const PLAN_NAMES = { free: 'Free', plus: 'Plus', pro: 'Pro', go: 'Go', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
export function isFreePlan(account) {
  return account?.method === 'free' && (!account.plan || account.plan === 'free');
}
export function planLabel(account) {
  if (!account) return '';
  if (account.method !== 'free') return 'ChatGPT plan';
  const p = (account.plan || 'free').toLowerCase();
  return 'ChatGPT ' + (PLAN_NAMES[p] || p.charAt(0).toUpperCase() + p.slice(1));
}

export async function getAccount() {
  const { account } = await chrome.storage.local.get('account');
  return account || null;
}

async function setStatus(status) {
  await chrome.storage.local.set({ authStatus: { ...status, at: Date.now() } });
}

// Step 1: open OpenAI's sign-in page in a tab.
export async function startSignIn(method = 'chatgpt', { tabId, pickAccount, returnTo } = {}) {
  if (method === 'free') return startFreeSignIn({ tabId, pickAccount, returnTo });
  const ep = await endpoints();
  const previous = await getAccount();
  const state = random(), nonce = random(), verifier = random(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const local = (previous?.method !== 'free' && previous?.clientId) || (await chrome.storage.local.get('clientId')).clientId;
  const fromSync = !local && (await synced()).clientId;
  const clientId = local || fromSync || null;
  const params = new URLSearchParams({
    client_id: clientId || 'dynamic_agent_client',
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPES,
    resource: ep.api,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    ext_agent_host_id: await hostId(),
  });
  if (!clientId) params.set('agent_name_hint', APP_NAME);
  if (previous?.email) params.set('login_hint', previous.email);
  const tab = await chrome.tabs.create({ url: `${ep.auth}/api/accounts/authorize?${params}` });
  await chrome.storage.session.set({ pendingAuth: { state, nonce, verifier, tabId: tab.id, clientId: clientId || null, fromSync: !!fromSync, startedAt: Date.now() } });
  await setStatus({ state: 'pending' });
  track('signin_start', { method: 'chatgpt' });
}

// The ChatGPT account this browser is logged into, if any. Handing its email to
// OpenAI's sign-in skips the "Choose an account to continue to Codex" page, which
// people often stopped at. It stays in the browser: it only goes to OpenAI.
async function chatgptEmail(ep) {
  const url = ep.dev ? `${ep.auth}/api/auth/session` : 'https://chatgpt.com/api/auth/session';
  try {
    const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(3000) });
    const j = r.ok ? await r.json() : {};
    return typeof j?.user?.email === 'string' && j.user.email.includes('@') ? j.user.email : '';
  } catch { return ''; }
}

async function startFreeSignIn({ fallback = false, tabId, pickAccount = false, returnTo = '' } = {}) {
  const ep = await endpoints();
  const state = random(), verifier = random(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: FREE.clientId,
    redirect_uri: FREE.redirect,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'chatgpt_browser_extension',
  });
  const previous = await getAccount();
  const hint = pickAccount ? '' : previous?.email || await chatgptEmail(ep);
  if (hint) params.set('login_hint', hint);
  const url = `${ep.auth}/oauth/authorize?${params}`;
  // Started from the sign-in page: go to OpenAI in that same tab and come back
  // to it when done, so no tabs open or close along the way.
  const tab = tabId ? await chrome.tabs.update(tabId, { url }).catch(() => null) : null;
  const t = tab || await chrome.tabs.create({ url });
  await chrome.storage.session.set({ pendingAuth: { method: 'free', state, verifier, tabId: t.id, sameTab: !!tab, returnTo: /^https:\/\/chatgptbrowserextension\.com\//.test(returnTo) ? returnTo : '', startedAt: Date.now() } });
  await setStatus({ state: 'pending', method: 'free', fallback });
  track('signin_start', { method: 'free', hint: hint ? 'yes' : 'no' });
}

// Where sign-ins stall: remember which OpenAI page the sign-in tab is on (the
// page name only, like "log-in" or "add-phone"). If the tab is closed before
// signing in finishes, count it with that page name and offer to try again.
const STEPS = ['log-in', 'create-account', 'email-verification', 'about-you', 'add-phone', 'phone-verification', 'choose-an-account', 'consent', 'authorize', 'error'];
export function authStep(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const parts = path.split('/').filter(Boolean);
  if (parts.some(x => /consent/.test(x))) return 'consent';
  if (parts.some(x => /authorize/.test(x))) return 'authorize';
  return STEPS.includes(parts[0]) ? parts[0] : 'other';
}

export async function noteAuthTab(tabId, url) {
  if (!url || url.startsWith(REDIRECT) || url.startsWith(FREE.redirect)) return;
  const { pendingAuth: p } = await chrome.storage.session.get('pendingAuth');
  if (!p || p.tabId !== tabId) return;
  const step = authStep(url);
  if (step) await chrome.storage.session.set({ authStep: { tabId, step } });
}

export async function authTabClosed(tabId) {
  const { pendingAuth: p, authStep: s } = await chrome.storage.session.get(['pendingAuth', 'authStep']);
  if (!p || p.tabId !== tabId) return;
  await chrome.storage.session.remove(['pendingAuth', 'authStep']);
  await setStatus({ state: 'closed', method: p.method || 'chatgpt' });
  track('signin_fail', { method: p.method === 'free' ? 'free' : 'chatgpt', code: 'closed', step: s?.tabId === tabId ? s.step : 'other', secs: (Date.now() - p.startedAt) / 1000 });
}

// Step 2: the sign-in tab reached the redirect address. Called from tabs.onUpdated.
export async function maybeFinish(tabId, url) {
  if (!url || !(url.startsWith(REDIRECT) || url.startsWith(FREE.redirect))) return false;
  const { pendingAuth: p } = await chrome.storage.session.get('pendingAuth');
  if (!p) return false;
  const free = p.method === 'free';
  if (!url.startsWith(free ? FREE.redirect : REDIRECT)) return false;
  await chrome.storage.session.remove(['pendingAuth', 'authStep']);
  if (p.sameTab) {
    await setStatus({ state: 'finishing', method: p.method });
    chrome.tabs.update(tabId, { url: p.returnTo || chrome.runtime.getURL('signin.html') }).catch(() => {});
  } else chrome.tabs.remove(tabId).catch(() => {});
  try {
    if (free) await finishFree(p, new URL(url).searchParams);
    else await finish(p, new URL(url).searchParams);
  } catch (e) {
    if (e.freePlan) {
      // OpenAI refuses free accounts here. If Chrome already allowed the
      // free-account route (the sign-in button asks for both), go straight on to it.
      track('signin_fail', { method: 'chatgpt', code: 'not_eligible' });
      const ep = await endpoints();
      if (ep.dev || await chrome.permissions.contains({ origins: FREE_ORIGINS }).catch(() => false)) {
        await startFreeSignIn({ fallback: true });
        return true;
      }
      await setStatus({ state: 'free_plan', message: e.message });
      return true;
    }
    // A registration carried over from an earlier install may not work (say,
    // a different ChatGPT account). Forget it so the next try registers fresh.
    if (p.fromSync) { await chrome.storage.local.remove('clientId'); await saveSynced({ clientId: null }); }
    await setStatus({ state: 'error', message: e.message || String(e) });
    track('signin_fail', { method: free ? 'free' : 'chatgpt', code: signinCode(e.message || String(e)) });
  }
  return true;
}

async function finish(p, qs) {
  if (qs.get('state') !== p.state) throw new Error('Sign-in was interrupted. Please try again.');
  if (qs.get('error')) {
    const err = qs.get('error');
    throw new Error(err === 'access_denied' ? 'Sign-in was cancelled.' : `ChatGPT sign-in failed (${err}).`);
  }
  const code = qs.get('code');
  const clientId = qs.get('client_id') || p.clientId;
  if (!code || !clientId || clientId === 'dynamic_agent_client') throw new Error('ChatGPT did not finish registering the app. Please try again.');
  // Keep the issued client ID even if the code exchange fails, so a retry
  // doesn't register a second app.
  await chrome.storage.local.set({ clientId });
  await saveSynced({ clientId });

  const ep = await endpoints();
  const data = await tokenRequest(ep, {
    grant_type: 'authorization_code', client_id: clientId, code, code_verifier: p.verifier, redirect_uri: REDIRECT, resource: ep.api,
  }).catch(e => {
    // OpenAI shows its consent screen to free accounts, then refuses the code
    // exchange with invalid_grant. A fresh code (we exchange it right away)
    // failing this way means the account's plan isn't eligible.
    if (e.code === 'invalid_grant') { e.freePlan = true; e.message = 'Your ChatGPT account is on the free plan, which OpenAI doesn\'t let connect this way.'; }
    throw e;
  });
  if (!data.id_token) throw new Error('ChatGPT did not return your identity. Please try again.');
  const claims = await verifyIdToken(ep, data.id_token, clientId, p.nonce);
  const scopes = (data.scope || '').split(/\s+/).filter(Boolean);
  const account = {
    clientId,
    email: claims.email || '',
    name: claims.name || '',
    sub: claims.sub,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    scopes,
    planUsage: scopes.includes(PLAN_SCOPE),
    connectedAt: Date.now(),
  };
  const { welcomed } = await chrome.storage.local.get('welcomed');
  await chrome.storage.local.set({ account, welcomed: welcomed || false });
  await setStatus({ state: 'signed_in' });
  track('signin_ok', { method: 'chatgpt' });
}

async function finishFree(p, qs) {
  if (qs.get('state') !== p.state) throw new Error('Sign-in was interrupted. Please try again.');
  if (qs.get('error')) {
    const err = qs.get('error');
    throw new Error(err === 'access_denied' ? 'Sign-in was cancelled.' : `ChatGPT sign-in failed (${err}).`);
  }
  const code = qs.get('code');
  if (!code) throw new Error('ChatGPT did not finish signing you in. Please try again.');
  const ep = await endpoints();
  const data = await tokenRequest(ep, { grant_type: 'authorization_code', client_id: FREE.clientId, code, code_verifier: p.verifier, redirect_uri: FREE.redirect }, '/oauth/token');
  if (!data.id_token) throw new Error('ChatGPT did not return your identity. Please try again.');
  const claims = await verifyIdToken(ep, data.id_token, FREE.clientId, null);
  const auth = claims['https://api.openai.com/auth'] || {};
  const account = {
    method: 'free',
    clientId: FREE.clientId,
    accountId: auth.chatgpt_account_id || claims.chatgpt_account_id || '',
    plan: auth.chatgpt_plan_type || '',
    email: claims.email || '',
    name: claims.name || '',
    sub: claims.sub,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    scopes: [],
    planUsage: true,
    connectedAt: Date.now(),
  };
  const { welcomed } = await chrome.storage.local.get('welcomed');
  await chrome.storage.local.set({ account, welcomed: welcomed || false });
  await chrome.storage.local.remove('models');
  await setStatus({ state: 'signed_in' });
  track('signin_ok', { method: 'free' });
}

async function tokenRequest(ep, fields, path = '/api/accounts/oauth/token') {
  const r = await fetch(`${ep.auth}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    // OpenAI answers either { error: 'code', error_description } or { error: { message, code } }.
    const err = data.error && typeof data.error === 'object' ? data.error : { code: data.error, message: data.error_description };
    const e = new Error(err.message || (typeof err.code === 'string' && err.code) || `Token request failed (${r.status}).`);
    e.code = err.code;
    e.status = r.status;
    throw e;
  }
  return data;
}

// Check the ID token's RS256 signature against OpenAI's published keys, and its
// issuer, audience, nonce and expiry.
async function verifyIdToken(ep, jwt, clientId, nonce) {
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  const jwks = await (await fetch(`${ep.auth}/.well-known/jwks.json`)).json();
  const jwk = jwks.keys?.find(k => k.kid === header.kid) || (jwks.keys?.length === 1 ? jwks.keys[0] : null);
  if (header.alg !== 'RS256' || !jwk) throw new Error('Could not verify your ChatGPT identity.');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!ok || claims.iss !== ep.auth || !aud.includes(clientId) || (nonce !== null && claims.nonce !== nonce) || claims.exp * 1000 < Date.now() - 60000)
    throw new Error('Could not verify your ChatGPT identity.');
  return claims;
}

// Return a usable access token, refreshing it if it's about to expire.
let refreshing = null;
export async function accessToken(force = false) {
  const account = await getAccount();
  if (!account) return null;
  if (!force && account.expiresAt - Date.now() > 120000) return account.accessToken;
  if (!account.refreshToken) return account.accessToken;
  refreshing ||= (async () => {
    try {
      const ep = await endpoints();
      const data = account.method === 'free'
        ? await tokenRequest(ep, { grant_type: 'refresh_token', client_id: FREE.clientId, refresh_token: account.refreshToken, scope: 'openid profile email' }, '/oauth/token')
        : await tokenRequest(ep, { grant_type: 'refresh_token', client_id: account.clientId, refresh_token: account.refreshToken, resource: ep.api });
      const scopes = data.scope ? data.scope.split(/\s+/).filter(Boolean) : account.scopes;
      const next = {
        ...account,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || account.refreshToken,
        expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
        scopes,
        planUsage: account.method === 'free' ? true : scopes.includes(PLAN_SCOPE),
      };
      await chrome.storage.local.set({ account: next });
      return next.accessToken;
    } catch (e) {
      // A rejected refresh token means the user must sign in again.
      if (e.status === 400 || e.status === 401) {
        await chrome.storage.local.remove('account');
        await setStatus({ state: 'expired', message: 'Your ChatGPT sign-in expired. Please sign in again.' });
        return null;
      }
      throw e;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export async function signOut() {
  // The issued client ID belongs to the signed-in ChatGPT account, so a
  // different account signing in next registers its own.
  const account = await getAccount();
  await chrome.storage.local.remove(['account', 'models']);
  if (account?.method !== 'free') { await chrome.storage.local.remove('clientId'); await saveSynced({ clientId: null }); }
  await setStatus({ state: 'signed_out' });
}
