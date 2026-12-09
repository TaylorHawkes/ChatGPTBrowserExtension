#!/usr/bin/env python3
"""Screenshots of each UI against the mock, for a visual check."""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_functional as tf
from harness import build_test_extension, start_servers, launch, MOCK, PAGES, WORK
from playwright.sync_api import sync_playwright
T = tf.T
OUT = os.path.join(WORK, 'screens'); os.makedirs(OUT, exist_ok=True)
procs, _ = start_servers(); ext = build_test_extension()
with sync_playwright() as pw:
    T.ctx, T.sw, T.ext = launch(pw, ext, profile=os.path.join(WORK, 'pscreens'))
    T.sweval("base => chrome.storage.local.set({dev: {authBase: base, apiBase: base + '/v1'}})", MOCK); time.sleep(1)
    p = T.ctx.new_page(); p.goto(T.url('signin.html')); p.screenshot(path=f'{OUT}/1-signin.png')
    panel = T.ctx.new_page(); panel.set_viewport_size({'width': 400, 'height': 760}); panel.goto(T.url('sidepanel.html?tab=1')); time.sleep(.5); panel.screenshot(path=f'{OUT}/2-panel-signedout.png')
    g = T.ctx.new_page(); g.goto('https://www.google.com/search?q=how+do+magnets+work'); g.wait_for_selector('.cbe-panel .cbe-signin'); g.screenshot(path=f'{OUT}/3-google-signedout.png')
    tf.sign_in()
    g.wait_for_selector('.cbe-panel .cbe-actions', timeout=15000); g.screenshot(path=f'{OUT}/4-google-answer.png')
    page, panel, tid = T.panel_for(PAGES + '/form.html'); panel.set_viewport_size({'width': 400, 'height': 760})
    tf.ask(panel, 'fill first="Jane" last="Doe" email="jane@example.com" country="Canada"')
    panel.screenshot(path=f'{OUT}/5-panel-actions.png')
    panel.click('.actions-card >> text=Apply selected'); time.sleep(.5); page.bring_to_front(); page.screenshot(path=f'{OUT}/6-form-filled.png')
    page, panel, tid = T.panel_for(PAGES + '/article.html'); panel.set_viewport_size({'width': 400, 'height': 760})
    panel.click('.qp >> text=Summarize'); tf.wait_answer(panel); panel.screenshot(path=f'{OUT}/7-panel-chat.png')
    e = T.ctx.new_page(); e.goto(PAGES + '/editor.html'); time.sleep(1.5)
    e.evaluate("""() => { const t = document.getElementById('ta'); t.focus(); t.setSelectionRange(0, t.value.length); document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true})); }""")
    e.wait_for_selector('cbe-writer .bubble:not([hidden])'); e.screenshot(path=f'{OUT}/8-writer-bubble.png')
    e.click('cbe-writer .bubble'); time.sleep(.3); e.screenshot(path=f'{OUT}/9-writer-menu.png')
    e.click('cbe-writer .item >> text=Fix spelling & grammar'); e.wait_for_selector('cbe-writer .bar button.primary'); e.screenshot(path=f'{OUT}/10-writer-result.png')
    o = T.ctx.new_page(); o.goto(T.url('options.html')); time.sleep(1); o.screenshot(path=f'{OUT}/11-options.png', full_page=True)
    T.ctx.close()
procs[0].terminate()
print(OUT)
