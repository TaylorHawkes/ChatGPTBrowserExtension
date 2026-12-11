"""Shared setup for extension tests: local servers, a test build of the
extension, and a Chromium with the extension loaded."""
import json, os, shutil, ssl, subprocess, sys, tempfile, threading, time, urllib.request, datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT_SRC = os.path.join(ROOT, 'extension')
FIX = os.path.join(ROOT, 'tests', 'fixtures')
WORK = os.environ.get('CBE_TEST_WORK') or tempfile.mkdtemp(prefix='cbe-test-')
os.makedirs(WORK, exist_ok=True)
# CBE_PORT_BASE lets two suites run side by side (mock, pages, https = base, base+1, base+2).
PORT_BASE = int(os.environ.get('CBE_PORT_BASE', '8765'))
MOCK_PORT, PAGES_PORT, HTTPS_PORT = PORT_BASE, PORT_BASE + 1, (8443 if PORT_BASE == 8765 else PORT_BASE + 2)
MOCK = f'http://127.0.0.1:{MOCK_PORT}'
PAGES = f'http://127.0.0.1:{PAGES_PORT}'


def build_test_extension(grant_all=True):
    """Copy the extension. With grant_all, optional host permissions are granted
    up front (automation can't click Chrome's permission prompts)."""
    dst = os.path.join(WORK, 'ext')
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(EXT_SRC, dst)
    m = json.load(open(os.path.join(dst, 'manifest.json')))
    if grant_all:
        m['host_permissions'] = ['<all_urls>']
    # A new version number each build makes Chrome reload the extension in
    # long-lived test profiles instead of running a cached service worker.
    m['version'] = m['version'].split('.')[0:3] and '.'.join(m['version'].split('.')[:3]) + f'.{int(time.time() // 60) % 65000}'
    json.dump(m, open(os.path.join(dst, 'manifest.json'), 'w'), indent=2)
    return dst


def _cert():
    from cryptography import x509
    from cryptography.x509.oid import NameOID
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'www.google.com')])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName('www.google.com')]), False).sign(key, hashes.SHA256()))
    c, k = os.path.join(WORK, 'cert.pem'), os.path.join(WORK, 'key.pem')
    open(c, 'wb').write(cert.public_bytes(serialization.Encoding.PEM))
    open(k, 'wb').write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()))
    return c, k


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.startswith('/search'):
            self.path = '/search.html'
        return super().do_GET()


def start_servers():
    # A mock left over from an interrupted run would answer with stale code.
    try:
        urllib.request.urlopen(urllib.request.Request(MOCK + '/__shutdown', data=b'{}', method='POST'), timeout=2)
        time.sleep(0.5)
    except Exception:
        pass
    procs = []
    procs.append(subprocess.Popen([sys.executable, os.path.join(ROOT, 'tests', 'mock_openai.py'), str(MOCK_PORT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    httpd = ThreadingHTTPServer(('127.0.0.1', PAGES_PORT), partial(Quiet, directory=FIX))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    c, k = _cert()
    # Our website's real welcome page, served as https://chatgptbrowserextension.com/welcome/ (host is mapped here).
    os.makedirs(os.path.join(FIX, 'welcome'), exist_ok=True)
    shutil.copy(os.path.join(ROOT, 'site', 'welcome', 'index.html'), os.path.join(FIX, 'welcome', 'index.html'))
    https = ThreadingHTTPServer(('127.0.0.1', HTTPS_PORT), partial(Quiet, directory=FIX))
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(c, k)
    https.socket = ctx.wrap_socket(https.socket, server_side=True)
    threading.Thread(target=https.serve_forever, daemon=True).start()
    for _ in range(50):
        try:
            urllib.request.urlopen(MOCK + '/__log', timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    return procs, [httpd, https]


def mock(path, data=None):
    req = urllib.request.Request(MOCK + path, data=json.dumps(data).encode() if data is not None else None, method='POST' if data is not None else 'GET')
    return json.load(urllib.request.urlopen(req))


def launch(pw, ext_dir, profile=None):
    profile = profile or os.path.join(WORK, 'profile')
    ctx = pw.chromium.launch_persistent_context(
        profile, headless=False, viewport={'width': 1280, 'height': 900},
        args=[f'--disable-extensions-except={ext_dir}', f'--load-extension={ext_dir}',
              f'--host-resolver-rules=MAP www.google.com 127.0.0.1:{HTTPS_PORT}, MAP chatgptbrowserextension.com 127.0.0.1:{HTTPS_PORT}', '--ignore-certificate-errors', '--no-first-run'])
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker', timeout=15000)
    ext_id = sw.url.split('/')[2]
    return ctx, sw, ext_id
