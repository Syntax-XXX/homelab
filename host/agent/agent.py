#!/usr/bin/env python3
"""Stats agent for the selfhost dashboard. Serves JSON on LAN, Bearer-token protected.
Runs as root on hypervisors, so: no input reaches a shell or a path unchecked, every request and every
child process has a time limit, and guest actions/WoL need a second token (action_token)."""
import hmac, json, os, re, shutil, signal, socket, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "9101"))
CONF = os.environ.get("SELFHOST_DASH_DIR", "/etc/selfhost-dash")
def log(*a): print(*a, flush=True)

def _read_secret(p):
    """Token from a file; None if the file is missing. An empty file would mean "no token needed", so it is an error."""
    try:
        if os.stat(p).st_mode & 0o077: log(f"Warnung: {p} ist für andere lesbar – chmod 600 empfohlen")
        with open(p) as f: t = f.read().strip()
    except FileNotFoundError: return None
    if not t: raise SystemExit(f"{p} ist leer – Token eintragen (siehe docs/08-monitoring-dashboard.md)")
    if len(t) < 16: log(f"Warnung: Token in {p} ist sehr kurz – besser mindestens 24 zufällige Zeichen")
    return t
TOKEN = _read_secret(f"{CONF}/token")
if TOKEN is None: raise SystemExit(f"{CONF}/token fehlt – siehe docs/08-monitoring-dashboard.md (Agents)")
ACTION_TOKEN = _read_secret(f"{CONF}/action_token")  # None = no actions at all

def token_ok(got, want):
    # bytes, because compare_digest raises on non-ASCII strings
    return want is not None and hmac.compare_digest((got or "").encode("utf-8", "surrogateescape"), want.encode())

def run(cmd, timeout):
    """Run a command and return (returncode, stdout, stderr). After the timeout the whole process group goes, not just
    the direct child as with subprocess.run(): hanging helpers (pvesh -> ssh/smartctl) would pile up every 30 s, and
    a child stuck in the kernel would block this thread for good."""
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                         errors="replace", start_new_session=True)
    try:
        out, err = p.communicate(timeout=timeout)
        return p.returncode, out, err
    except subprocess.TimeoutExpired:
        try: os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        try: p.communicate(timeout=2)
        except subprocess.TimeoutExpired: pass  # stuck in the kernel (dead NFS/disk): give up on it
        for f in (p.stdout, p.stderr): f.close()
        raise RuntimeError(f"{cmd[0]}: keine Antwort nach {timeout} s") from None
GUEST_OPS = {"start", "shutdown", "stop", "reboot"}

def _iface_ip(name):
    try:
        o = run(["ip", "-4", "-o", "addr", "show", name], 3)[1]
        return o.split()[3] if o else None
    except Exception: return None

def detect_ifaces():
    """All physical NICs (also the ones without link, so the TV can show them as down), plus tailscale0."""
    out = []
    for n in sorted(os.listdir("/sys/class/net")):
        base = f"/sys/class/net/{n}"
        if os.path.exists(base + "/device") or n == "tailscale0": out.append(n)
    return out

def link_info(name):
    """operstate, speed in Mbit/s (None if unknown/down), MAC, driver."""
    base = f"/sys/class/net/{name}"
    def r(f):
        try: return open(f"{base}/{f}").read().strip()
        except Exception: return None
    state = r("operstate") or "unknown"
    try: speed = int(r("speed")); speed = speed if speed > 0 else None
    except Exception: speed = None
    try: driver = os.path.basename(os.path.realpath(f"{base}/device/driver")) if os.path.exists(f"{base}/device/driver") else None
    except Exception: driver = None
    carrier = r("carrier")
    return {"state": "up" if state == "up" or (state == "unknown" and carrier == "1") else state, "speed": speed, "mac": r("address"), "driver": driver,
            "usb": "/usb" in os.path.realpath(base)}

def detect_disks():
    out = []
    for b in sorted(os.listdir("/sys/block")):
        if b.startswith(("loop", "zram", "sr", "dm-", "rbd", "nbd", "md")): continue
        try:
            if os.path.exists(f"/sys/block/{b}/device") and int(open(f"/sys/block/{b}/size").read()) > 0: out.append(b)
        except Exception: pass
    return out

IFACES = detect_ifaces()
DISKS = detect_disks()
def default_bind():
    """Proxmox: only the LAN bridge. Elsewhere: all interfaces (set BIND to the LAN IP to narrow it)."""
    ip = _iface_ip("vmbr0")
    if ip: return ip.split("/")[0]
    # bridge exists but has no address yet (early boot): stop, systemd retries – never fall back to all interfaces
    if os.path.exists("/sys/class/net/vmbr0"): raise SystemExit("vmbr0 hat noch keine IPv4-Adresse – neuer Versuch durch systemd (oder BIND setzen)")
    log("Hinweis: lauscht auf allen Schnittstellen – BIND=<LAN-IP> in /etc/default/selfhost-dash-agent setzen")
    return "0.0.0.0"
BIND = os.environ.get("BIND")
INTERVAL = 2
HIST = 1800  # 1h at 2s

lock = threading.Lock()
live, slow, history = {}, {}, []

def read(p): 
    with open(p) as f: return f.read()

def cpu_times():
    v = list(map(int, read("/proc/stat").splitlines()[0].split()[1:]))
    idle = v[3] + v[4]
    return sum(v[:8]), idle, v[4]

def net_bytes():
    out = {}
    for line in read("/proc/net/dev").splitlines()[2:]:
        name, data = line.split(":", 1)
        name = name.strip()
        if name in IFACES and os.path.exists(f"/sys/class/net/{name}"):
            f = data.split(); out[name] = (int(f[0]), int(f[8]))
    return out

def disk_bytes():
    out = {}
    for line in read("/proc/diskstats").splitlines():
        f = line.split()
        if f[2] in DISKS: out[f[2]] = (int(f[5]) * 512, int(f[9]) * 512)
    return out

def meminfo():
    m = {}
    for line in read("/proc/meminfo").splitlines():
        k, v = line.split(":"); m[k] = int(v.split()[0]) * 1024
    return m

def iface_addr(name):
    """IP of the interface, or of its bridge if it is enslaved (eno1 -> vmbr0)."""
    master = f"/sys/class/net/{name}/master"
    if os.path.exists(master): name = os.path.basename(os.path.realpath(master))
    return _iface_ip(name)

def sampler():
    # an error (USB NIC pulled while reading, odd /proc line) must not end the thread: the dashboard
    # would keep getting the last values forever
    while True:
        try: sample_loop()
        except Exception as e: log("sampler:", repr(e)); time.sleep(INTERVAL)

def sample_loop():
    global IFACES
    prev_c, prev_n, prev_d, prev_t = cpu_times(), net_bytes(), disk_bytes(), time.monotonic()
    addrs = {i: iface_addr(i) for i in IFACES}
    n = 0
    while True:
        time.sleep(INTERVAL)
        if n and n % 30 == 0:  # pick up hot-plugged NICs (USB dock)
            IFACES = detect_ifaces()
        c, nb, db, t = cpu_times(), net_bytes(), disk_bytes(), time.monotonic()
        dt = max(t - prev_t, 0.001)
        dtot = c[0] - prev_c[0] or 1
        cpu = min(1, max(0, 1 - (c[1] - prev_c[1]) / dtot))
        iowait = min(1, max(0, (c[2] - prev_c[2]) / dtot))
        net = {i: {"rx": max(0, (nb[i][0] - prev_n[i][0]) / dt), "tx": max(0, (nb[i][1] - prev_n[i][1]) / dt),
                   "rxTotal": nb[i][0], "txTotal": nb[i][1], "addr": addrs.get(i), **link_info(i)} for i in nb if i in prev_n}
        disk = {d: {"read": max(0, (db[d][0] - prev_d[d][0]) / dt), "write": max(0, (db[d][1] - prev_d[d][1]) / dt)} for d in db if d in prev_d}
        m = meminfo()
        st = os.statvfs("/")
        la = read("/proc/loadavg").split()[:3]
        snap = {
            "ts": time.time(), "cpu": cpu, "iowait": iowait, "cores": os.cpu_count(),
            "mem": {"total": m["MemTotal"], "used": m["MemTotal"] - m["MemAvailable"]},
            "swap": {"total": m["SwapTotal"], "used": m["SwapTotal"] - m["SwapFree"]},
            "rootfs": {"total": st.f_blocks * st.f_frsize, "used": (st.f_blocks - st.f_bfree) * st.f_frsize},
            "load": [float(x) for x in la], "uptime": float(read("/proc/uptime").split()[0]),
            "net": net, "disk": disk, "node": socket.gethostname(),
        }
        point = {"t": int(snap["ts"]), "cpu": round(cpu, 4), "mem": snap["mem"]["used"],
                 "rx": round(sum(v["rx"] for k, v in net.items() if k != "tailscale0")),
                 "tx": round(sum(v["tx"] for k, v in net.items() if k != "tailscale0")),
                 "dr": round(sum(v["read"] for v in disk.values())), "dw": round(sum(v["write"] for v in disk.values()))}
        with lock:
            live.clear(); live.update(snap)
            history.append(point); del history[:-HIST]
        prev_c, prev_n, prev_d, prev_t = c, nb, db, t
        n += 1
        if n % 150 == 0: addrs = {i: iface_addr(i) for i in IFACES}

def pvesh(path, *args, timeout=20):
    code, out, err = run(["pvesh", "get", path, "--output-format", "json", *args], timeout)
    if code: raise RuntimeError(err.strip()[:200])
    return json.loads(out)

def fill_guest_names(guests):
    """Guests on an offline node come back from /cluster/resources without name/maxmem – read them from the
    cluster filesystem (/etc/pve is readable even without quorum)."""
    for g in guests or []:
        if g.get("name") and g.get("maxmem"): continue
        sub = "qemu-server" if g.get("type") == "qemu" else "lxc"
        try:
            for line in open(f"/etc/pve/nodes/{g.get('node')}/{sub}/{g.get('vmid')}.conf"):
                if line.startswith("["): break  # snapshot sections follow
                k, _, v = line.partition(":"); v = v.strip()
                if k in ("name", "hostname") and not g.get("name"): g["name"] = v
                elif k == "memory" and not g.get("maxmem"):
                    try: g["maxmem"] = int(v) * 1024 * 1024
                    except ValueError: pass
        except OSError: pass
    return guests

def slow_loop():
    node = socket.gethostname()
    n = 0
    while True:
        data, errs = {}, {}
        for key, fn in [
            ("storage", lambda: pvesh(f"/nodes/{node}/storage")),
            ("guests", lambda: fill_guest_names(pvesh("/cluster/resources", "--type", "vm"))),
            ("nodes", lambda: pvesh("/nodes")),
            ("quorum", lambda: pvesh("/cluster/status")),
        ] + ([("disks", lambda: pvesh(f"/nodes/{node}/disks/list", timeout=60)),  # asks every disk via smartctl
              ("version", lambda: pvesh(f"/nodes/{node}/version")),
              ("cpuinfo", lambda: pvesh(f"/nodes/{node}/status")["cpuinfo"])] if n % 10 == 0 else []):
            try: data[key] = fn()
            except Exception as e: errs[key] = str(e)
        with lock:
            slow.update(data); slow["node"] = node; slow["errors"] = errs; slow["ts"] = time.time()
        n += 1
        time.sleep(30)

class H(BaseHTTPRequestHandler):
    timeout = 10  # per read/write, so an idle or stalled client cannot hold a thread
    server_version, sys_version = "selfhost-dash-agent", ""
    def log_message(self, *a): pass
    def _json(self, code, obj):
        raw = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
    def _empty(self, code): self.send_response(code); self.send_header("Content-Length", "0"); self.end_headers()
    def _auth(self, action=False):
        ok = token_ok(self.headers.get("Authorization"), "Bearer " + TOKEN)
        if ok and action: ok = token_ok(self.headers.get("X-Action-Token"), ACTION_TOKEN)
        if not ok:
            if self.headers.get("Authorization"): log(f"{self.client_address[0]}: falscher Token für {self.command} {self.path[:60]!r}")
            self._empty(401)
        return ok
    def do_POST(self):
        if not self._auth(action=True): return
        action = {"/guest": guest_action, "/wol": wake}.get(self.path)
        if not action: return self._empty(404)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if not 0 <= n <= 4096: return self._json(413, {"ok": False, "error": "Anfrage zu groß"})
            body = json.loads(self.rfile.read(n) or "{}")
            if not isinstance(body, dict): raise ValueError("JSON-Objekt erwartet")
            log(f"{self.client_address[0]}: {self.path} {json.dumps(body)[:200]}")
            res = action(body)
        except KeyError as e: return self._json(400, {"ok": False, "error": f"Feld {e} fehlt"})
        except Exception as e:
            log(f"{self.path}: {e}")
            return self._json(400, {"ok": False, "error": str(e)})
        self._json(200, res)
    def do_GET(self):
        if not self._auth(): return
        with lock:
            if self.path == "/stats": raw = json.dumps({"live": live, "slow": slow}).encode()
            elif self.path == "/history": raw = json.dumps(history).encode()
            else: raw = None
        if raw is None: return self._empty(404)
        self._json(200, raw)

class Server(ThreadingHTTPServer):
    """At most MAX_CONN requests at once; more are dropped instead of piling up threads on the hypervisor."""
    MAX_CONN = 32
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
    def handle_error(self, request, addr):  # client went away: one line instead of a traceback
        log(f"{addr[0]}: {sys.exc_info()[1]!r}")

ACTION_WAIT = 30
def _own_unit(cmd):
    """Run cmd as its own transient systemd unit: QEMU inherits namespaces and limits from whoever starts it, so
    it must not start inside this service's sandbox – and must survive a restart of this agent."""
    if os.path.isdir("/run/systemd/system") and shutil.which("systemd-run"):
        return ["systemd-run", "--quiet", "--collect", "--wait", "--pipe", "--service-type=exec", "--", *cmd]
    return cmd

def guest_action(body):
    """Start/stop/shutdown/reboot a VM or LXC via the Proxmox API.
    pvesh waits until the task is done and prints its log first; a shutdown can take minutes. After ACTION_WAIT
    seconds the answer is "pending" and the task goes on."""
    vmid, typ, op = int(body["vmid"]), body["type"], body["op"]
    if typ not in ("qemu", "lxc") or op not in GUEST_OPS or not (100 <= vmid < 1000000000):
        raise ValueError("invalid action")
    node = body.get("node") or socket.gethostname()
    if not isinstance(node, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,62}", node): raise ValueError("invalid node name")
    cmd = _own_unit(["pvesh", "create", f"/nodes/{node}/{typ}/{vmid}/status/{op}", "--output-format", "json"])
    out, err = tempfile.TemporaryFile("w+", errors="replace"), tempfile.TemporaryFile("w+", errors="replace")
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out, stderr=err, start_new_session=True)
    try: p.wait(ACTION_WAIT)
    except subprocess.TimeoutExpired:
        def later():
            with out, err:
                code = p.wait()
                if code: err.seek(0); log(f"{typ} {vmid} {op}: Fehler {code}: {err.read()[-300:].strip()}")
        threading.Thread(target=later, daemon=True).start()
        return {"ok": True, "task": None, "pending": True}
    with out, err:
        out.seek(0); err.seek(0)
        o, e = out.read(), err.read()
    if p.returncode: raise RuntimeError(e.strip()[-300:] or o.strip()[-300:] or f"pvesh: Fehler {p.returncode}")
    m = re.findall(r"UPID:[^\s\"]+", o)
    return {"ok": True, "task": m[-1] if m else None}

def wake(body):
    """Wake-on-LAN magic packet from this host's LAN interface (containers cannot broadcast into the LAN)."""
    mac = re.sub(r"[:-]", "", str(body.get("mac", "")))
    if not re.fullmatch(r"[0-9a-fA-F]{12}", mac): raise ValueError("invalid MAC address")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        s.bind((BIND or "0.0.0.0", 0))  # the bound address decides which interface sends the broadcast
        for port in (9, 7): s.sendto(b"\xff" * 6 + bytes.fromhex(mac) * 16, ("255.255.255.255", port))
    return {"ok": True}

if __name__ == "__main__":
    BIND = BIND or default_bind()
    threading.Thread(target=sampler, daemon=True).start()
    threading.Thread(target=slow_loop, daemon=True).start()
    log(f"lauscht auf {BIND}:{PORT}, Aktionen {'an' if ACTION_TOKEN else 'aus'}")
    Server((BIND, PORT), H).serve_forever()
