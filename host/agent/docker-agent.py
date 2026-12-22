#!/usr/bin/env python3
"""Minimal authenticated Docker API gateway for the selfhost dashboard.
Only an allow-list of read endpoints (Bearer token) and start/stop/restart (+ X-Action-Token) are passed through.
Environment variables of containers (often passwords) are removed from the answers."""
import hmac, http.client, json, os, re, socket, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONF = os.environ.get("SELFHOST_DASH_DIR", "/etc/selfhost-dash")
DOCKER_SOCK = os.environ.get("DOCKER_SOCK", "/var/run/docker.sock")
def log(*a): print(*a, flush=True)

def _read_secret(p, required=True):
    """An empty token would let everybody in, so it is an error."""
    try:
        with open(p) as f: t = f.read().strip()
    except FileNotFoundError:
        if required: raise SystemExit(f"{p} fehlt – siehe docs/08-monitoring-dashboard.md (Agents)")
        return None
    if not t: raise SystemExit(f"{p} ist leer – Token eintragen")
    return t
TOKEN = _read_secret(f"{CONF}/token")
ATOKEN = _read_secret(f"{CONF}/action_token", required=False)  # None = read only
BIND, PORT = os.environ.get("BIND", "127.0.0.1"), int(os.environ.get("PORT", "9102"))  # LAN-IP per BIND setzen
ID = r"[0-9a-f]{12,64}"
Q = r"(\?[A-Za-z0-9_=&%.-]*)?"
READ = [re.compile(p) for p in (rf"/containers/json{Q}", rf"/containers/{ID}/(json|stats){Q}", rf"/containers/{ID}/logs{Q}", r"/_ping")]
WRITE = [re.compile(rf"/containers/{ID}/(start|stop|restart)(\?t=\d{{1,3}})?")]
INSPECT = re.compile(rf"/containers/{ID}/json{Q}")

def token_ok(got, want):
    # bytes, because compare_digest raises on non-ASCII strings
    return want is not None and hmac.compare_digest((got or "").encode("utf-8", "surrogateescape"), want.encode())

class UnixConn(http.client.HTTPConnection):
    def __init__(self): super().__init__("localhost", timeout=300)
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.settimeout(self.timeout)
        self.sock.connect(DOCKER_SOCK)

class H(BaseHTTPRequestHandler):
    timeout = 10
    server_version, sys_version = "selfhost-docker-agent", ""
    def log_message(self, *a): pass
    def _empty(self, code): self.send_response(code); self.send_header("Content-Length", "0"); self.end_headers()
    def _auth(self, write):
        return token_ok(self.headers.get("Authorization"), "Bearer " + TOKEN) and \
            (not write or token_ok(self.headers.get("X-Action-Token"), ATOKEN))
    def _proxy(self, method, rules, write):
        if not self._auth(write):
            if self.headers.get("Authorization"): log(f"{self.client_address[0]}: falscher Token für {method}")
            return self._empty(401)
        if not any(r.fullmatch(self.path) for r in rules): return self._empty(403)
        if write: log(f"{self.client_address[0]}: {self.path}")
        self.connection.settimeout(60)  # a log viewer that no longer reads must not block forever
        c = UnixConn()
        try:
            try:
                c.request(method, self.path); r = c.getresponse()
                # inspect is small: read it completely and drop the environment
                body = self._inspect(r) if r.status == 200 and INSPECT.fullmatch(self.path) else None
            except (OSError, http.client.HTTPException, ValueError) as e:
                log(f"Docker: {e!r}"); return self._empty(502)
            self.send_response(r.status)
            ct = r.getheader("Content-Type")
            if ct: self.send_header("Content-Type", ct)
            if body is not None: self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body is not None: self.wfile.write(body); return
            while True:
                chunk = r.read1(65536)
                if not chunk: break
                self.wfile.write(chunk); self.wfile.flush()
        except (OSError, http.client.HTTPException): self.close_connection = True  # client or Docker went away mid-stream
        finally: c.close()
    @staticmethod
    def _inspect(r):
        d = json.loads(r.read())
        if isinstance(d.get("Config"), dict): d["Config"]["Env"] = []
        return json.dumps(d).encode()
    def do_GET(self): self._proxy("GET", READ, False)
    def do_POST(self): self._proxy("POST", WRITE, True)

class Server(ThreadingHTTPServer):
    """At most MAX_CONN requests at once (live logs stay open), more are dropped."""
    MAX_CONN = 64
    def __init__(self, *a):
        self._slots = threading.BoundedSemaphore(self.MAX_CONN)
        super().__init__(*a)
    def process_request(self, request, addr):
        if not self._slots.acquire(blocking=False): return self.shutdown_request(request)
        try: super().process_request(request, addr)
        except BaseException: self._slots.release(); raise
    def process_request_thread(self, request, addr):
        try: super().process_request_thread(request, addr)
        finally: self._slots.release()
    def handle_error(self, request, addr): log(f"{addr[0]}: {sys.exc_info()[1]!r}")

if __name__ == "__main__":
    log(f"lauscht auf {BIND}:{PORT}, Aktionen {'an' if ATOKEN else 'aus'}")
    Server((BIND, PORT), H).serve_forever()
