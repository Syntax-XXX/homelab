"""Tests für agent.py und docker-agent.py:  python3 -m unittest discover -s host/agent/test
Laufen ohne Proxmox/Docker: pvesh und der Docker-Socket werden nachgestellt."""
import http.client, http.server, importlib.util, json, os, pathlib, socket, socketserver, stat, sys, tempfile, threading, time, unittest

HERE = pathlib.Path(__file__).resolve().parent.parent
TMP = tempfile.TemporaryDirectory()
CONF = pathlib.Path(TMP.name) / "conf"; BIN = pathlib.Path(TMP.name) / "bin"
CONF.mkdir(); BIN.mkdir()
TOKEN, ATOKEN = "read-token-0123456789", "action-token-0123456789"
sys.dont_write_bytecode = True

def write_secret(name, value):
    p = CONF / name; p.write_text(value); p.chmod(0o600)
write_secret("token", TOKEN + "\n"); write_secret("action_token", ATOKEN + "\n")
os.environ.update(SELFHOST_DASH_DIR=str(CONF), DOCKER_SOCK=str(pathlib.Path(TMP.name) / "docker.sock"), PATH=f"{BIN}:{os.environ['PATH']}")

def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / f"{name}.py")
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m

def tool(name, script):
    p = BIN / name; p.write_text("#!/bin/sh\n" + script); p.chmod(p.stat().st_mode | stat.S_IXUSR)

def serve(mod):
    s = mod.Server(("127.0.0.1", 0), mod.H); s.handle_error = lambda *a: None
    threading.Thread(target=s.serve_forever, daemon=True).start(); return s

def req(srv, method, path, body=None, headers=None, action=True, token=TOKEN):
    c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=20)
    h = {"Authorization": "Bearer " + token, **({"X-Action-Token": ATOKEN} if action else {}), **(headers or {})}
    c.request(method, path, body if body is None or isinstance(body, (str, bytes)) else json.dumps(body), h)
    r = c.getresponse(); raw = r.read(); c.close()
    try: return r.status, json.loads(raw)
    except ValueError: return r.status, raw

class StatsAgent(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load("agent"); cls.m.log = lambda *a: None
        cls.m._own_unit = lambda cmd: cmd  # kein systemd im Test
        cls.srv = serve(cls.m)
    @classmethod
    def tearDownClass(cls): cls.srv.shutdown(); cls.srv.server_close()

    def test_auth(self):
        self.assertEqual(req(self.srv, "GET", "/stats")[0], 200)
        self.assertEqual(req(self.srv, "GET", "/stats", token="falsch")[0], 401)
        self.assertEqual(req(self.srv, "GET", "/stats", token="")[0], 401)
        self.assertEqual(req(self.srv, "GET", "/stats", token="\xfcml\xe4ut")[0], 401)  # früher: TypeError, Verbindung weg
        self.assertEqual(req(self.srv, "POST", "/wol", {}, action=False)[0], 401)
        self.assertEqual(req(self.srv, "GET", "/etc/passwd")[0], 404)

    def test_no_action_token_means_no_actions(self):
        old, self.m.ACTION_TOKEN = self.m.ACTION_TOKEN, None
        try: self.assertEqual(req(self.srv, "POST", "/guest", {}, headers={"X-Action-Token": ""})[0], 401)
        finally: self.m.ACTION_TOKEN = old

    def test_empty_token_file_refuses_to_start(self):
        write_secret("leer", " \n")
        with self.assertRaises(SystemExit): self.m._read_secret(str(CONF / "leer"))

    def test_body_limits(self):
        self.assertEqual(req(self.srv, "POST", "/wol", "x" * 5000)[0], 413)
        t = time.time()
        self.assertEqual(req(self.srv, "POST", "/wol", headers={"Content-Length": "-1"})[0], 413)
        self.assertLess(time.time() - t, 5)
        self.assertEqual(req(self.srv, "POST", "/wol", "[1]")[0], 400)
        self.assertEqual(req(self.srv, "POST", "/guest", {"vmid": 100})[0], 400)

    def test_node_name_cannot_change_the_api_path(self):
        tool("pvesh", f'echo "$@" >> {TMP.name}/calls\n')
        for bad in ("../access", "pve1/../..", "a b", "", "-x", 5):
            if bad == "": continue
            self.assertEqual(req(self.srv, "POST", "/guest", {"vmid": 100, "type": "qemu", "op": "start", "node": bad})[0], 400, bad)
        for k, bad in (("op", "delete"), ("type", "x/y"), ("vmid", "1;id"), ("vmid", 5)):
            self.assertEqual(req(self.srv, "POST", "/guest", {"vmid": 100, "type": "qemu", "op": "start", "node": "pve1", k: bad})[0], 400, bad)
        self.assertFalse(os.path.exists(f"{TMP.name}/calls"))

    def test_guest_action_with_task_log_before_the_result(self):
        # pvesh schreibt erst das Task-Protokoll, dann das Ergebnis
        tool("pvesh", """echo 'Requesting HA start'; echo '"UPID:pve1:0001:00:qmstart:100:root@pam:"'\n""")
        code, j = req(self.srv, "POST", "/guest", {"vmid": 100, "type": "qemu", "op": "start", "node": "pve1"})
        self.assertEqual((code, j), (200, {"ok": True, "task": "UPID:pve1:0001:00:qmstart:100:root@pam:"}))

    def test_guest_action_error_is_reported(self):
        tool("pvesh", "echo 'VM 100 already running' >&2; exit 2\n")
        code, j = req(self.srv, "POST", "/guest", {"vmid": 100, "type": "qemu", "op": "start"})
        self.assertEqual(code, 400); self.assertIn("already running", j["error"])

    def test_long_shutdown_is_pending_and_not_killed(self):
        tool("pvesh", f"sleep 1; echo fertig > {TMP.name}/done\n")
        old, self.m.ACTION_WAIT = self.m.ACTION_WAIT, 0.2
        try: self.assertEqual(req(self.srv, "POST", "/guest", {"vmid": 100, "type": "lxc", "op": "shutdown"})[1], {"ok": True, "task": None, "pending": True})
        finally: self.m.ACTION_WAIT = old
        time.sleep(1.5); self.assertTrue(os.path.exists(f"{TMP.name}/done"))

    def test_timeout_also_ends_grandchildren(self):
        # pvesh -> ssh/smartctl: hängende Enkel dürfen sich nicht ansammeln
        tool("pvesh", f"(sleep 1.5; echo > {TMP.name}/enkel) & sleep 30\n")
        t = time.time()
        with self.assertRaisesRegex(RuntimeError, "keine Antwort"): self.m.pvesh("/nodes", timeout=0.3)
        self.assertLess(time.time() - t, 1.4)
        time.sleep(1.6); self.assertFalse(os.path.exists(f"{TMP.name}/enkel"))

    def test_sampler_survives_errors(self):
        n = []
        def loop():
            n.append(1)
            if len(n) >= 3: raise SystemExit
            raise OSError("NIC weg")
        old = self.m.sample_loop, self.m.INTERVAL
        self.m.sample_loop, self.m.INTERVAL = loop, 0
        try:
            with self.assertRaises(SystemExit): self.m.sampler()
        finally: self.m.sample_loop, self.m.INTERVAL = old
        self.assertEqual(len(n), 3)

    def test_wol(self):
        sent = []
        class S:
            def __init__(s, *a): pass
            def __enter__(s): return s
            def __exit__(s, *a): pass
            def setsockopt(s, *a): pass
            def bind(s, a): pass
            def sendto(s, d, a): sent.append((d, a))
        real = self.m.socket.socket; self.m.socket.socket = S
        try: self.assertEqual(self.m.wake({"mac": "00:11-22:33:44:55"}), {"ok": True})
        finally: self.m.socket.socket = real
        self.assertEqual(sent[0], (b"\xff" * 6 + bytes.fromhex("001122334455") * 16, ("255.255.255.255", 9)))
        for bad in ("", None, "00:11:22:33:44", "zz:11:22:33:44:55"):
            with self.assertRaises(ValueError): self.m.wake({"mac": bad})

    def test_connection_limit(self):
        srv = serve(self.m); idle = []
        try:
            for _ in range(self.m.Server.MAX_CONN): idle.append(socket.create_connection(srv.server_address))
            time.sleep(0.3)
            with self.assertRaises((http.client.HTTPException, OSError)): req(srv, "GET", "/stats")
            for s in idle: s.close()
            time.sleep(0.3)
            self.assertEqual(req(srv, "GET", "/stats")[0], 200)
        finally: srv.shutdown(); srv.server_close()

class Docker(http.server.BaseHTTPRequestHandler):
    calls = []
    def log_message(self, *a): pass
    def address_string(self): return "unix"
    def _do(self):
        self.calls.append((self.command, self.path))
        raw = json.dumps({"Config": {"Tty": True, "Env": ["PASSWORD=geheim"]}}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(raw)))
        self.end_headers(); self.wfile.write(raw)
    do_GET = do_POST = _do

class DockerAgent(unittest.TestCase):
    ID = "a" * 64
    @classmethod
    def setUpClass(cls):
        cls.m = load("docker-agent"); cls.m.log = lambda *a: None; cls.srv = serve(cls.m)
        cls.up = socketserver.ThreadingUnixStreamServer(os.environ["DOCKER_SOCK"], Docker)
        threading.Thread(target=cls.up.serve_forever, daemon=True).start()
    @classmethod
    def tearDownClass(cls):
        for s in (cls.srv, cls.up): s.shutdown(); s.server_close()

    def test_allow_list(self):
        Docker.calls.clear()
        for m, p in (("GET", "/images/json"), ("GET", "/containers/../info"), ("POST", "/containers/create"), ("GET", f"/containers/{self.ID}/archive?path=/"),
                     ("POST", f"/containers/{self.ID}/exec"), ("POST", f"/containers/{self.ID}/stop?t=5&signal=x"), ("GET", "/containers/json/../../x")):
            self.assertEqual(req(self.srv, m, p)[0], 403, p)
        self.assertEqual(Docker.calls, [])
        self.assertEqual(req(self.srv, "GET", "/containers/json?all=1")[0], 200)
        self.assertEqual(req(self.srv, "POST", f"/containers/{self.ID}/stop?t=20")[0], 200)

    def test_env_is_removed(self):
        code, j = req(self.srv, "GET", f"/containers/{self.ID}/json")
        self.assertEqual((code, j), (200, {"Config": {"Tty": True, "Env": []}}))

    def test_auth(self):
        self.assertEqual(req(self.srv, "GET", "/_ping", token="x")[0], 401)
        self.assertEqual(req(self.srv, "POST", f"/containers/{self.ID}/stop", action=False)[0], 401)
        old, self.m.ATOKEN = self.m.ATOKEN, None  # früher reichte bei leerem action_token der Lese-Token
        try: self.assertEqual(req(self.srv, "POST", f"/containers/{self.ID}/stop", action=False)[0], 401)
        finally: self.m.ATOKEN = old

    def test_docker_down_is_502(self):
        old, self.m.DOCKER_SOCK = self.m.DOCKER_SOCK, "/nonexistent.sock"
        try: self.assertEqual(req(self.srv, "GET", "/containers/json")[0], 502)
        finally: self.m.DOCKER_SOCK = old

if __name__ == "__main__": unittest.main()
