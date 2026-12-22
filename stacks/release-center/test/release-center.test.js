// node --test   – startet den echten Server gegen ein nachgestelltes Forgejo und ein lokales "GitHub".
// Mit echtem gitleaks: GITLEAKS_BIN=/pfad/zu/gitleaks node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-test-'));
const P = (...a) => path.join(root, ...a);
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
const wait = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const r = await fn(); if (r) return r; if (Date.now() - t > ms) throw new Error('Zeit abgelaufen: ' + fn); await new Promise(r => setTimeout(r, 100)); } };

// ---- gitleaks: das echte Programm oder ein Ersatz mit demselben Verhalten (Bericht nicht schreibbar -> Abbruch)
fs.mkdirSync(P('bin'));
if (process.env.GITLEAKS_BIN) fs.symlinkSync(process.env.GITLEAKS_BIN, P('bin', 'gitleaks'));
else fs.writeFileSync(P('bin', 'gitleaks'), `#!${process.execPath}
const fs = require('fs'), cp = require('child_process'), a = process.argv.slice(2);
const rep = a[a.indexOf('--report-path') + 1], out = [];
const hit = (File, Commit) => out.push({ RuleID: 'github-pat', File, StartLine: 1, Description: 'PAT', Commit });
if (a[0] === 'dir') for (const f of fs.readdirSync(a[1])) { if (f !== '.git' && /ghp_\\w{36}/.test(fs.readFileSync(a[1] + '/' + f, 'utf8'))) hit(a[1] + '/' + f, ''); }
else for (const c of cp.execFileSync('git', ['-C', a[1], 'log', '-p', '--format=@%H', a[a.indexOf('--log-opts') + 1]], { encoding: 'utf8' }).split(/^@(?=[0-9a-f]{40}$)/m)) { if (/^\\+.*ghp_\\w{36}/m.test(c)) hit(/^\\+\\+\\+ b\\/(.*)/m.exec(c)[1], c.slice(0, 40)); }
fs.writeFileSync(rep, JSON.stringify(out));
`, { mode: 0o755 });
const SECRET = 'GITHUB_TOKEN=ghp_' + 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cD1fG3hJ5'; // erfunden

// ---- Projekt
const src = P('src'); fs.mkdirSync(src); git(src, 'init', '-q', '-b', 'main');
const commit = (file, text, msg) => { if (text === null) fs.rmSync(path.join(src, file)); else fs.writeFileSync(path.join(src, file), text); git(src, 'add', '-A'); git(src, 'commit', '-qm', msg); return git(src, 'rev-parse', 'HEAD'); };
const bare = P('forgejo', 'me', 'proj.git'); fs.mkdirSync(path.dirname(bare), { recursive: true });
execFileSync('git', ['clone', '-q', '--bare', src, bare], { stdio: 'ignore' });
const publish = () => { git(src, 'push', '-q', '--all', bare); git(src, 'push', '-q', '--tags', bare); execFileSync('git', ['-C', bare, 'update-server-info']); };
const ghRepo = P('github', 'me', 'proj.git'); fs.mkdirSync(ghRepo, { recursive: true }); execFileSync('git', ['init', '-q', '--bare', ghRepo]);

let runs = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), J = (o, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/gh/repos/me/proj') return J({ name: 'proj' });
  if (!req.headers.authorization) return J({}, 401);
  if (u.pathname === '/api/v1/user/repos') return J(u.searchParams.get('page') === '1' ? [{ name: 'aus', full_name: 'me/aus' }, { name: 'proj', full_name: 'me/proj' }] : []);
  if (u.pathname === '/api/v1/repos/me/proj/actions/runs') return J({ workflow_runs: runs });
  const f = P('forgejo', u.pathname); // Git über einfaches HTTP
  if (u.pathname.startsWith('/me/proj.git/') && fs.existsSync(f) && fs.statSync(f).isFile()) return res.end(fs.readFileSync(f));
  res.writeHead(404); res.end();
});
let child, base, out = '';
const DATA = P('data');
async function start(env = {}) {
  out = '';
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { PATH: P('bin') + ':' + process.env.PATH, HOME: root, DATA_DIR: DATA, POLL_SECONDS: '1',
    FORGEJO_URL: `http://127.0.0.1:${fake.address().port}`, FORGEJO_TOKEN: 'fj-geheim', GITHUB_USER: 'me', GITHUB_TOKEN: 'gh-geheim', GITHUB_API_URL: `http://127.0.0.1:${fake.address().port}/gh`, GITHUB_URL: 'file://' + P('github'),
    UI_USER: 'admin', UI_PASSWORD: 'pass:mit:doppelpunkt', ...env } });
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  base = `http://127.0.0.1:${env.PORT || ''}`;
  await wait(() => fetch(base + '/healthz').then(r => r.ok, () => false));
}
const stop = async () => { const p = new Promise(r => child.once('exit', r)); child.kill('SIGTERM'); return p; };
const freePort = () => new Promise(r => { const s = http.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(String(p))); }); });
const AUTH = { Authorization: 'Basic ' + Buffer.from('admin:pass:mit:doppelpunkt').toString('base64') };
const state = async () => (await fetch(base + '/api/state', { headers: AUTH })).json();
const item = async n => (await state()).items.find(i => i.runId === n);
const act = async (n, action, body = {}, headers = {}) => { const r = await fetch(`${base}/api/item/${encodeURIComponent('me/proj#' + n)}/${action}`, { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
const run = (id, sha) => ({ id, title: 'Commit ' + id, commit_sha: sha, prettyref: 'main', status: 'success', html_url: 'http://git.example/me/proj/actions/runs/' + id, stopped: new Date(2026, 0, id).toISOString() });

test.before(async () => { await new Promise(r => fake.listen(0, '127.0.0.1', r)); });
test.after(async () => { if (child?.exitCode === null) await stop(); fake.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('Secret-Scan findet Secrets im Stand und in der Historie, Push braucht Bestätigung', async () => {
  commit('a.txt', 'hallo\n', 'eins'); const s1 = commit('b.env', SECRET + '\n', 'secret'); publish(); runs = [run(1, s1)];
  await start({ PORT: await freePort() });
  const i1 = await wait(async () => { const i = await item(1); return i?.status === 'pending' && i; });
  assert.deepEqual(i1.secrets.map(s => s.file), ['b.env']); // früher: Bericht nicht schreibbar -> "keine Secrets"
  assert.match((await act(1, 'push')).error, /Secrets/);

  const s2 = commit('b.env', null, 'secret entfernt'); publish(); runs = [run(2, s2), ...runs];
  const i2 = await wait(async () => { const i = await item(2); return i?.status === 'pending' && i; });
  assert.equal(i2.secrets.length, 1); assert.match(i2.secrets[0].desc, /Historie/);
  assert.equal((await item(1)).status, 'superseded');
  assert.match((await act(1, 'push', { force: true })).error, /wartet nicht/);
});

test('Push: genau der geprüfte Commit, nur Tags aus dessen Historie, keine Tokens im Log', async () => {
  const sha = git(src, 'rev-parse', 'HEAD'); git(src, 'tag', 'v1');
  commit('c.txt', 'ungeprüft\n', 'noch nicht gebaut'); git(src, 'tag', 'v2-geheim'); publish();
  assert.equal((await act(2, 'push', { force: true })).ok, true);
  assert.equal(git(ghRepo, 'rev-parse', 'main'), sha);
  assert.equal(git(ghRepo, 'tag'), 'v1');
  assert.ok(!/(fj|gh)-geheim/.test(out), out);
});

test('Scan-Fehler gilt nie als "sauber"', async () => {
  const real = P('bin', 'gitleaks'), off = P('bin', 'aus');
  fs.renameSync(real, off); fs.writeFileSync(real, '#!/bin/sh\necho "FTL kaputt" >&2; exit 1\n', { mode: 0o755 });
  const s = git(src, 'rev-parse', 'HEAD'); runs = [run(3, s), ...runs];
  const i = await wait(async () => { const i = await item(3); return i?.status === 'error' && i; });
  assert.match(i.error, /Secret-Scan fehlgeschlagen/);
  assert.match((await act(3, 'push')).error, /nicht gelaufen/);
  fs.renameSync(off, real);
  await act(3, 'review');
  await wait(async () => (await item(3)).status === 'pending');
});

test('Anmeldung, fremde Seiten, kaputte Anfragen', async () => {
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await act(3, 'reject', {}, { 'Content-Type': 'text/plain' })).code, 403);
  assert.equal((await act(3, 'reject', {}, { 'Sec-Fetch-Site': 'cross-site' })).code, 403);
  const raw = p => new Promise((res, rej) => http.request(base, { path: p, headers: AUTH }, r => { r.resume(); res(r.statusCode); }).on('error', rej).end());
  assert.equal(await raw('//'), 404); assert.equal(await raw('/%'), 400); // früher: Absturz
  const bad = await fetch(base + '/api/item/__proto__/reject', { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(bad.status, 404);
  const r = await fetch(`${base}/api/item/${encodeURIComponent('me/proj#3')}/push`, { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(r.status, 400); // früher: Absturz
  assert.equal((await fetch(base + '/healthz')).status, 200);
  const page = await fetch(base + '/', { headers: AUTH }); assert.match(page.headers.get('content-security-policy'), /script-src 'sha256-/);
  let last; for (let i = 0; i < 21; i++) last = (await fetch(base + '/api/state', { headers: { Authorization: 'Basic eDp5', 'X-Forwarded-For': '192.0.2.7' } })).status;
  assert.equal(last, 429); assert.ok((await state()).items.length); // andere Clients sind nicht gesperrt
});

test('Neustart setzt abgebrochene Prüfungen fort; beschädigter Stand wird gesichert; ohne Passwort nur lesbar', async () => {
  assert.equal(await stop(), 0);
  const f = path.join(DATA, 'state.json'), s = JSON.parse(fs.readFileSync(f)); s.items['me/proj#3'].status = 'reviewing';
  delete s.items['me/proj#3'].scanned; fs.writeFileSync(f, JSON.stringify(s));
  await start({ PORT: await freePort() });
  await wait(async () => (await item(3)).status === 'pending');
  await stop(); fs.writeFileSync(f, '{"items": {'); runs = [];
  await start({ PORT: await freePort(), UI_PASSWORD: '' });
  assert.ok(fs.readdirSync(DATA).some(n => n.startsWith('state.json.kaputt-')));
  assert.equal((await state()).readOnly, true);
  assert.equal((await act(3, 'push')).code, 403);
});

test('Telegram: nur freigeschaltete Chats, lange Repo-Namen, Ersatz ohne HTML, Pause bei Fehlern', async () => {
  await stop();
  const name = 'me/' + 'langer-name-'.repeat(6) + 'x', id = name + '#1', sent = [], updates = [];
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ repos: {}, items: { [id]: { id, repo: name, runId: 1, sha: 'a'.repeat(40), title: '<t>', branch: 'main', runUrl: 'http://git.example/x', created: 1, status: 'pending', scanned: true, secrets: [], ai: { verdict: 'ok', summary: '&'.repeat(3000), findings: [] } } } }));
  let polls = 0;
  const bot = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c; b = JSON.parse(b);
    const m = req.url.split('/').pop(); let r = { ok: true, result: [] };
    if (m === 'getUpdates') { polls++; r = polls === 1 ? { ok: true, result: updates } : { ok: false, error_code: 409, description: 'Conflict' }; }
    else { sent.push([m, b]); if (b.parse_mode && b.text?.includes('/pending')) r = { ok: false, description: "Bad Request: can't parse entities" }; }
    res.end(JSON.stringify(r));
  });
  await new Promise(r => bot.listen(0, '127.0.0.1', r));
  fs.writeFileSync(P('stub.js'), `const f = fetch; globalThis.fetch = (u, o) => f(String(u).replace('https://api.telegram.org', 'http://127.0.0.1:${bot.address().port}'), o);`);
  const msg = (chat, text) => ({ update_id: updates.length + 1, message: { chat: { id: chat }, text } });
  updates.push(msg(666, '/pending'), msg(7, '/pending'), msg(7, '/help'));
  try {
    await start({ PORT: await freePort(), TELEGRAM_BOT_TOKEN: 'tg-geheim', TELEGRAM_CHAT_ID: '7', NODE_OPTIONS: '--require ' + P('stub.js') });
    await wait(() => sent.some(([, b]) => b.text?.includes('/pending') && !b.parse_mode));
    assert.match(sent.find(([, b]) => String(b.chat_id) === '666')[1].text, /Nicht freigeschaltet/);
    const card = sent.find(([, b]) => b.reply_markup)[1];
    assert.ok(card.text.length <= 4096);
    for (const btn of card.reply_markup.inline_keyboard.flat()) assert.ok(!btn.callback_data || Buffer.byteLength(btn.callback_data + '|fprivate') <= 64);
    await new Promise(r => setTimeout(r, 1500)); assert.ok(polls <= 2, `${polls} Abfragen`); // früher: Endlosschleife ohne Pause
    assert.ok(!out.includes('tg-geheim'));
    await stop();
    // Knopf drücken
    polls = 0; updates.length = 0; updates.push({ update_id: 9, callback_query: { id: 'q', data: card.reply_markup.inline_keyboard[0][1].callback_data, message: { message_id: 1, chat: { id: 7 } } } });
    await start({ PORT: await freePort(), TELEGRAM_BOT_TOKEN: 'tg-geheim', TELEGRAM_CHAT_ID: '7', NODE_OPTIONS: '--require ' + P('stub.js') });
    await wait(async () => (await state()).items.find(i => i.id === id).status === 'rejected');
  } finally { bot.close(); bot.closeAllConnections(); }
});
