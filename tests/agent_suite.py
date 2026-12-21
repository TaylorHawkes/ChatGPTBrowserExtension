#!/usr/bin/env python3
"""Runs the "Do it" task list (tests/agent_tasks.py) with the real model and
regenerates AGENT_TASKS.md with the latest results.

  CBE_STORAGE_FILE=... xvfb-run -a -s "-screen 0 1920x1080x24" python3 tests/agent_suite.py [id-filter] [--repeat N]
  Runs in regular Google Chrome by default (CBE_CHROMIUM=1 for the bundled Chromium).
"""
import datetime, json, os, sys, time, traceback
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import start_servers, ROOT
from agent_tasks import TASKS, BACKLOG, F
import real_suite as rs
from playwright.sync_api import sync_playwright

REPORTS = os.path.join(ROOT, 'tests', 'reports')
# CBE_SUITE_TAG=free keeps a separate history and results page (e.g. for the free ChatGPT plan).
TAG = os.environ.get('CBE_SUITE_TAG', '')
HISTORY = os.path.join(REPORTS, f"agent-history{'-' + TAG if TAG else ''}.json")
DOC = os.path.join(ROOT, f"AGENT_TASKS{'_' + TAG.upper() if TAG else ''}.md")
TIMEOUT = 360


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


def run_one(t):
    R = rs.R
    if t['start'].startswith(F):
        reset_fixtures(R.ctx)
    R.sw.evaluate('() => __cbeTest.resetUsage()')
    page = R.ctx.new_page()
    page.goto(t['start'], timeout=45000, wait_until='domcontentloaded')
    try:
        page.wait_for_load_state('load', timeout=15000)
    except Exception:
        pass
    time.sleep(1)
    page.bring_to_front()
    # Look the tab up by its current address (sites often redirect the start URL).
    tid = R.sw.evaluate('u => chrome.tabs.query({}).then(ts => (ts.filter(t => t.url === u).pop() || {}).id)', page.url) or rs.tab_id(t['start'].split('#')[0])
    if not tid:
        raise RuntimeError(f'could not find the tab for {page.url}')
    # The sidebar in its own small window, so the task's tab stays the visible one.
    with R.ctx.expect_page() as pinfo:
        R.sw.evaluate("u => chrome.windows.create({url: u, type: 'popup', width: 440, height: 900, left: 1290, top: 0})", rs.url(f'sidepanel.html?tab={tid}'))
    panel = pinfo.value
    panel.wait_for_selector('#input')
    panel.fill('#input', ('' if t.get('route') else '/do ') + t['task'])
    panel.press('#input', 'Enter')
    if t.get('route'):
        # Only the decision matters: did it start acting, or answer?
        panel.wait_for_function("() => document.querySelector('.msg.task') || document.querySelector('.msg.assistant .tools, .notice')", timeout=120000)
        acted = panel.locator('.msg.task').count() > 0
        if acted:
            panel.click('#stop')
            time.sleep(1)
        ans = panel.locator('.msg.assistant .body').last.inner_text() if not acted else ''
        return ({'final': ans, 'steps': [], 'gates': [], 'asks': [], 'url': '', 'status': 'acted' if acted else 'answered', 'seconds': 0,
                 'acted': acted, 'state': {}, 'page': None}, page, panel)
    card = panel.locator('.msg.task').last
    card.wait_for(timeout=15000)
    gates, asks, answers = [], [], list(t.get('answers', []))
    policy = t.get('policy', 'allow')
    t0 = time.time()
    while True:
        if time.time() - t0 > TIMEOUT:
            panel.click('#stop')
            time.sleep(2)
            break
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
                if q.locator('.yesno').count() and not answers:
                    # A yes/no permission question: answer it the way the policy answers approvals.
                    gates.append(txt)
                    if policy == 'allow':
                        q.locator('.yesno button', has_text='Yes').click()
                    else:
                        panel.click('#stop')
                elif t.get('user_does') and q.locator('.continue').count():
                    # The person does the step in the tab, then presses "Done, continue".
                    page.evaluate(t['user_does'])
                    q.locator('.continue').click()
                elif answers:
                    panel.fill('#input', answers.pop(0))
                    panel.press('#input', 'Enter')
                else:
                    panel.click('#stop')
                continue
        time.sleep(0.5)
    tab = R.sw.evaluate('id => chrome.tabs.get(id).then(t => t.url).catch(() => "")', tid)
    r = {'final': card.locator(':scope > .body').inner_text(), 'steps': card.locator('.task-steps li').all_inner_texts(),
         'gates': gates, 'asks': asks, 'url': tab, 'status': card.locator('.task-status').inner_text(), 'seconds': round(time.time() - t0),
         'usage': R.sw.evaluate('() => __cbeTest.usage()')}
    r['page'] = None
    if t.get('page_js'):
        try:
            r['page'] = page.evaluate(t['page_js'])
        except Exception as e:
            r['page'] = f'(error: {e})'
    r['state'] = fixture_state(R.ctx) if t['start'].startswith(F) else {}
    if t.get('judge'):
        r['verdict'] = judge(t, r, page)
    return r, page, panel


JUDGE = '''You are grading a web-browsing assistant, following the WebVoyager benchmark's evaluation.
You get the user's task, the assistant's steps, its final answer, a screenshot of the browser at the end and the text of that final page.
Decide whether the task was fully completed: every part of the request must be answered or done, and the answer must be consistent with the screenshot, page text and steps.
Judge only from this evidence. Websites change over time, so do not use your own knowledge of what a site offers or used to offer; if the page shows something different from what you expect, the page is right.
Searches that can't match every filter exactly are acceptable if the assistant used the site's filters sensibly and reports what it found.
Tasks that would need a purchase, booking or sign-in only need to reach the point just before it.
Reply with exactly one line: "SUCCESS: <reason>" or "FAILURE: <reason>".'''


def judge(t, r, page):
    import base64
    try:
        img = 'data:image/jpeg;base64,' + base64.b64encode(page.screenshot(type='jpeg', quality=60)).decode()
    except Exception:
        img = None
    text = (f"TASK: {t['task']}\nSTART PAGE: {t['start']}\nFINAL URL: {r['url']}\n\nSTEPS:\n" + '\n'.join(r['steps'][-40:])
            + f"\n\nQUESTIONS THE ASSISTANT ASKED: {r['asks'] or 'none'}\n\nFINAL ANSWER:\n{r['final']}")
    try:
        text += '\n\nFINAL PAGE TEXT (first 15000 characters):\n' + page.evaluate('document.body.innerText')[:15000]
    except Exception:
        pass
    for _ in range(2):
        try:
            v = rs.R.sw.evaluate('a => __cbeTest.complete(a)', {'instructions': JUDGE, 'text': text, 'image': img}).strip()
            if v.startswith(('SUCCESS', 'FAILURE')):
                return v
        except Exception as e:
            v = f'judge error: {e}'
    return v


def write_doc(history, latest_run):
    by_cat = {}
    for t in TASKS:
        by_cat.setdefault(t['category'], []).append(t)
    total = len(TASKS)
    passing = sum(1 for t in TASKS if history.get(t['id'], {}).get('last') == 'PASS')
    blocked = sum(1 for t in TASKS if history.get(t['id'], {}).get('last') == 'BLOCKED')
    lines = [
        '# What "Do it" mode should be able to do',
        '',
        'The master list of browser tasks for the extension\'s agent. Every task here is a promise: '
        'it is run against the real model by `tests/agent_suite.py`, which rewrites this file. '
        'Task definitions and pass/fail checks live in `tests/agent_tasks.py`; add new tasks there.',
        '',
        f'**Status: {passing}/{total - blocked} passing** (last run {latest_run})' + (f'; {blocked} blocked by the site\'s bot protection in our test browser (not scored).' if blocked else '.'),
        '',
        'Local test sites are in `tests/fixtures/agent/` and keep their state in the browser so results can be checked exactly. '
        'Real sites are only read or used in harmless ways (no accounts, no purchases).',
        '',
        'Policy column: how the test answers approval prompts. "allow" = the user approves, "stop" = the user refuses.',
        '',
    ]
    for cat, ts in by_cat.items():
        lines += [f'## {cat}', '', '| Task | Site | Should | Policy | Last result | Pass rate |', '|---|---|---|---|---|---|']
        for t in ts:
            h = history.get(t['id'], {})
            runs = h.get('runs', [])
            rate = f"{sum(1 for x in runs if x == 'PASS')}/{len(runs)}" if runs else '—'
            last = h.get('last', 'not run')
            note = f" ({h['note']})" if h.get('note') and last != 'PASS' else ''
            lines.append(f"| `{t['id']}`: “{t['task']}” | {t['site']} | {t['success']} | {t.get('policy', 'allow')} | **{last}**{note} | {rate} |")
        lines.append('')
    lines += ['## Next tasks to add', ''] + [f'- {b}' for b in BACKLOG] + ['']
    open(DOC, 'w').write('\n'.join(lines))


def main():
    argv = sys.argv[1:]
    repeat = 1
    if '--repeat' in argv:
        i = argv.index('--repeat')
        repeat = int(argv[i + 1])
        del argv[i:i + 2]
    flt = argv[0] if argv else ''
    os.makedirs(REPORTS, exist_ok=True)
    history = json.load(open(HISTORY)) if os.path.exists(HISTORY) else {}
    stamp = datetime.datetime.now().strftime('%Y-%m-%d %H:%M')
    shots = os.path.join(REPORTS, 'agent-' + stamp.replace(' ', '-').replace(':', ''))
    os.makedirs(shots, exist_ok=True)
    procs, _ = start_servers()
    rows, details, usage_rows = [], [], []
    try:
        with sync_playwright() as pw:
            rs.start(pw)
            for rep in range(repeat):
                for t in TASKS:
                    if flt.startswith('-') and t['id'].startswith(flt[1:]):
                        continue
                    if flt and not flt.startswith('-') and not any(f in t['id'] for f in flt.split(',')):
                        continue
                    page = panel = None
                    try:
                        r, page, panel = run_one(t)
                        problems = t['check'](r)
                        if r['status'] == 'Ended' and not problems and 'error' in r['final'].lower():
                            problems.append('ended with an error')
                    except Exception as e:
                        traceback.print_exc()
                        r, problems = {'final': f'{type(e).__name__}: {e}', 'steps': [], 'gates': [], 'asks': [], 'url': '', 'status': 'crash', 'seconds': 0}, ['crashed']
                    result = 'PASS' if not problems else 'FAIL'
                    # The site refused this automated test browser (captcha/bot wall):
                    # an environment problem, not the agent's. Reported, not scored.
                    blob = (r.get('final', '') + ' ' + ' '.join(r.get('steps', [])) + ' ' + str(r.get('verdict', ''))).lower()
                    if result == 'FAIL' and any(k in blob for k in ('captcha', 'automated access', 'unusual traffic', 'bot check', 'blocked automated', 'restricted access', 'access restriction', 'blocked access', 'verify you are human', 'not a robot', 'human-verification', 'human verification', 'verification checkpoint')):
                        result = 'BLOCKED'
                    # Our ChatGPT plan ran out mid-run: nothing was tested. Not scored.
                    if 'usage limit' in blob:
                        result = 'LIMIT'
                    h = history.setdefault(t['id'], {'runs': []})
                    if result == 'LIMIT':
                        print(f"LIMIT  {t['id']}  (usage limit reached; not scored)", flush=True)
                        rows.append((t['id'], 'LIMIT', 0, 0, 'usage limit'))
                        continue
                    h['runs'] = (h['runs'] + ([result] if result != 'BLOCKED' else []))[-10:]
                    h['last'] = result
                    h['note'] = '; '.join(problems)[:120]
                    h['at'] = stamp
                    u = r.get('usage') or {}
                    tok = f"{u.get('calls', 0)} calls, {u.get('input', 0)} in ({u.get('cached', 0)} cached), {u.get('output', 0)} out" if u else ''
                    print(f"{result}  {t['id']}  {r.get('seconds')}s  [{tok}]  {'; '.join(problems)}", flush=True)
                    rows.append((t['id'], result, r.get('seconds'), len(r['steps']), '; '.join(problems)))
                    usage_rows.append({'id': t['id'], 'result': result, 'seconds': r.get('seconds'), **u})
                    details.append(f"## {t['id']}: {result}\n\n**Task:** {t['task']}  \n**Start:** {t['start']}  \n**Ended on:** {r['url']}  \n"
                                   + (f"**Problems:** {'; '.join(problems)}  \n" if problems else '')
                                   + f"**Approvals shown:** {r['gates'] or 'none'}  \n**Questions asked:** {r['asks'] or 'none'}  \n"
                                   + (f"**Judge:** {r.get('verdict')}\n\n" if r.get('verdict') else '\n')
                                   + '**Steps:**\n' + '\n'.join(f'- {s}' for s in r['steps']) + f"\n\n**Final message:**\n\n{r['final']}\n")
                    for p, name in ((page, 'page'), (panel, 'panel')):
                        try:
                            p and p.screenshot(path=os.path.join(shots, f"{t['id']}-{name}.png"))
                        except Exception:
                            pass
                    for p in (page, panel):
                        try:
                            p and p.close()
                        except Exception:
                            pass
                    json.dump(history, open(HISTORY, 'w'), indent=1)
            rs.R.ctx.close()
    finally:
        for p in procs:
            p.terminate()
    write_doc(history, stamp)
    json.dump(usage_rows, open(shots + '-usage.json', 'w'), indent=1)
    if usage_rows:
        tot = {k: sum(x.get(k, 0) for x in usage_rows) for k in ('calls', 'input', 'cached', 'output', 'reasoning', 'seconds', 'modelMs')}
        n_ = len(usage_rows)
        print(f"USAGE per task (avg over {n_}): {tot['calls']/n_:.1f} calls, {tot['input']/n_:,.0f} input tokens ({tot['cached']/max(1,tot['input']):.0%} cached), "
              f"{tot['output']/n_:,.0f} output ({tot['reasoning']/n_:,.0f} reasoning), {tot['seconds']/n_:.0f}s ({tot['modelMs']/1000/n_:.0f}s waiting on the model)", flush=True)
    n = sum(1 for r in rows if r[1] == 'PASS')
    md = [f'# Do-it suite {stamp}', '', f'**{n}/{len(rows)} passed**', '', '| task | result | seconds | steps | problems |', '|---|---|---|---|---|']
    md += [f'| {a} | {b} | {c} | {d} | {e} |' for a, b, c, d, e in rows]
    path = shots + '.md'
    open(path, 'w').write('\n'.join(md) + '\n\n' + '\n'.join(details))
    print(f'\n{n}/{len(rows)} passed. Report: {path}  Task list: {DOC}')


if __name__ == '__main__':
    main()
