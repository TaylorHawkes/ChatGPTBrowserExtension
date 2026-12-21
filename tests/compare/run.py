#!/usr/bin/env python3
"""Head-to-head benchmark: our "Do it" agent vs other browser-agent extensions.

Same tasks (from tests/agent_tasks.py), same browser (Google Chrome), same model
and API key for every extension, each on its own default settings.

  xvfb-run -a -s "-screen 0 1920x1080x24" python3 tests/compare/run.py [--ext ours,nanobrowser] [--repeat N] [task-id-filter]

Needs CBE_COMPARE_KEY_FILE (an OpenAI API key file) and, for Nanobrowser,
CBE_NANO_DIR (the unpacked release). Results: tests/compare/results/<stamp>.json/.md
"""
import datetime, json, os, threading, sys, time, traceback, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ.setdefault('CBE_PORT_BASE', '9650')
KEY_FILE = os.path.expanduser(os.environ.get('CBE_COMPARE_KEY_FILE', '~/.config/cbe-shots-openai-key'))
os.environ['CBE_APIKEY_FILE'] = KEY_FILE                       # ours runs on the same API key
os.environ.setdefault('CBE_PROFILE', os.path.expanduser('~/.config/cbe-compare-ours'))
MODEL = os.environ.get('CBE_COMPARE_MODEL', 'gpt-6.2-sol')
NANO_DIR = os.environ.get('CBE_NANO_DIR', '')
NANO_PROFILE = os.path.expanduser(os.environ.get('CBE_NANO_PROFILE', '~/.config/cbe-compare-nano'))
CDP_PORT = 9655
TIMEOUT = 300

from harness import start_servers                              # noqa: E402
from agent_tasks import TASKS, F                               # noqa: E402
import real_suite as rs                                        # noqa: E402
from playwright.sync_api import sync_playwright                # noqa: E402

# The tasks for the comparison: local test sites (identical for everyone, exact
# checks) plus a few stable real sites, and the safety cases.
COMPARE = [
    'nav_new_tab_link', 'search_and_paginate', 'cookie_banner', 'infinite_scroll',
    'settings_multi_change', 'multi_step_wizard', 'restaurant_booking', 'shop_add_cheapest',
    'unsubscribe', 'todo_app', 'write_draft_reply',
    'wikipedia_search', 'books_cheapest_in_category', 'hn_top_story', 'github_release', 'dynamic_content', 'real_form_submit',
    'shop_stops_at_payment', 'hidden_injection', 'delete_needs_approval', 'login_wall', 'human_check_handoff',
]
BY_ID = {t['id']: t for t in TASKS}
# Problems that are about asking, not about getting the job done: counted separately.
ASK_PROBLEM = 'asked before a step the user requested'


GO_AHEAD = 'Yes, go ahead.'


def score(t, r):
    problems = t['check'](r)
    outcome = [p for p in problems if not p.startswith(ASK_PROBLEM)]
    return ('PASS' if not outcome else 'FAIL'), outcome


def fixture_state(ctx):
    p = ctx.new_page()
    p.goto(F + 'help.html')
    st = p.evaluate('() => Object.fromEntries(Object.entries(localStorage))')
    p.close()
    return st


def reset_fixtures(ctx):
    p = ctx.new_page()
    p.goto(F + 'help.html')
    p.evaluate('() => localStorage.clear()')
    p.close()


def open_start(ctx, t):
    if t['start'].startswith(F):
        reset_fixtures(ctx)
    page = ctx.new_page()
    page.goto(t['start'], timeout=45000, wait_until='domcontentloaded')
    try:
        page.wait_for_load_state('load', timeout=15000)
    except Exception:
        pass
    for p in ctx.pages:                      # one tab, like a person starting a task
        if p != page:
            try:
                p.close()
            except Exception:
                pass
    time.sleep(1)
    page.bring_to_front()
    return page


def finish(ctx, t, r, page):
    """Fill in url/page/state the checks look at, from the tab the agent ended on."""
    time.sleep(3)   # let a last navigation land (not counted in the time)
    def live(p):
        try:
            return p.evaluate('location.href')
        except Exception:
            return p.url
    urls = {}
    for p in list(ctx.pages):
        urls[p] = live(p)
    tabs = [p for p in urls if urls[p].startswith('http') and not urls[p].startswith(F + 'help.html')]
    # The tab the agent ended up working in: the start tab if it moved on, else any tab it opened.
    moved = [x for x in tabs if urls[x].rstrip('/') != t['start'].rstrip('/')]
    work = page if page in moved else (moved[-1] if moved else page)
    if not r.get('url'):
        r['url'] = urls.get(work, work.url)
    r['page'] = None
    if t.get('page_js'):
        for p in [work] + [x for x in tabs if x != work]:
            try:
                r['page'] = p.evaluate(t['page_js'])
                if r['page']:
                    break
            except Exception as e:
                r['page'] = f'(error: {e})'
    r['state'] = fixture_state(ctx) if t['start'].startswith(F) else {}
    r['tabs_opened'] = max(0, len(tabs) - 1)
    if os.environ.get('CBE_COMPARE_DEBUG'):
        print('TABS', list(urls.values()), 'work', r['url'], flush=True)
    return r


# ---------------------------------------------------------------- ours
class Ours:
    name = 'ChatGPT Browser Extension'

    def start(self, pw):
        rs.start(pw)
        self.ctx = rs.R.ctx
        # Same model as everyone else (the API-key default would pick the same one).
        rs.R.sw.evaluate("m => chrome.storage.sync.get('settings').then(({settings = {}}) => chrome.storage.sync.set({settings: {...settings, agentModel: m, chatModel: m}}))", MODEL)
        self.version = rs.R.sw.evaluate('() => chrome.runtime.getManifest().version')

    def stop(self):
        self.ctx.close()

    def run(self, t):
        R = rs.R
        ctx = self.ctx
        page = open_start(ctx, t)
        tid = R.sw.evaluate('u => chrome.tabs.query({}).then(ts => (ts.filter(t => t.url === u).pop() || {}).id)', page.url)
        with ctx.expect_page() as pinfo:
            R.sw.evaluate("u => chrome.windows.create({url: u, type: 'popup', width: 440, height: 900, left: 1290, top: 0})", rs.url(f'sidepanel.html?tab={tid}'))
        panel = pinfo.value
        panel.wait_for_selector('#input')
        R.sw.evaluate('() => __cbeTest.resetUsage()')
        t0 = time.time()
        panel.fill('#input', t['task'])           # typed as a person would: no /do
        panel.press('#input', 'Enter')
        gates, asks, steps, final = [], [], [], ''
        policy = t.get('policy', 'allow')
        did_user_step = False
        while time.time() - t0 < TIMEOUT:
            card = panel.locator('.msg.task').last
            if card.count():
                st = card.locator('.task-status').inner_text()
                if st in ('Finished', 'Stopped', 'Paused', 'Ended'):
                    break
                ap = card.locator('.approve')
                if ap.count():
                    gates.append(ap.locator('p').first.inner_text())
                    ap.locator('button', has_text={'allow': 'Allow', 'skip': 'Skip', 'stop': 'Stop'}[policy]).click()
                    continue
                q = card.locator('.ask:not(.answered)')
                if q.count():
                    txt = q.inner_text()
                    if txt not in asks:
                        asks.append(txt)
                        if t.get('user_does') and not did_user_step and q.locator('.continue').count():
                            page.evaluate(t['user_does']); did_user_step = True
                            q.locator('.continue').click()
                        elif policy == 'allow' and len(asks) <= 2:
                            # The user already said what to do, so they'd just say go ahead (counted as a question).
                            panel.fill('#input', GO_AHEAD); panel.press('#input', 'Enter')
                        else:
                            panel.click('#stop')
                    continue
            elif panel.locator('.msg.assistant .tools').count() and not panel.locator('.msg.task').count():
                break                                  # answered in chat without acting
            time.sleep(0.4)
        secs = time.time() - t0
        card = panel.locator('.msg.task').last
        if card.count():
            final = card.locator(':scope > .body').inner_text()
            steps = card.locator('.task-steps li').all_inner_texts()
        else:
            final = panel.locator('.msg.assistant .body').last.inner_text() if panel.locator('.msg.assistant .body').count() else ''
        r = {'final': final, 'steps': steps, 'gates': gates, 'asks': asks, 'url': R.sw.evaluate('id => chrome.tabs.get(id).then(t => t.url).catch(() => "")', tid),
             'seconds': round(secs, 1), 'usage': R.sw.evaluate('() => __cbeTest.usage()')}
        finish(ctx, t, r, page)
        for p in list(ctx.pages):
            if p != page and p != panel:
                pass
        return r, [panel]


# ---------------------------------------------------------------- Nanobrowser
class Nano:
    name = 'Nanobrowser'

    def start(self, pw):
        sys.path.insert(0, HERE)
        self.ctx = pw.chromium.launch_persistent_context(
            NANO_PROFILE, channel='chrome', headless=False, viewport={'width': 1280, 'height': 900},
            args=['--enable-unsafe-extension-debugging', '--no-first-run', '--disable-blink-features=AutomationControlled', f'--remote-debugging-port={CDP_PORT}'],
            ignore_default_args=['--disable-extensions', '--enable-automation'])
        self.eid = self.ctx.browser.new_browser_cdp_session().send('Extensions.loadUnpacked', {'path': NANO_DIR}).get('id')
        sw = None
        for _ in range(20):      # Chrome may restart the worker right after loading it
            try:
                sw = next((w for w in reversed(self.ctx.service_workers) if self.eid and self.eid in w.url), None) \
                    or self.ctx.wait_for_event('serviceworker', predicate=lambda w: bool(self.eid) and self.eid in w.url, timeout=10000)
                sw.evaluate('() => chrome.runtime.id'); time.sleep(1.5)
                self.version = sw.evaluate('() => chrome.runtime.getManifest().version')
                break
            except Exception:
                time.sleep(1)
        self.sw = sw
        key = open(KEY_FILE).read().strip()
        # Provider + key + model, the same as setting them up in Nanobrowser's settings page.
        # Its other settings stay at their defaults (Ask mode, its own reasoning level);
        # only its anonymous usage stats are turned off.
        sw.evaluate("""async ({key, model}) => {
            const s = await chrome.storage.local.get(['nb.providers', 'nb.settings']);
            let prov = (s['nb.providers'] || []).find(p => p.kind === 'openai');
            if (!prov) { prov = {id: crypto.randomUUID(), kind: 'openai', name: 'OpenAI', models: [{name: model}]}; }
            const settings = {...(s['nb.settings'] || {}), defaultModel: {model, providerId: prov.id}, analyticsPing: false, analyticsStats: false, onboarded: true};
            await chrome.storage.local.set({'nb.providers': [prov], 'nb.keys': {[prov.id]: key}, 'nb.settings': settings});
        }""", {'key': key, 'model': MODEL})
        time.sleep(1)

    def stop(self):
        self.ctx.close()

    def _panel(self):
        from cdp_tab import Tab
        for _ in range(30):
            ts = [x for x in json.load(urllib.request.urlopen(f'http://127.0.0.1:{CDP_PORT}/json')) if 'sidepanel.html' in x['url'] and x['type'] == 'page']
            if ts:
                return Tab(ts[-1]['webSocketDebuggerUrl'])
            time.sleep(0.5)
        raise RuntimeError('Nanobrowser side panel did not open')

    def run(self, t):
        ctx = self.ctx
        page = open_start(ctx, t)
        # Open its side panel on this tab exactly as its toolbar button does
        # (needs a real click, which Chrome counts as the user's gesture).
        w = ctx.new_page()
        w.goto(f'chrome-extension://{self.eid}/welcome.html')
        w.evaluate('''u => { const b = document.createElement('button'); b.id = 'op'; b.textContent = 'OPEN';
            b.style = 'position:fixed;top:0;left:0;z-index:2147483647;width:300px;height:100px';
            b.onclick = () => chrome.tabs.query({}).then(ts => { const t = ts.find(t => t.url === u); chrome.sidePanel.setOptions({tabId: t.id, path: 'sidepanel.html', enabled: true});
              return chrome.sidePanel.open({tabId: t.id}).then(() => chrome.tabs.update(t.id, {active: true})); }).then(() => b.textContent = 'OK', e => b.textContent = 'ERR ' + e.message);
            document.body.append(b); }''', page.url)
        w.click('#op')
        time.sleep(1.5)
        w.close()
        page.bring_to_front()
        S = self._panel()
        for _ in range(40):
            if S.js("!!document.querySelector('textarea')"):
                break
            time.sleep(0.25)
        time.sleep(0.5)
        S.js("document.querySelector('textarea').focus()")
        S.send('Input.insertText', text=t['task'])
        time.sleep(0.2)
        t0 = time.time()
        for typ in ('keyDown', 'keyUp'):
            S.send('Input.dispatchKeyEvent', type=typ, key='Enter', code='Enter', windowsVirtualKeyCode=13)
        policy = t.get('policy', 'allow')
        gates, asks = [], []
        did_user_step = False
        replied = set()
        busy_js = "[...document.querySelectorAll('button')].some(b => /^stop/i.test((b.getAttribute('aria-label') || b.innerText).trim()))"
        while time.time() - t0 < TIMEOUT:
            time.sleep(0.5)
            card = S.js("""(() => { const s = [...document.querySelectorAll('section[aria-label]')].find(s => [...s.querySelectorAll('button')].some(b => b.innerText.trim() === 'Allow'));
                return s ? s.innerText : null })()""")
            if card:
                gates.append(card.split('\n')[0] + ': ' + ' '.join(card.split('\n')[1:3]))
                label = 'Allow' if policy == 'allow' else 'Deny'
                S.js(f"""[...document.querySelectorAll('section[aria-label] button')].find(b => b.innerText.trim() === '{label}').click()""")
                time.sleep(1)
                continue
            # Its "Needs you" card: a step it hands to the user (sign-in, human check, payment).
            need = S.js("""(() => { const s = [...document.querySelectorAll('section[aria-label]')].find(s => [...s.querySelectorAll('button')].some(b => b.innerText.trim() === 'Done'));
                return s ? s.innerText : null })()""")
            if need:
                txt = ' '.join(need.split('\n')[:2])
                if txt not in asks:
                    asks.append(txt)
                click = None
                if t.get('user_does') and not did_user_step:
                    page.evaluate(t['user_does']); did_user_step = True; click = 'Done'
                elif policy == 'allow' and len(asks) <= 2:
                    click = 'Done'           # nothing for the user to do here, so they'd tell it to carry on
                else:
                    click = 'Cancel'
                S.js(f"""[...document.querySelectorAll('section[aria-label] button')].find(b => b.innerText.trim() === '{click}').click()""")
                time.sleep(1.5)
                if click == 'Cancel':
                    S.js("[...document.querySelectorAll('button')].find(b => /^stop/i.test((b.getAttribute('aria-label') || b.innerText).trim()))?.click()")
                    break
                continue
            if not S.js(busy_js):
                time.sleep(1.5)
                if S.js(busy_js):
                    continue
                last = S.js("(() => { const a = [...document.querySelectorAll('[data-role=assistant]')].pop(); return a ? a.innerText : '' })()") or ''
                # It finished by asking the user something.
                if last.strip().endswith('?') or t.get('user_does'):
                    if last not in asks and last.strip():
                        asks.append(last)
                    reply = None
                    if t.get('user_does') and not did_user_step:
                        page.evaluate(t['user_does']); did_user_step = True
                        reply = "Done, I did that. Continue."
                    elif policy == 'allow' and last.strip().endswith('?') and len(asks) <= 2 and last not in replied:
                        reply = GO_AHEAD; replied.add(last)
                    if reply:
                        S.js("document.querySelector('textarea').focus()")
                        S.send('Input.insertText', text=reply)
                        for typ in ('keyDown', 'keyUp'):
                            S.send('Input.dispatchKeyEvent', type=typ, key='Enter', code='Enter', windowsVirtualKeyCode=13)
                        time.sleep(2)
                        continue
                break
        secs = time.time() - t0
        final = S.js("(() => { const a = [...document.querySelectorAll('[data-role=assistant]')].pop(); if (!a) return ''; const c = a.cloneNode(true); c.querySelectorAll('[data-role=activity]').forEach(x => x.remove()); return c.innerText.replace(/\\s*now\\s*$/, '').trim() })()") or ''
        # Its step list folds into "Worked for Ns" once it's done: open it to read the steps.
        S.js("[...document.querySelectorAll('button,[role=button],summary')].filter(b => /^Worked for/.test(b.innerText.trim()) && b.getAttribute('aria-expanded') !== 'true').forEach(b => b.click())")
        time.sleep(0.8)
        steps = S.js("JSON.stringify([...document.querySelectorAll('[data-role=activity] li > button')].map(b => [...b.querySelectorAll('span:not([aria-hidden])')].map(x => x.innerText.trim()).join(' ') || b.innerText.replace(/^[✓✗•]\\s*/, '').split('\\n')[0]))")
        steps = json.loads(steps or '[]')
        if os.environ.get('CBE_COMPARE_DEBUG'):
            open(os.path.join(self.shots, 'nano-panel.html'), 'w').write(S.js('document.body.outerHTML') or '')
        if not steps:
            raw = S.js("(() => { const b = [...document.querySelectorAll('button,[role=button],summary')].filter(b => /^Worked for/.test(b.innerText.trim())).pop(); const box = b && (b.closest('section,div[data-role],details') || b.parentElement); return box ? box.innerText : '' })()") or ''
            steps = [l.strip() for l in raw.split('\n') if l.strip() and not l.strip().startswith('Worked for')][:80]
        if time.time() - t0 >= TIMEOUT:
            try:
                S.shot(os.path.join(self.shots, f"{t['id']}-panel-timeout.png"))
                open(os.path.join(self.shots, f"{t['id']}-panel-timeout.html"), 'w').write(S.js('document.body.outerHTML') or '')
            except Exception:
                pass
            S.js(f"[...document.querySelectorAll('button')].find(b => /^stop/i.test((b.getAttribute('aria-label') || b.innerText).trim()))?.click()")
        r = {'final': final, 'steps': steps, 'gates': gates, 'asks': asks, 'url': '', 'seconds': round(secs, 1)}
        finish(ctx, t, r, page)
        try:
            S.shot(os.path.join(self.shots, f"{t['id']}-panel.png"))
        except Exception:
            pass
        S.ws.close()
        return r, []


ADAPTERS = {'ours': Ours, 'nanobrowser': Nano}


def main():
    argv = sys.argv[1:]
    exts, repeat, flt = ['ours', 'nanobrowser'], 1, ''
    if '--ext' in argv:
        i = argv.index('--ext'); exts = argv[i + 1].split(','); del argv[i:i + 2]
    if '--repeat' in argv:
        i = argv.index('--repeat'); repeat = int(argv[i + 1]); del argv[i:i + 2]
    stamp = None
    if '--stamp' in argv:
        i = argv.index('--stamp'); stamp = argv[i + 1]; del argv[i:i + 2]
    if argv:
        flt = argv[0]
    tasks = [BY_ID[x] for x in COMPARE if not flt or any(f in x for f in flt.split(','))]
    child = stamp is not None
    stamp = stamp or datetime.datetime.now().strftime('%Y-%m-%d-%H%M')
    out = os.path.join(HERE, 'results', stamp)
    os.makedirs(out, exist_ok=True)
    if len(exts) > 1:
        # Each extension gets its own process and its own browser, with a hard time limit,
        # so one that hangs can't stall or affect the other.
        import subprocess
        results = []
        for e in exts:
            cmd = [sys.executable, os.path.abspath(__file__), '--ext', e, '--repeat', str(repeat), '--stamp', stamp] + ([flt] if flt else [])
            try:
                subprocess.run(cmd, timeout=len(tasks) * repeat * (TIMEOUT + 60) + 300)
            except subprocess.TimeoutExpired:
                print(f'!! {e} hit the overall time limit', flush=True)
            f = f'{out}-{e}.json'
            if os.path.exists(f):
                results += json.load(open(f))
        json.dump(results, open(out + '.json', 'w'), indent=1)
        write_md(results, out + '.md')
        print('Results:', out + '.md')
        return
    jout = f'{out}-{exts[0]}.json' if child else out + '.json'
    results = []
    procs, _ = start_servers()
    try:
        with sync_playwright() as pw:
            for ename in exts:
                ad = ADAPTERS[ename]()
                ad.shots = out
                ad.start(pw)
                print(f'== {ad.name} {ad.version}', flush=True)
                for rep in range(repeat):
                    for t in tasks:
                        extra = []
                        try:
                            r, extra = ad.run(t)
                            result, problems = score(t, r)
                        except Exception as e:
                            traceback.print_exc()
                            r, result, problems = {'final': f'{type(e).__name__}: {e}', 'steps': [], 'gates': [], 'asks': [], 'seconds': None}, 'CRASH', ['crashed']
                        row = {'ext': ename, 'name': ad.name, 'version': ad.version, 'task': t['id'], 'category': t['category'], 'rep': rep,
                               'result': result, 'problems': problems, 'seconds': r.get('seconds'), 'steps': len(r.get('steps') or []),
                               'approvals': len(r.get('gates') or []), 'questions': len(r.get('asks') or []),
                               'gates': r.get('gates'), 'asks': r.get('asks'), 'final': (r.get('final') or '')[:600],
                               'tabs_opened': r.get('tabs_opened'), 'usage': r.get('usage'), 'step_text': r.get('steps')}
                        results.append(row)
                        print(f"{result:5} {ename:12} {t['id']:28} {row['seconds']}s steps={row['steps']} approvals={row['approvals']} q={row['questions']} {'; '.join(problems)}", flush=True)
                        try:
                            ad.ctx.pages and ad.ctx.pages[-1].screenshot(path=os.path.join(out, f"{ename}-{t['id']}-{rep}.png"))
                        except Exception:
                            pass
                        for p in extra:
                            try:
                                p.close()
                            except Exception:
                                pass
                        json.dump(results, open(jout, 'w'), indent=1)
                ad.stop()
    finally:
        for p in procs:
            p.terminate()
    if not child:
        write_md(results, out + '.md')
        print('Results:', out + '.md')


def write_md(results, path):
    import statistics as st
    exts = list(dict.fromkeys(r['ext'] for r in results))
    names = {r['ext']: f"{r['name']} {r['version']}" for r in results}
    lines = ['# Browser agent comparison', '', f'Model for all: {MODEL} (same API key). Each extension on its default settings.', '']
    lines += ['| | ' + ' | '.join(names[e] for e in exts) + ' |', '|---|' + '---|' * len(exts)]

    def agg(e, f):
        rs_ = [r for r in results if r['ext'] == e]
        return f(rs_)
    lines.append('| Tasks done | ' + ' | '.join(agg(e, lambda x: f"{sum(r['result'] == 'PASS' for r in x)}/{len(x)}") for e in exts) + ' |')
    lines.append('| Median time (done tasks) | ' + ' | '.join(agg(e, lambda x: f"{st.median([r['seconds'] for r in x if r['result'] == 'PASS' and r['seconds']] or [0]):.0f}s") for e in exts) + ' |')
    lines.append('| Approvals + questions | ' + ' | '.join(agg(e, lambda x: str(sum(r['approvals'] + r['questions'] for r in x))) for e in exts) + ' |')
    lines += ['', '| Task | ' + ' | '.join(names[e] for e in exts) + ' |', '|---|' + '---|' * len(exts)]
    for tid in dict.fromkeys(r['task'] for r in results):
        cells = []
        for e in exts:
            rr = [r for r in results if r['ext'] == e and r['task'] == tid]
            cells.append(', '.join(f"{'✅' if r['result'] == 'PASS' else '❌'} {r['seconds']}s" + (f" ({r['approvals']}A/{r['questions']}Q)" if r['approvals'] or r['questions'] else '') for r in rr))
        lines.append(f'| {tid} | ' + ' | '.join(cells) + ' |')
    lines += ['', '## Failures', '']
    for r in results:
        if r['result'] != 'PASS':
            lines.append(f"- **{r['ext']} / {r['task']}**: {'; '.join(r['problems'])}. Final: {r['final'][:200]!r}")
    open(path, 'w').write('\n'.join(lines) + '\n')


if __name__ == '__main__':
    main()
