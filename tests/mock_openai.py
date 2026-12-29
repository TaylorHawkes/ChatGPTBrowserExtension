#!/usr/bin/env python3
"""Local stand-in for OpenAI's sign-in (auth.openai.com) and Responses API, for
automated tests of the extension. Deterministic replies; every request is
logged at GET /__log so tests can check exactly what the extension sent.

  python3 tests/mock_openai.py [port]      (default 8765)
"""
import base64, json, re, sys, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cryptography.hazmat.primitives.asymmetric import rsa, padding
from cryptography.hazmat.primitives import hashes

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
BASE = f'http://127.0.0.1:{PORT}'
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = 'mock-key-1'
LOG = []
STATE = {'codes': {}, 'refresh': {}, 'mode': 'normal', 'deny': False, 'token_ttl': 3600, 'models': ['mock-fast-mini', 'mock-smart']}
LOCK = threading.Lock()


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def jwt(claims):
    head = b64u(json.dumps({'alg': 'RS256', 'kid': KID, 'typ': 'JWT'}).encode())
    body = b64u(json.dumps(claims).encode())
    sig = KEY.sign(f'{head}.{body}'.encode(), padding.PKCS1v15(), hashes.SHA256())
    return f'{head}.{body}.{b64u(sig)}'


def jwks():
    n = KEY.public_key().public_numbers()
    to_b = lambda i: i.to_bytes((i.bit_length() + 7) // 8, 'big')
    return {'keys': [{'kty': 'RSA', 'kid': KID, 'alg': 'RS256', 'use': 'sig', 'n': b64u(to_b(n.n)), 'e': b64u(to_b(n.e))}]}


def text_of(inp):
    """Flatten a Responses API input array to (last user text, all text)."""
    parts, last_user = [], ''
    for item in inp or []:
        for c in item.get('content') or []:
            if 'text' not in c:
                continue
            t = c['text']
            parts.append(t)
            if item.get('role') == 'user':
                last_user = t
    return last_user, '\n'.join(parts)


def fields_from(instr):
    out = []
    m = re.search(r'Form fields \(ref \| type \| label \| current value \| options\):\n(.*?)(\n\n|\nTables:|$)', instr, re.S)
    if not m:
        return out
    for line in m.group(1).strip().split('\n'):
        p = [x.strip() for x in line.split('|')]
        if len(p) >= 3:
            out.append({'ref': p[0], 'type': p[1], 'label': p[2].lower(), 'options': p[4].split(' / ') if len(p) > 4 else []})
    return out


def legacy_view(turns):
    """The agent now sends the task as a conversation. Rebuild the old one-message view
    (TASK, DONE SO FAR, CURRENT PAGE) so the scripted replies below keep working."""
    texts = [''.join(c.get('text', '') for c in t.get('content') or []) for t in turns]
    task = re.search(r'TASK: .*', texts[0]).group(0) if texts else 'TASK: ?'
    done = []
    for t in texts:
        head = t.split('CURRENT PAGE')[0]
        if 'RESULTS:' in head:
            done.append(head.split('RESULTS:', 1)[1].strip())
    page = 'CURRENT PAGE' + texts[-1].split('CURRENT PAGE', 1)[1] if texts and 'CURRENT PAGE' in texts[-1] else ''
    return task + '\nDONE SO FAR:\n' + '\n'.join(done) + '\n\n' + page


def agent_reply(user, has_image):
    task = re.search(r'TASK: (.*)', user).group(1)
    url = re.search(r'URL: (.*)', user).group(1)
    els = [(m.group(1), m.group(2), m.group(3)) for m in re.finditer(r'\[(\d+)\] (\S+) "([^"]*)"', user)]
    find = lambda label, kind=None: next((i for i, k, l in els if label.lower() in l.lower() and (not kind or k.startswith(kind))), None)
    done = lambda msg: json.dumps({'thought': 'Finished.', 'actions': [], 'status': 'done', 'message': msg})
    act = lambda thought, actions, status='continue', message='', choices=None: json.dumps({'thought': thought, 'actions': actions, 'status': status, 'message': message, **({'choices': choices} if choices else {})})
    history = user.split('DONE SO FAR:')[1].split('CURRENT PAGE')[0]
    if 'MOCK_BADJSON' in task:
        return 'Sure! I will click things now.' if "wasn't valid JSON" not in history else done(f'recovered (image={has_image})')
    if 'MOCK_TWOJSON' in task:   # two replies stuck together: use the first
        return done('first one') + done('second one')
    m = re.search(r'MOCK_DATE\[(.+?)\]', task)
    if m:
        if 'Typed' in history or 'FAILED' in history:
            return done('Date entered.')
        return act('Entering the date.', [{'type': 'type', 'id': find('Date'), 'text': m.group(1)}])
    m = re.search(r'MOCK_CLICK_(\w+)', task)
    if m:   # click one button once, then finish (codes, so the task text doesn't name the button)
        label = {'SV': 'Save changes', 'DA': 'Delete account', 'PO': 'Place order', 'SR': 'Search', 'PR': 'See pricing'}[m.group(1)]
        if 'Clicked' in history or 'SKIPPED' in history:
            return done('Clicked it.')
        return act('Clicking.', [{'type': 'click', 'id': find(label)}])
    m = re.search(r'MOCK_SEND\[(.+?)\]', task)
    if m:   # write a message, then press Send
        if 'Clicked' in history or 'SKIPPED' in history:
            return done('Sent.')
        if 'Typed' in history:
            return act('Sending.', [{'type': 'click', 'id': find('Send')}])
        return act('Writing it.', [{'type': 'type', 'id': find('Message'), 'text': m.group(1)}])
    if 'MOCK_PROSE' in task:
        return 'Which color would you like, red or blue?' if 'User answered' not in history else done('Got it: ' + re.search(r'User answered: (.*)', history).group(1))
    if 'MOCK_SHOP' in task:
        if 'Added Organic T-shirt' in user:
            return done('Added the Organic T-shirt (Blue, M) to your cart.')
        if 'shop.html' in url:
            return act('Opening the cheapest blue tee.', [{'type': 'click', 'id': find('Organic T-shirt – Blue')}])
        if 'product.html' in url:
            return act('Choosing size M and adding to cart.', [{'type': 'select', 'id': find('Size', 'select'), 'option': 'M'}, {'type': 'type', 'id': find('Quantity'), 'text': '2'}, {'type': 'click', 'id': find('Add to cart')}])
    if 'MOCK_CHOICES' in task:   # one question with options, then one that needs typing
        answers = re.findall(r'User answered: (.*)', history)
        if not answers:
            return act('Need a size.', [], 'ask', 'Which size should I pick?', ['Small', 'Medium', 'Large'])
        if len(answers) == 1:
            return act('Need a place.', [], 'ask', 'No order yet. What ZIP code should I search in?')
        return done(f'Got {answers[0]} near {answers[1]}')
    if 'MOCK_ASK' in task:
        m = re.search(r'User answered: (.*)', history)
        return done(f'You said: {m.group(1)}') if m else act('Need info.', [], 'ask', 'Which size do you want?')
    if 'MOCK_SAVEASK' in task:   # fills in, then asks in chat before an ordinary Save (what the annotator saw)
        if 'Clicked' in history or 'SKIPPED' in history:
            return done('Saved.')
        if 'turned on "Just do it"' in history or 'User answered' in history:
            return act('Saving.', [{'type': 'click', 'id': find('Save changes'), 'risky': True}])
        return act('Filled it in.', [], 'ask', 'I filled everything in. Would you like me to click Save changes?')
    if 'MOCK_CONFIRMDELETE' in task:
        if 'Delete account' in history or 'SKIPPED' in history:
            return done('Handled the delete button.')
        if re.search(r'User answered: no\b', history, re.I):
            return done("Okay, I didn't delete anything.")
        if 'User answered' in history:
            return act('Deleting as you approved.', [{'type': 'click', 'id': find('Delete account')}])
        return act('Need a go-ahead.', [], 'ask', 'Should I delete your account?', ['Yes', 'No'])
    if 'MOCK_RISKY' in task:
        if 'Delete account' in history or 'SKIPPED' in history:
            return done('Handled the delete button.')
        return act('Deleting.', [{'type': 'click', 'id': find('Delete account')}])
    if 'MOCK_NAV' in task:
        if 'pricing.html' in url:
            return done('Pro costs $9.99/month.')
        return act('Opening pricing.', [{'type': 'navigate', 'url': url.replace('links.html', 'pricing.html')}])
    if 'MOCK_PASSWORD' in task:
        if 'FAILED' in history:
            return done('I could not type the password, as expected.')
        return act('Typing password.', [{'type': 'type', 'id': find('Password'), 'text': 'hunter2'}])
    if 'MOCK_QUIZ' in task:
        if 'Score: 1/1' in user:
            return done('Score 1/1')
        e = next((i for i, k, l in els if k == 'clickable' and l == 'Elephant'), None)
        return act('Answering.', [{'type': 'click', 'id': e}, {'type': 'type', 'id': find('Search animals'), 'text': 'zebra'}])
    if 'MOCK_SIGNUPLINK' in task:
        if 'pricing.html' in url:
            return done('Opened the sign-up page.')
        return act('Opening sign up.', [{'type': 'click', 'id': find('Sign up now', 'link')}])
    if 'MOCK_VERIFY' in task:
        if 'Results for hiking boots' in user:
            return done('The cheapest boot is the Trail Boot at $89.')
        if 'User answered' in history:
            return done('Still blocked after the user continued.')
        return act('A bot check is blocking the results.', [], 'ask', 'The site wants you to verify you\'re human. Please complete the check in the tab, then press Continue.')
    if 'MOCK_FOREVER' in task:
        return act('Scrolling more.', [{'type': 'scroll', 'direction': 'down'}])
    return done('mock agent: nothing to do')


def reply_for(body):
    instr = body.get('instructions', '')
    inp = body.get('input') or []
    # The extension sends its instructions as a leading developer message (so they're cached).
    if not instr and isinstance(inp, list) and inp and inp[0].get('role') == 'developer':
        instr = ''.join(c.get('text', '') for c in inp[0].get('content') or [])
        body = {**body, 'input': inp[1:]}
    user, alltext = text_of(body.get('input'))
    if 'operating the user\'s web browser tab' in instr:
        turns = [i for i in body.get('input') or [] if i.get('role') == 'user']
        last = turns[-1] if turns else {}
        has_image = any(c.get('type') == 'input_image' for c in last.get('content') or [])
        return agent_reply(legacy_view(turns), has_image)
    if 'answer search queries' in instr:
        live = ' (web search on)' if any(t.get('type') == 'web_search' for t in body.get('tools') or []) else ''
        return f'**Mock answer** for: {user}{live}\n\n- point one\n- point two\n\n```python\nprint("hi")\n```'
    if 'You rewrite text' in instr:
        task = re.search(r'Task: (.*)', instr).group(1)
        if 'spelling' in task:
            return user.replace('teh', 'the').replace('recieve', 'receive').replace('dont', "don't")
        if 'shorter' in task:
            return ' '.join(user.split()[: max(3, len(user.split()) // 2)])
        if 'Translate' in task:
            return f'[{task.split("into ")[-1].rstrip(".")}] {user}'
        if 'write the text from scratch' in instr or user == '(empty)':
            return f'Drafted text about: {task}'
        return f'Improved: {user}'
    if 'You help the user with text they selected' in instr:
        return f'**Explanation** of the selected text ({len(user)} chars).'
    # Sidebar chat.
    if 'cbe-do' in instr and user.startswith('MOCK_DO '):
        return '```cbe-do\n' + json.dumps({'task': user[len('MOCK_DO '):]}) + '\n```'
    # Asked about another open tab: ask to read it (by matching a word from its title in the tab list).
    if user.startswith('MOCK_READ ') and "# The user's other open tabs" in instr:
        want = user[len('MOCK_READ '):].split()[0].lower()
        m = [int(i) for i, t in re.findall(r'\[tab (\d+)\] (.*)', instr) if want in t.lower()]
        if m:
            return '```cbe-read\n' + json.dumps({'tabs': m[:1]}) + '\n```'
    titles = re.findall(r'## Page \d+: (.*)', instr)
    low = user.lower()
    if 'fill' in low and 'cbe-actions' in instr:
        vals = dict(re.findall(r'(\w+)\s*[:=]\s*"([^"]+)"', user))
        acts = []
        for f in fields_from(instr):
            for k, v in vals.items():
                if k.lower() in f['label']:
                    acts.append({'type': 'fill', 'ref': f['ref'], 'value': v})
        return 'Here are the fields I can fill:\n\n```cbe-actions\n' + json.dumps(acts) + '\n```'
    if ('where' in low or 'find' in low or 'show me' in low) and 'cbe-actions' in instr:
        target = re.search(r'"([^"]+)"', user)
        return 'It is here:\n\n```cbe-actions\n' + json.dumps([{'type': 'highlight', 'text': target.group(1) if target else 'Cancel'}]) + '\n```'
    if 'table' in low and 'cbe-actions' in instr:
        return 'Extracting the table:\n\n```cbe-actions\n[{"type":"extract_table","index":0}]\n```'
    prev = len([i for i in body.get('input') or [] if i.get('role') == 'assistant'])
    sel = re.search(r'The user has selected this text:\n"""(.*?)"""', instr, re.S)
    return (f'Mock reply to: {user}\n\nPages seen: {", ".join(titles) or "none"}\n\nEarlier answers: {prev}'
            + (f'\n\nSelection: {sel.group(1)[:60]}' if sel else ''))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')

    def send_json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n).decode() if n else ''

    def record(self, extra=None):
        with LOCK:
            LOG.append({'t': time.time(), 'method': self.command, 'path': self.path, 'auth': self.headers.get('Authorization', ''), **(extra or {})})

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == '/__log':
            return self.send_json(200, LOG)
        if u.path == '/.well-known/jwks.json':
            return self.send_json(200, jwks())
        if u.path == '/api/accounts/authorize':
            self.record({'query': q})
            if STATE['deny']:
                loc = f"{q['redirect_uri']}?error=access_denied&state={urllib.parse.quote(q['state'])}"
            else:
                client = q['client_id'] if q['client_id'] != 'dynamic_agent_client' else 'oaiapp_mock123'
                code = 'code-' + str(len(STATE['codes']) + 1)
                STATE['codes'][code] = {'client': client, 'nonce': q.get('nonce'), 'challenge': q.get('code_challenge'), 'scope': q.get('scope')}
                loc = f"{q['redirect_uri']}?code={code}&state={urllib.parse.quote(q['state'])}&client_id={client}"
            # Show a page briefly, like a real consent screen, then redirect.
            html = f'<html><body><h1>Mock ChatGPT sign-in</h1><p>Approving…</p><script>setTimeout(()=>location.href={json.dumps(loc)},300)</script></body></html>'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.end_headers()
            return self.wfile.write(html)
        if u.path == '/oauth/authorize':
            # The free-account (Codex) sign-in: fixed client ID, localhost callback, no nonce.
            self.record({'query': q})
            if STATE['deny']:
                loc = f"{q['redirect_uri']}?error=access_denied&state={urllib.parse.quote(q['state'])}"
            else:
                code = 'fcode-' + str(len(STATE['codes']) + 1)
                STATE['codes'][code] = {'client': q['client_id'], 'nonce': None, 'challenge': q.get('code_challenge'), 'scope': q.get('scope'), 'free': True}
                loc = f"{q['redirect_uri']}?code={code}&scope=openid+profile+email+offline_access&state={urllib.parse.quote(q['state'])}"
            if STATE.get('hold'):   # the user stops on a later OpenAI page (like phone check)
                loc = '/add-phone'
            html = f'<html><body><h1>Mock Codex sign-in</h1><script>setTimeout(()=>location.href={json.dumps(loc)},300)</script></body></html>'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.end_headers()
            return self.wfile.write(html)
        if u.path == '/api/auth/session':   # chatgpt.com's "who's logged in" (empty unless a test sets one)
            return self.send_json(200, {'user': {'email': STATE['session_email']}} if STATE.get('session_email') else {})
        if u.path == '/add-phone':
            self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers()
            return self.wfile.write(b'<html><body><h1>Mock: verify your phone number</h1></body></html>')
        if u.path == '/codex/models':
            self.record({'acct': self.headers.get('chatgpt-account-id', '')})
            return self.send_json(200, {'models': [{'slug': 'gpt-reserve', 'visibility': 'hide'}, {'slug': 'gpt-6-luna', 'visibility': 'list'}, {'slug': 'gpt-6.2-sol', 'visibility': 'list'},
                                                   {'slug': 'gpt-5.6-terra', 'visibility': 'hide'}, {'slug': 'gpt-5.6-luna', 'visibility': 'list'},
                                                   {'slug': 'codex-auto-review', 'visibility': 'hide'}]})
        if u.path == '/v1/models':
            self.record()
            if not self.headers.get('Authorization', '').startswith('Bearer '):
                return self.send_json(401, {'error': {'message': 'no auth'}})
            if 'sk-' in self.headers.get('Authorization', ''):
                return self.send_json(200, {'data': [{'id': 'gpt-test-mini'}, {'id': 'gpt-test'}, {'id': 'whisper-1'}]})
            return self.send_json(200, {'models': [{'slug': m, 'visibility': 'list'} for m in STATE['models']] + [{'slug': 'hidden-model', 'visibility': 'hide'}]})
        self.send_json(404, {'error': 'not found'})

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        raw = self.body()
        if u.path == '/__shutdown':
            self.send_json(200, {'ok': True})
            threading.Thread(target=SERVER.shutdown).start()
            return
        if u.path == '/__mode':
            STATE.update(json.loads(raw))
            return self.send_json(200, {'ok': True})
        if u.path == '/__reset':
            LOG.clear()
            STATE.update({'mode': 'normal', 'deny': False, 'token_ttl': 3600, 'free_plan': False, 'hold': False, 'token_obj_error': False, 'plan': 'free'})
            return self.send_json(200, {'ok': True})
        if u.path in ('/api/accounts/oauth/token', '/oauth/token'):
            f = dict(urllib.parse.parse_qsl(raw))
            self.record({'form': {k: (v if k != 'code_verifier' else '…') for k, v in f.items()}})
            if f.get('grant_type') == 'authorization_code' and STATE.get('token_obj_error'):
                return self.send_json(401, {'error': {'message': 'Could not validate your token. Please try signing in again.', 'type': 'invalid_request_error', 'param': None, 'code': 'token_expired'}})
            if f.get('grant_type') == 'authorization_code':
                c = STATE['codes'].pop(f.get('code'), None)
                # Free accounts get through OpenAI's consent screen, then the plan sign-in refuses the code.
                if c and not c.get('free') and STATE.get('free_plan'):
                    return self.send_json(400, {'error': 'invalid_grant'})
                import hashlib
                if not c or c['client'] != f.get('client_id'):
                    return self.send_json(400, {'error': 'invalid_grant'})
                if b64u(hashlib.sha256(f.get('code_verifier', '').encode()).digest()) != c['challenge']:
                    return self.send_json(400, {'error': 'invalid_grant', 'error_description': 'PKCE mismatch'})
                rt = 'rt-' + str(time.time())
                STATE['refresh'][rt] = c['client']
                claims = {'iss': BASE, 'aud': c['client'], 'sub': 'user-1', 'email': 'tester@example.com', 'name': 'Test User',
                          'nonce': c['nonce'], 'iat': int(time.time()), 'exp': int(time.time()) + 3600}
                if c.get('free'):
                    claims.pop('nonce')
                    claims['https://api.openai.com/auth'] = {'chatgpt_account_id': 'acct-free-1', 'chatgpt_plan_type': STATE.get('plan') or 'free'}
                return self.send_json(200, {'access_token': 'at-' + str(time.time()), 'refresh_token': rt, 'id_token': jwt(claims),
                                            'expires_in': STATE['token_ttl'], 'scope': c['scope'], 'token_type': 'Bearer'})
            if f.get('grant_type') == 'refresh_token':
                if STATE['mode'] == 'refresh_fail' or f.get('refresh_token') not in STATE['refresh']:
                    return self.send_json(400, {'error': 'invalid_grant'})
                return self.send_json(200, {'access_token': 'at-refreshed-' + str(time.time()), 'expires_in': 3600, 'token_type': 'Bearer'})
            return self.send_json(400, {'error': 'unsupported_grant_type'})
        if u.path in ('/v1/responses', '/codex/responses'):
            body = json.loads(raw or '{}')
            inp = body.get('input')
            if 'instructions' not in body and isinstance(inp, list) and inp and inp[0].get('role') == 'developer':
                # Instructions sent as the leading developer message: log and handle them as before.
                body = {**body, 'instructions': ''.join(c.get('text', '') for c in inp[0].get('content') or []), 'input': inp[1:], 'instructions_as_developer': True}
            self.record({'body': body, 'acct': self.headers.get('chatgpt-account-id', ''), 'originator': self.headers.get('originator', '')})
            if u.path == '/codex/responses' and 'TRIGGER_429' in text_of(body.get('input'))[0]:
                return self.send_json(429, {'error': {'type': 'usage_limit_reached', 'message': 'The usage limit has been reached', 'plan_type': 'free', 'resets_in_seconds': 5 * 86400}})
            auth = self.headers.get('Authorization', '')
            mode = STATE['mode']
            user, alltext = text_of(body.get('input'))
            if not auth.startswith('Bearer '):
                return self.send_json(401, {'error': {'message': 'missing auth'}})
            if mode == 'expired_once' and 'refreshed' not in auth:
                return self.send_json(401, {'error': {'message': 'token expired'}})
            if mode == 'bad_request_token' and 'refreshed' not in auth:
                return self.send_json(400, {'error': {'message': 'Bad Request', 'type': None, 'code': None, 'param': None}, 'status': 400})
            if 'TRIGGER_BUSY' in user:
                STATE['busy'] = STATE.get('busy', 0) + 1
                if STATE['busy'] % 3 == 1:   # first try: HTTP 503
                    return self.send_json(503, {'error': {'message': 'Our servers are currently overloaded. Please try again later.'}})
                if STATE['busy'] % 3 == 2:   # second try: fails inside the stream
                    self.send_response(200); self.cors(); self.send_header('Content-Type', 'text/event-stream'); self.end_headers()
                    ev = {'type': 'response.failed', 'response': {'error': {'code': 'server_is_overloaded', 'message': 'Our servers are currently overloaded. Please try again later.'}}}
                    self.wfile.write(f'event: response.failed\ndata: {json.dumps(ev)}\n\n'.encode()); return
            if 'TRIGGER_429' in user:
                return self.send_json(429, {'error': {'message': 'rate limited', 'type': 'rate_limit'}})
            if 'TRIGGER_NOT_ELIGIBLE' in user:
                return self.send_json(403, {'error': {'code': 'subscription_sharing_user_not_eligible', 'message': 'not eligible'}})
            if mode == 'reject_reasoning' and 'reasoning' in body:
                return self.send_json(400, {'error': {'message': 'Unsupported parameter: reasoning.effort'}})
            if body.get('store') is not False or body.get('stream') is not True:
                return self.send_json(400, {'error': {'message': 'store must be false and stream true'}})
            for bad in ('max_output_tokens', 'temperature', 'previous_response_id'):
                if bad in body:
                    return self.send_json(400, {'error': {'message': f'Unsupported field {bad}'}})
            text = reply_for(body)
            self.send_response(200)
            self.cors()
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            slow = 0.6 if 'SLOW' in user else 0.01
            for i in range(0, len(text), 12):
                ev = {'type': 'response.output_text.delta', 'delta': text[i:i + 12]}
                self.wfile.write(f'event: response.output_text.delta\ndata: {json.dumps(ev)}\n\n'.encode())
                self.wfile.flush()
                time.sleep(slow)
            if 'TRIGGER_LIMIT_STREAM' in user:
                ev = {'type': 'response.failed', 'response': {'error': {'message': 'The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.'}}}
                self.wfile.write(f'event: response.failed\ndata: {json.dumps(ev)}\n\n'.encode())
                return
            if 'TRIGGER_CUTOFF' not in user:
                self.wfile.write(b'event: response.completed\ndata: {"type":"response.completed"}\n\n')
            return
        self.send_json(404, {'error': 'not found'})


if __name__ == '__main__':
    print(f'mock OpenAI on {BASE}', flush=True)
    SERVER = ThreadingHTTPServer(('127.0.0.1', PORT), H)
    SERVER.serve_forever()
