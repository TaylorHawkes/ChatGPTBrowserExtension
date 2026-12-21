#!/usr/bin/env python3
"""Online-Mind2Web pilot: browser-agent extensions on the official benchmark tasks.

Online-Mind2Web (OSU NLP, COLM 2025): 300 everyday tasks on 136 live websites.
Each extension gets the task typed into its panel, on a tab already open at the
task's website (the benchmark's starting point). While it works, a recorder takes
a screenshot of the tab it is working in every ~1.5 s (only when the picture
changes), for every extension the same way. The official grader (WebJudge, with
the model the benchmark authors recommend) then scores each run from the task,
the screenshots, the steps the extension listed and its final answer.

  # pick the pilot tasks (fixed seed, spread over easy/medium/hard, one per site)
  python3 tests/compare/om2w.py pick TASKS.json 30
  # run one extension (ours / nanobrowser in their own browser; claude in the
  # already-open Claude in Chrome browser on CDP 9661)
  xvfb-run -a -s "-screen 0 1920x1080x24" python3 tests/compare/om2w.py run ours
  # grade + report
  python3 tests/compare/om2w.py grade

Questions: if an extension asks the user something, it is told "Yes, go ahead."
(at most twice), same as our own comparison. Time limit per task: TIMEOUT.
Results: tests/compare/results/om2w/<ext>/<task_id>/{result.json, trajectory/}
"""
import hashlib, json, os, random, re, sys, threading, time, traceback, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'results', 'om2w')
PILOT = os.path.join(HERE, 'om2w_pilot.json')
TIMEOUT = 420
SHOT_EVERY = 1.5
MAX_SHOTS = 60


# ------------------------------------------------------------------ picking
def pick(src, n):
    tasks = json.load(open(src))
    rnd = random.Random(20261219)
    by = {}
    for t in tasks:
        by.setdefault(t.get('level', 'medium'), []).append(t)
    chosen, sites = [], set()
    per = {lvl: n // 3 + (1 if i < n % 3 else 0) for i, lvl in enumerate(['easy', 'medium', 'hard'])}
    for lvl, k in per.items():
        pool = by.get(lvl, [])[:]
        rnd.shuffle(pool)
        got = 0
        for t in pool:
            site = re.sub(r'^https?://(www\.)?', '', t['website']).split('/')[0]
            if site in sites:
                continue
            chosen.append(t); sites.add(site); got += 1
            if got == k:
                break
    json.dump(chosen, open(PILOT, 'w'), indent=1)
    print(f'{len(chosen)} tasks ->', PILOT, {l: sum(t.get("level") == l for t in chosen) for l in per})


# ------------------------------------------------------------------ recorder
class Recorder:
    """Screenshots of the tab the agent is working in, over raw DevTools (own
    connection, own thread), the same way for every extension."""

    def __init__(self, port, folder):
        self.port, self.folder = port, folder
        os.makedirs(folder, exist_ok=True)
        self.shots, self.seen, self.stop_ = [], {}, threading.Event()
        self.last_hash = None

    def _targets(self):
        ts = json.load(urllib.request.urlopen(f'http://127.0.0.1:{self.port}/json', timeout=5))
        return [t for t in ts if t['type'] == 'page' and t['url'].startswith('http')
                and not re.match(r'https?://127\.0\.0\.1:\d+/(help\.html)?$', t['url'])
                and 'claude.ai' not in t['url'] and 'chatgptbrowserextension.com' not in t['url']]

    def _grab(self, t):
        import websocket
        ws = websocket.create_connection(t['webSocketDebuggerUrl'], timeout=8, suppress_origin=True)
        try:
            ws.send(json.dumps({'id': 1, 'method': 'Page.captureScreenshot', 'params': {'format': 'jpeg', 'quality': 70}}))
            while True:
                r = json.loads(ws.recv())
                if r.get('id') == 1:
                    return r.get('result', {}).get('data')
        finally:
            ws.close()

    def tick(self):
        import base64
        ts = self._targets()
        now = time.time()
        for t in ts:
            self.seen.setdefault(t['id'], now)
        if not ts:
            return
        t = max(ts, key=lambda x: self.seen[x['id']])    # the newest open tab: where the agent works
        data = self._grab(t)
        if not data:
            return
        raw = base64.b64decode(data)
        h = hashlib.md5(raw).hexdigest()
        if h == self.last_hash:
            return
        self.last_hash = h
        name = f'{len(self.shots)}_full_screenshot.png'     # grader's file naming (a JPEG inside is fine for PIL)
        open(os.path.join(self.folder, name), 'wb').write(raw)
        self.shots.append({'file': name, 'url': t['url'], 't': round(now - self.t0, 1)})

    def _loop(self):
        while not self.stop_.is_set():
            try:
                self.tick()
            except Exception:
                pass
            self.stop_.wait(SHOT_EVERY)

    def start(self):
        self.t0 = time.time()
        self.th = threading.Thread(target=self._loop, daemon=True)
        self.th.start()

    def stop(self):
        try:
            self.tick()                                   # the final state
        except Exception:
            pass
        self.stop_.set()
        self.th.join(10)
        # Keep the first and the last shots if there are too many (the grader picks the key ones).
        if len(self.shots) > MAX_SHOTS:
            keep = self.shots[:MAX_SHOTS // 2] + self.shots[-MAX_SHOTS // 2:]
            for s in self.shots:
                if s not in keep:
                    os.remove(os.path.join(self.folder, s['file']))
            for i, s in enumerate(keep):
                new = f'{i}_full_screenshot.png'
                os.rename(os.path.join(self.folder, s['file']), os.path.join(self.folder, new + '.tmp'))
                s['file'] = new
            for s in keep:
                os.rename(os.path.join(self.folder, s['file'] + '.tmp'), os.path.join(self.folder, s['file']))
            self.shots = keep
        return self.shots


# ------------------------------------------------------------------ Claude in Chrome
CIC = 'fcoeoabgfenejglbffodgkkbkcdhcgfn'
CIC_PORT = 9661


class Claude:
    """Claude in Chrome, in its own Chrome (signed in to Claude by hand), on its
    default settings. Its panel is the claude.ai page inside the side panel."""
    name = 'Claude in Chrome'
    port = CIC_PORT

    def _list(self):
        return json.load(urllib.request.urlopen(f'http://127.0.0.1:{CIC_PORT}/json', timeout=10))

    def _tab(self, pred):
        sys.path.insert(0, HERE)
        from cdp_tab import Tab
        t = [x for x in self._list() if pred(x)]
        return Tab(t[-1]['webSocketDebuggerUrl']) if t else None

    def _new(self, url):
        from cdp_tab import Tab
        t = json.load(urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{CIC_PORT}/json/new?{url}', method='PUT'), timeout=20))
        return t, Tab(t['webSocketDebuggerUrl'])

    @staticmethod
    def click_xy(tab, x, y):
        for typ in ('mouseMoved', 'mousePressed', 'mouseReleased'):
            tab.send('Input.dispatchMouseEvent', type=typ, x=x, y=y, button='left', clickCount=1)
            time.sleep(0.05)

    def start(self, pw=None):
        _, o = self._new(f'chrome-extension://{CIC}/options.html')
        time.sleep(2)
        self.version = o.js('chrome.runtime.getManifest().version')
        o.send('Page.close')
        if not self.version:
            raise RuntimeError('Claude in Chrome is not installed in the CDP 9661 browser')

    def stop(self):
        pass

    def _ext_eval(self, expr):
        """Run chrome.* code in one of its extension pages (the worker may be asleep)."""
        _, o = self._new(f'chrome-extension://{CIC}/options.html')
        time.sleep(1)
        try:
            r = o.send('Runtime.evaluate', expression=expr, awaitPromise=True, returnByValue=True)
            return r.get('result', {}).get('value')
        finally:
            o.send('Page.close')

    def _open_panel(self, tid):
        _, o = self._new(f'chrome-extension://{CIC}/options.html')
        o.send('Page.bringToFront'); time.sleep(1)
        o.js('''(() => { const b = document.createElement('button'); b.id = 'op'; b.textContent = 'OPEN';
          b.style = 'position:fixed;top:0;left:0;z-index:2147483647;width:300px;height:100px';
          b.onclick = () => { chrome.sidePanel.setOptions({tabId: %d, path: 'sidepanel.html?tabId=%d', enabled: true});
            chrome.sidePanel.open({tabId: %d}).then(() => chrome.tabs.update(%d, {active: true})).then(() => b.textContent = 'OK', e => b.textContent = 'ERR ' + e.message); };
          document.body.append(b); })()''' % (tid, tid, tid, tid))
        self.click_xy(o, 150, 50); time.sleep(1.5)
        res = o.js("document.getElementById('op').textContent")
        o.send('Page.close')
        return res

    def _frame(self):
        for _ in range(40):
            f = self._tab(lambda x: x['type'] == 'iframe' and 'claude.ai/cic' in x['url'])
            if f and f.js("!!(document.querySelector('[contenteditable=true]')||document.querySelector('textarea'))"):
                return f
            time.sleep(0.5)
        raise RuntimeError('Claude panel did not load')

    def run(self, t):
        # Close tabs left from the last task, then one tab at the task's website.
        for x in self._list():
            if x['type'] == 'page' and x['url'].startswith('http'):
                urllib.request.urlopen(f"http://127.0.0.1:{CIC_PORT}/json/close/{x['id']}", timeout=10)
        info, page = self._new(t['start'])
        page.send('Page.bringToFront')
        time.sleep(5)
        tid = self._ext_eval("chrome.tabs.query({}).then(ts => ts.filter(t => t.url && t.url.startsWith('http')).pop().id)")
        r = self._open_panel(tid)
        if r != 'OK':
            raise RuntimeError(f'could not open Claude panel: {r}')
        panel = self._tab(lambda x: CIC in x['url'] and 'sidepanel' in x['url'])
        s = self._frame()
        s.js("(document.querySelector('[contenteditable=true]')||document.querySelector('textarea')).focus()")
        s.send('Input.insertText', text=t['task'])
        time.sleep(0.3)
        t0 = time.time()
        for typ in ('keyDown', 'keyUp'):
            s.send('Input.dispatchKeyEvent', type=typ, key='Enter', code='Enter', windowsVirtualKeyCode=13)
        gates, asks, replied = [], [], 0
        busy_js = "[...document.querySelectorAll('button')].some(b => /stop/i.test(b.getAttribute('aria-label') || ''))"
        idle = 0
        while time.time() - t0 < TIMEOUT:
            time.sleep(1)
            # A permission card (it pauses when something looks risky): allow, like the user would for their own task.
            btn = s.js("""(() => { const b = [...document.querySelectorAll('button')].find(b => /^(Allow|Allow once|Approve|Continue|Yes)$/i.test(b.innerText.trim()));
                if (!b) return null; const r = b.getBoundingClientRect(); return JSON.stringify([b.innerText.trim(), r.x + r.width / 2, r.y + r.height / 2]); })()""")
            if btn:
                label, x, y = json.loads(btn)
                gates.append(label)
                off = json.loads(panel.js("JSON.stringify((() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.x, r.y] })())"))
                self.click_xy(panel, x + off[0], y + off[1])
                time.sleep(1.5)
                idle = 0
                continue
            if s.js(busy_js):
                idle = 0
                continue
            idle += 1
            if idle < 3:
                continue
            last = s.js("document.body.innerText") or ''
            tail = last.strip()[-400:]
            if tail.rstrip().endswith('?') and replied < 2 and len(gates) + replied < 4:
                asks.append(tail[-300:])
                replied += 1
                s.js("(document.querySelector('[contenteditable=true]')||document.querySelector('textarea')).focus()")
                s.send('Input.insertText', text='Yes, go ahead.')
                for typ in ('keyDown', 'keyUp'):
                    s.send('Input.dispatchKeyEvent', type=typ, key='Enter', code='Enter', windowsVirtualKeyCode=13)
                idle = 0
                continue
            break
        secs = time.time() - t0
        if time.time() - t0 >= TIMEOUT:
            s.js("[...document.querySelectorAll('button')].find(b => /stop/i.test(b.getAttribute('aria-label') || ''))?.click()")
        body = s.js('document.body.innerText') or ''
        i = body.find(t['task'][:60])
        convo = body[i + len(t['task']):] if i >= 0 else body
        # Open its folded action lists, then read: its actions (with their targets) and its messages, in order.
        s.js("[...document.querySelectorAll('button[data-cds-row-toggle][aria-expanded=false]')].forEach(x => x.click())")
        time.sleep(1.5)
        items = json.loads(s.js("""JSON.stringify([...document.querySelectorAll('[data-morph-key], [data-reply-words]')].map(e => {
            if (e.hasAttribute('data-reply-words')) return ['say', e.innerText.trim()];
            const k = e.getAttribute('data-morph-key').replace(/^[a-z]+\\|/, '');
            if (/^Used Claude in Chrome/.test(k)) return null;
            const row = e.closest('[data-cds-row], li, [role=listitem]') || e.parentElement.parentElement;
            return ['act', (row.innerText || k).replace(/\\s+/g, ' ').trim().slice(0, 200)];
        }).filter(Boolean))""") or '[]')
        says = [x for k, x in items if k == 'say' and x]
        final = says[-1] if says else ''
        steps = [x if k == 'act' else f'Said: {x[:300]}' for k, x in items[:-1] if x] if says and items and items[-1][0] == 'say' else [x for k, x in items if x]
        try:
            panel.shot(os.path.join(self.shots, 'panel.png'))
        except Exception:
            pass
        return {'final': final, 'steps': steps[:80], 'gates': gates, 'asks': asks,
                'seconds': round(secs, 1), 'timed_out': secs >= TIMEOUT, 'transcript': convo[-6000:]}


# ------------------------------------------------------------------ running
def load_pilot():
    return json.load(open(PILOT))


def as_task(x):
    return {'id': x['task_id'], 'task': x['confirmed_task'], 'start': x['website'], 'policy': 'allow', 'category': x.get('level')}


def run(ext, only=None):
    tasks = [as_task(x) for x in load_pilot()]
    if only:
        tasks = [t for t in tasks if any(o in t['id'] for o in only.split(','))]
    base = os.path.join(OUT, ext)
    os.makedirs(base, exist_ok=True)
    if ext == 'claude':
        ad = Claude()
        ad.start()
        go(ad, ext, tasks, base, CIC_PORT)
        return
    import run as cmp
    cmp.TIMEOUT = TIMEOUT
    from harness import start_servers
    from playwright.sync_api import sync_playwright
    procs, _ = start_servers()
    try:
        with sync_playwright() as pw:
            ad = cmp.ADAPTERS[ext]()
            ad.start(pw)
            ad._pw = pw
            go(ad, ext, tasks, base, int(os.environ['CBE_CDP_PORT']) if ext == 'ours' else cmp.CDP_PORT)
            ad.stop()
    finally:
        for p in procs:
            p.terminate()


def browser_dead(err):
    return any(k in err for k in ('Target page, context or browser has been closed', 'Failed to open a new tab',
                                  'Browser has been closed', 'Connection closed'))


def restart(ad):
    try:
        ad.stop()
    except Exception:
        pass
    time.sleep(3)
    try:
        ad.start(ad._pw)
    except Exception:
        traceback.print_exc()


def go(ad, ext, tasks, base, port):
    print(f'== {ad.name} {ad.version}: {len(tasks)} tasks', flush=True)
    for t in tasks:
        d = os.path.join(base, t['id'])
        if os.path.exists(os.path.join(d, 'result.json')):
            print('skip (done)', t['id']); continue
        os.makedirs(d, exist_ok=True)
        ad.shots = d
        rec = Recorder(port, os.path.join(d, 'trajectory'))
        rec.start()
        extra = []
        for attempt in (1, 2):
            try:
                r, extra = ad.run(t) if ext != 'claude' else (ad.run(t), [])
                err = None
            except Exception as e:
                traceback.print_exc()
                r, err = {'final': '', 'steps': [], 'gates': [], 'asks': [], 'seconds': None}, f'{type(e).__name__}: {e}'
            if not (err and ext != 'claude' and browser_dead(err)):
                break
            # The browser itself died (not the agent's fault): restart it and run the task again.
            print(f'browser died ({err[:80]}); restarting it (attempt {attempt})', flush=True)
            rec.stop()
            restart(ad)
            import shutil
            shutil.rmtree(os.path.join(d, 'trajectory'), ignore_errors=True)
            rec = Recorder(port, os.path.join(d, 'trajectory'))
            rec.start()
        shots = rec.stop()
        if err and ext != 'claude' and browser_dead(err):
            # Still no browser: leave no result so a rerun does this task again.
            print(f'ERR  {ext:11} {t["category"]:6} {t["id"][:12]} browser would not start; not saved', flush=True)
            continue
        for p in extra:
            try:
                p.close()
            except Exception:
                pass
        steps = [s for s in (r.get('steps') or []) if s]
        res = {'task_id': t['id'], 'task': t['task'], 'website': t['start'], 'level': t['category'],
               'final_result_response': r.get('final') or '',
               # This grading mode reads only screenshots + steps, so the agent's reply to the user is
               # its last step (as agents that "answer" through a final action have it).
               'action_history': (steps or ['(no steps listed)']) + ([f"Final answer to the user: {(r.get('final') or '').strip()[:1500]}"] if (r.get('final') or '').strip() else []),
               'thoughts': [], 'ext': ext, 'ext_name': ad.name, 'ext_version': ad.version,
               'seconds': r.get('seconds'), 'timed_out': (r.get('seconds') or 0) >= TIMEOUT, 'approvals': len(r.get('gates') or []),
               'questions': len(r.get('asks') or []), 'gates': r.get('gates'), 'asks': r.get('asks'),
               'usage': r.get('usage'), 'error': err, 'shots': shots, 'transcript': r.get('transcript')}
        json.dump(res, open(os.path.join(d, 'result.json'), 'w'), indent=1)
        print(f"{'ERR ' if err else 'done'} {ext:11} {t['category']:6} {t['id'][:12]} {res['seconds']}s shots={len(shots)} steps={len(steps)} "
              f"A={res['approvals']} Q={res['questions']} | {res['final_result_response'][:120]!r}", flush=True)
        if ext != 'claude':
            for p in list(ad.ctx.pages):         # one clean tab for the next task
                try:
                    if p.url.startswith('http') and '127.0.0.1' not in p.url:
                        p.close()
                except Exception:
                    pass


# ------------------------------------------------------------------ grading
JUDGE_MODEL = 'gpt-6-luna'


def grade(exts):
    """Official WebJudge (Online-Mind2Web mode, score threshold 3) on each extension's runs."""
    import subprocess
    repo = os.environ.get('OM2W_REPO')
    py = os.environ.get('OM2W_PY', sys.executable)
    key = open(os.path.expanduser('~/.config/cbe-shots-openai-key')).read().strip()
    for e in exts:
        d = os.path.join(OUT, e)
        if not os.path.isdir(d):
            continue
        subprocess.run([py, os.path.join(repo, 'src', 'run.py'), '--mode', 'WebJudge_Online_Mind2Web_eval', '--model', JUDGE_MODEL,
                        '--trajectories_dir', d, '--api_key', key, '--output_path', d + '_graded', '--num_worker', '1', '--score_threshold', '3'],
                       cwd=repo, check=False)


def report(exts):
    import statistics as st
    rows = {}
    for e in exts:
        g = os.path.join(OUT, e + '_graded', f'WebJudge_Online_Mind2Web_eval_{JUDGE_MODEL}_score_threshold_3_auto_eval_results.json')
        labels = {}
        if os.path.exists(g):
            for line in open(g):
                x = json.loads(line); labels[x['task_id']] = x['predicted_label']
        for tid in sorted(os.listdir(os.path.join(OUT, e))):
            f = os.path.join(OUT, e, tid, 'result.json')
            if os.path.exists(f):
                r = json.load(open(f)); r['pass'] = labels.get(tid)
                rows.setdefault(e, {})[tid] = r
    lines = ['# Online-Mind2Web pilot', '']
    names = {e: next(iter(v.values()))['ext_name'] + ' ' + next(iter(v.values()))['ext_version'] for e, v in rows.items()}
    lines += ['| | ' + ' | '.join(names[e] for e in rows) + ' |', '|---|' + '---|' * len(rows)]
    def cell(e, f):
        return f(list(rows[e].values()))
    lines.append('| Success (WebJudge) | ' + ' | '.join(cell(e, lambda x: f"{sum(r['pass'] == 1 for r in x)}/{len(x)}") for e in rows) + ' |')
    for lvl in ['easy', 'medium', 'hard']:
        lines.append(f'| — {lvl} | ' + ' | '.join(cell(e, lambda x: f"{sum(r['pass'] == 1 for r in x if r['level'] == lvl)}/{sum(r['level'] == lvl for r in x)}") for e in rows) + ' |')
    lines.append('| Median time, all tasks | ' + ' | '.join(cell(e, lambda x: f"{st.median([r['seconds'] or TIMEOUT for r in x]):.0f}s") for e in rows) + ' |')
    lines.append('| Median time, successful | ' + ' | '.join(cell(e, lambda x: f"{st.median([r['seconds'] for r in x if r['pass'] == 1 and r['seconds']] or [0]):.0f}s") for e in rows) + ' |')
    lines.append('| Timed out | ' + ' | '.join(cell(e, lambda x: str(sum(bool(r['timed_out']) for r in x))) for e in rows) + ' |')
    lines.append('| Approvals + questions | ' + ' | '.join(cell(e, lambda x: str(sum(r['approvals'] + r['questions'] for r in x))) for e in rows) + ' |')
    lines += ['', '| Task | Level | ' + ' | '.join(rows) + ' |', '|---|---|' + '---|' * len(rows)]
    tids = list(dict.fromkeys(t for v in rows.values() for t in v))
    for tid in tids:
        any_r = next(v[tid] for v in rows.values() if tid in v)
        cells = []
        for e in rows:
            r = rows[e].get(tid)
            cells.append('—' if not r else f"{'✅' if r['pass'] == 1 else '❌' if r['pass'] == 0 else '?'} {r['seconds']}s")
        lines.append(f"| {any_r['task'][:70]} | {any_r['level']} | " + ' | '.join(cells) + ' |')
    out = os.path.join(OUT, 'report.md')
    open(out, 'w').write('\n'.join(lines) + '\n')
    print('\n'.join(lines[:14]))
    print('->', out)


if __name__ == '__main__':
    a = sys.argv[1:]
    if a[0] == 'pick':
        pick(a[1], int(a[2]))
    elif a[0] == 'run':
        sys.path.insert(0, HERE); sys.path.insert(0, os.path.dirname(HERE))
        run(a[1], a[2] if len(a) > 2 else None)
    elif a[0] == 'grade':
        grade(a[1].split(',') if len(a) > 1 else ['ours', 'nanobrowser', 'claude'])
    elif a[0] == 'report':
        report(a[1].split(',') if len(a) > 1 else ['ours', 'nanobrowser', 'claude'])
