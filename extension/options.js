import { track, setOptIn } from './stats.js';
import { planLabel } from './auth.js';

const $ = id => document.getElementById(id);
// The sidebar used to come with these three buttons. Almost nobody used them,
// so they're gone; settings saved back then still hold copies, which are skipped.
const OLD_DEFAULTS = [
  'Summarize|Summarize this page in a few bullet points.',
  'Key points|What are the key points and takeaways of this page?',
  'Explain simply|Explain this page in simple terms, like I\'m new to the topic.',
];
const ownPrompts = list => (list || []).filter(p => p.prompt && !OLD_DEFAULTS.includes(`${p.name}|${p.prompt}`));

let settings = {};

async function load() {
  const s = await chrome.storage.sync.get(['settings']);
  settings = { contextMenu: true, fontSize: 'm', agentScreenshots: true, ...s.settings };
  settings.prompts = ownPrompts(settings.prompts);
  $('agentScreenshots').checked = settings.agentScreenshots !== false;
  $('justDoIt').checked = settings.autonomy === 'jfdi';
  { const { statsOptIn, shareTasks } = await chrome.storage.local.get(['statsOptIn', 'shareTasks']);
    $('helpImprove').checked = statsOptIn === true && shareTasks === true; }
  $('contextMenu').checked = settings.contextMenu;
  $('fontSize').value = settings.fontSize;
  renderPrompts();
  renderAccount();
  renderKey();
  loadModels();
  const cmds = await chrome.commands.getAll();
  const c = cmds.find(c => c.name === '_execute_action');
  $('shortcut').textContent = c?.shortcut || 'not set';
}

async function save(note = 'Saved') {
  await chrome.storage.sync.set({ settings });
  $('saved').textContent = note;
  clearTimeout(save.t);
  save.t = setTimeout(() => ($('saved').textContent = ''), 1600);
}

$('agentScreenshots').onchange = () => { settings.agentScreenshots = $('agentScreenshots').checked; save(); };
$('justDoIt').onchange = () => { settings.autonomy = $('justDoIt').checked ? 'jfdi' : 'smart'; save(); track('prompt', { which: 'jfdi', choice: $('justDoIt').checked ? 'yes' : 'no' }); };
// One switch for both: anonymous counts and task reports.
$('helpImprove').onchange = async () => {
  const on = $('helpImprove').checked;
  if (!on) await track('prompt', { which: 'settings', choice: 'no' });   // goes out before counts stop
  await chrome.storage.local.set({ shareTasks: on });
  await setOptIn(on);
  if (on) track('prompt', { which: 'settings', choice: 'yes' });
};
$('agentModel').onchange = () => { settings.agentModel = $('agentModel').value; save(); };
$('contextMenu').onchange = () => { settings.contextMenu = $('contextMenu').checked; save(); };
$('fontSize').onchange = () => { settings.fontSize = $('fontSize').value; save(); };
$('fastModel').onchange = () => { settings.fastModel = $('fastModel').value; save(); };
$('chatModel').onchange = () => { settings.chatModel = $('chatModel').value; save(); };
$('shortcuts').onclick = e => { e.preventDefault(); chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); };
$('signIn').onclick = () => chrome.runtime.sendMessage({ type: 'open-signin' });
$('signOut').onclick = () => chrome.runtime.sendMessage({ type: 'signout' });

async function renderAccount() {
  const { account } = await chrome.storage.local.get('account');
  $('acctIn').hidden = !account;
  $('acctOut').hidden = !!account;
  if (account) $('email').textContent = (account.email || 'your account') + (account.method === 'free' ? ` (${planLabel(account)})` : '');
}

// ---- Saved prompts ----
function renderPrompts() {
  const box = $('prompts');
  box.replaceChildren();
  settings.prompts.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'prompt';
    const name = Object.assign(document.createElement('input'), { value: p.name, placeholder: 'Button label', maxLength: 30 });
    const text = Object.assign(document.createElement('textarea'), { value: p.prompt, placeholder: 'What should ChatGPT do?', rows: 2 });
    const del = Object.assign(document.createElement('button'), { textContent: 'Delete', className: 'btn' });
    name.onchange = () => { p.name = name.value.trim() || 'Prompt'; save(); };
    text.onchange = () => { p.prompt = text.value.trim(); save(); };
    del.onclick = () => { settings.prompts.splice(i, 1); save(); renderPrompts(); };
    row.append(name, text, del);
    box.append(row);
  });
}
$('addPrompt').onclick = () => { settings.prompts.push({ name: 'New prompt', prompt: '' }); renderPrompts(); };

// ---- Models ----
async function loadModels() {
  const r = await chrome.runtime.sendMessage({ type: 'models' });
  if (!r?.ids?.length) { $('modelNote').textContent = r?.error ? `Couldn't load models: ${r.error}` : 'Sign in to choose a model.'; return; }
  for (const sel of ['fastModel', 'chatModel', 'agentModel']) {
    for (const id of r.ids) sel && $(sel).append(new Option(id, id));
    $(sel).value = settings[sel] || '';
  }
}

// ---- API key ----
async function renderKey() {
  const { apiKey } = await chrome.storage.local.get('apiKey');
  $('keyNote').textContent = apiKey ? `A key ending in …${apiKey.slice(-4)} is saved.` : '';
  $('clearKey').hidden = !apiKey;
}
$('saveKey').onclick = async () => {
  const key = $('key').value.trim();
  if (!/^sk-[\w-]{20,}$/.test(key)) { $('keyNote').textContent = 'That doesn\'t look like an OpenAI API key.'; return; }
  if (!(await chrome.permissions.request({ origins: ['https://api.openai.com/*'] }).catch(() => false))) {
    $('keyNote').textContent = 'The extension needs permission to reach api.openai.com.';
    return;
  }
  await chrome.storage.local.set({ apiKey: key });
  track('signin_ok', { method: 'apikey' });
  await chrome.storage.local.remove('models');
  $('key').value = '';
  renderKey();
};
$('clearKey').onclick = async () => { await chrome.storage.local.remove(['apiKey', 'models']); renderKey(); };

chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.account) { renderAccount(); loadModels(); } });
load();
