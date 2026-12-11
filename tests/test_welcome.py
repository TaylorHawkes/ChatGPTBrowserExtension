#!/usr/bin/env python3
"""Install-flow checks for the hosted welcome page (separate fresh installs).
  xvfb-run -a python3 tests/test_welcome.py
1. Site up: install -> https://chatgptbrowserextension.com/welcome/ -> same tab becomes signin.html?welcome=1, fast, one tab.
2. Site down: install -> after ~8 s the tab still ends on the sign-in page.
3. Only the welcome page may ask: another page on our domain gets ok:false and no tab changes.
4. Other sites can't message the extension at all (no chrome.runtime.sendMessage to it)."""
import os, sys, tempfile, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import build_test_extension, start_servers, HTTPS_PORT, PAGES
from playwright.sync_api import sync_playwright

def launch(pw, ext, site_port):
    prof = tempfile.mkdtemp(prefix='cbe-welcome-')
    ctx = pw.chromium.launch_persistent_context(prof, headless=False, args=[
        f'--disable-extensions-except={ext}', f'--load-extension={ext}', '--no-first-run', '--ignore-certificate-errors',
        f'--host-resolver-rules=MAP chatgptbrowserextension.com 127.0.0.1:{site_port}, MAP other.example 127.0.0.1:{HTTPS_PORT}'])
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker', timeout=15000)
    return ctx, sw, sw.url.split('/')[2]

def wait_signin(ctx, sw, limit):
    # Read the tabs from the extension itself (Playwright can miss tabs an extension opens at startup).
    t0 = time.time(); seen = set()
    while time.time() - t0 < limit:
        urls = [u for u in sw.evaluate("() => chrome.tabs.query({}).then(t => t.map(x => x.url || x.pendingUrl || ''))") if u]
        urls += [p.url for p in ctx.pages if p.url and p.url != 'about:blank']
        seen.update(u.split('?')[0] for u in urls if u)
        if any('signin.html?welcome=1' in u for u in urls): return time.time() - t0, seen, urls
        time.sleep(0.1)
    return None, seen, urls

ok = True
def check(name, cond, info=''):
    global ok; ok &= bool(cond); print(('PASS ' if cond else 'FAIL ') + name, info)

procs, servers = start_servers(); ext = build_test_extension()
try:
    with sync_playwright() as pw:
        t0 = time.time(); ctx, sw, eid = launch(pw, ext, HTTPS_PORT)
        dt, seen, urls = wait_signin(ctx, sw, 12)
        check('site up: lands on sign-in', dt is not None, f'{time.time()-t0:.1f}s after launch')
        check('site up: went through the welcome page', any('chatgptbrowserextension.com/welcome' in u for u in seen), sorted(seen))
        check('site up: handed off before the 8 s fallback', dt is not None and time.time() - t0 < 7.5)
        check('site up: no leftover welcome tab', not any('chatgptbrowserextension.com/welcome' in u for u in urls), urls)
        # 3. another page on our domain can't trigger it
        pg = ctx.new_page(); pg.goto('https://chatgptbrowserextension.com/robots.txt')
        r = pg.evaluate("id => new Promise(res => chrome.runtime.sendMessage(id, {type:'welcome-continue'}, r => res(r || chrome.runtime.lastError?.message)))", eid)
        check('other page on our domain is refused', isinstance(r, dict) and r.get('ok') is False and pg.url.endswith('robots.txt'), r)
        # 4. other sites have no channel to the extension
        pg.goto('https://other.example/')
        r = pg.evaluate("id => { try { return typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage ? 'no channel' : 'has channel' } catch(e) { return 'no channel' } }", eid)
        check('other sites cannot message the extension', r == 'no channel', r)
        # the welcome page shows manual steps when opened without the extension's answer (e.g. a bad id)
        pg.goto('https://chatgptbrowserextension.com/welcome/?x=' + 'a' * 32); pg.wait_for_timeout(2500)
        check('welcome page falls back to manual steps', pg.locator('#manual').is_visible())
        ctx.close()
        # 2. site down
        t0 = time.time(); ctx, sw, eid = launch(pw, ext, 9)   # port 9: nothing listens
        dt, seen, urls = wait_signin(ctx, sw, 15)
        check('site down: still lands on sign-in', dt is not None, f'{time.time()-t0:.1f}s after launch')
        ctx.close()
finally:
    for p in procs: p.terminate()
    for s in servers: s.shutdown()
print('ALL PASS' if ok else 'SOME FAILED'); sys.exit(0 if ok else 1)
