// Release-Center: watches Forgejo Actions runs, reviews each successful build
// (gitleaks secret scan + Groq LLM review) and pushes approved commits to GitHub.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const E = process.env;
const CFG = {
  port: +E.PORT || 3000,
  data: E.DATA_DIR || '/data',
  forgejo: (E.FORGEJO_URL || 'http://forgejo:3000').replace(/\/$/, ''),
  forgejoPublic: (E.FORGEJO_PUBLIC_URL || E.FORGEJO_URL || '').replace(/\/$/, ''),
  forgejoToken: E.FORGEJO_TOKEN || '',
  groqKey: E.GROQ_API_KEY || '',
  groqModel: E.GROQ_MODEL || 'openai/gpt-oss-120b',
  ghUser: E.GITHUB_USER || '',
  ghToken: E.GITHUB_TOKEN || '',
  ghApi: (E.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
  ghUrl: (E.GITHUB_URL || 'https://github.com').replace(/\/$/, ''),
  uiUser: E.UI_USER || '',
  uiPass: E.UI_PASSWORD || '',
  buildsPath: E.BUILDS_HINT || 'NAS: PVE-Volume1/builds',
  pollMs: (+E.POLL_SECONDS || 60) * 1000,
  telegramToken: E.TELEGRAM_BOT_TOKEN || '',
  telegramChat: E.TELEGRAM_CHAT_ID || '',
};
const STATE_FILE = path.join(CFG.data, 'state.json');
const CACHE = path.join(CFG.data, 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const log = (...a) => console.log(new Date().toISOString(), ...a);
let state = { items: {}, repos: {} };
try {
  const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (!j || typeof j !== 'object') throw new SyntaxError('kein Objekt');
  state = { ...state, ...j };
} catch (e) {
  if (e instanceof SyntaxError) { // keep the damaged file: it knows what was pushed already
    const bak = `${STATE_FILE}.kaputt-${Date.now()}`; fs.renameSync(STATE_FILE, bak); log('state.json ist beschädigt, gesichert als', bak);
  } else if (e.code !== 'ENOENT') throw e;
}
// Never throws: a full disk must not end the process in the middle of a push. /healthz reports it, poll() tries again.
let saveError = null;
function save() {
  try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 1), { mode: 0o600 }); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); saveError = null; }
  catch (e) { saveError = e.message; log('SPEICHERN FEHLGESCHLAGEN:', e.message); }
}

const sh = (cmd, args, opts = {}) => new Promise((res, rej) => execFile(cmd, args, { maxBuffer: 64 << 20, timeout: 300000, ...opts },
  (e, out, err) => e && !opts.allowFail ? rej(new Error((String(err).trim() || (e.killed ? `${cmd}: Zeitüberschreitung` : e.message)).replace(/https?:\/\/[^@\s/]+@/g, 'https://***@').trim().slice(-600))) : res({ out: String(out), err: String(err), code: e ? e.code : 0 })));

async function fj(p, opts = {}) {
  const r = await fetch(CFG.forgejo + '/api/v1' + p, { ...opts, headers: { Authorization: 'token ' + CFG.forgejoToken, 'Content-Type': 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Forgejo ${p}: ${r.status}`);
  return r.json();
}
async function gh(p, opts = {}) {
  const r = await fetch(CFG.ghApi + p, { ...opts, headers: { Authorization: 'Bearer ' + CFG.ghToken, Accept: 'application/vnd.github+json', 'User-Agent': 'homelab-release-center', ...(opts.headers || {}) }, signal: AbortSignal.timeout(30000) });
  return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
}

// ---------- local mirror of a Forgejo repo (for diffs, scans and pushing)
// Tokens go to git through the environment: arguments are visible to every process on the host.
const gitAuth = (base, header) => ({ env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${base}/.extraHeader`, GIT_CONFIG_VALUE_0: 'Authorization: ' + header } });
// one git job per repo at a time (review and push share the mirror)
const repoLocks = {};
function withRepo(full, fn) {
  const run = (repoLocks[full] || Promise.resolve()).then(fn);
  repoLocks[full] = run.catch(() => {});
  return run;
}
async function mirror(full) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(full)) throw new Error('Ungültiger Repo-Name: ' + full);
  const dir = path.join(CACHE, full.replace('/', '__') + '.git');
  const auth = gitAuth(CFG.forgejo, 'token ' + CFG.forgejoToken);
  if (!fs.existsSync(dir)) { // clone next to it and rename, so an aborted clone never counts as a mirror
    fs.rmSync(dir + '.tmp', { recursive: true, force: true });
    await sh('git', ['clone', '--mirror', '--quiet', `${CFG.forgejo}/${full}.git`, dir + '.tmp'], auth);
    fs.renameSync(dir + '.tmp', dir);
  } else await sh('git', ['-C', dir, 'remote', 'update', '--prune'], auth);
  return dir;
}
// gitleaks run; throws if the scan did not really happen ("no report" must never look like "no secrets")
async function gitleaks(args, key) {
  const rep = path.join(CACHE, `gl-${key}.json`);
  fs.rmSync(rep, { force: true });
  try {
    const r = await sh('gitleaks', [...args, '--no-banner', '--no-color', '--redact', '--report-format', 'json', '--report-path', rep, '--exit-code', '0'], { allowFail: true });
    let leaks; try { leaks = JSON.parse(fs.readFileSync(rep, 'utf8')); } catch {}
    if (r.code !== 0 || !Array.isArray(leaks) || /\b(ERR|FTL)\b/.test(r.err)) throw new Error('Secret-Scan fehlgeschlagen: ' + r.err.trim().slice(-300));
    return leaks;
  } finally { fs.rmSync(rep, { force: true }); }
}
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// ---------- review = gitleaks + LLM
// reviews run one after another – they share the Groq rate limit
let reviewChain = Promise.resolve();
const active = new Set(); // ids that are queued or being reviewed in this process
function review(item) {
  if (active.has(item.id)) return;
  active.add(item.id);
  item.status = 'queued'; item.error = null; item.progress = 'wartet auf freie KI'; save();
  reviewChain = reviewChain.then(() => reviewNow(item)).catch(e => log('review', item.repo, e.message)).finally(() => active.delete(item.id));
}
async function reviewNow(item) {
  if (item.status !== 'queued') return; // replaced by a newer build or rejected while waiting
  item.status = 'reviewing'; item.error = null; item.progress = null; item.scanned = false; item.secrets = null; item.ai = null; save();
  try {
    if (!/^[0-9a-f]{40,64}$/.test(item.sha)) throw new Error('Ungültige Commit-ID');
    const { diff, stat, hasBase } = await withRepo(item.repo, () => inspect(item));
    // LLM review – Groq free tier allows ~8k tokens/min, so big diffs are reviewed in chunks
    let ai;
    if (!CFG.groqKey) ai = { verdict: 'warn', summary: 'Keine KI konfiguriert (GROQ_API_KEY fehlt).', findings: [] };
    else if (!diff.trim()) ai = { verdict: 'ok', summary: 'Keine Änderungen seit dem letzten GitHub-Push – nichts zu prüfen.', findings: [], model: CFG.groqModel, chunks: 0 };
    else ai = await aiReview(item, diff, stat, hasBase);
    if (item.secrets.length && ai.verdict === 'ok') ai.verdict = 'warn';
    item.ai = ai; item.progress = null; item.reviewedAt = Date.now();
    if (item.status !== 'reviewing') return save(); // rejected or replaced in the meantime
    item.status = 'pending';
    writeReport(item);
    log('reviewed', item.repo, item.sha.slice(0, 7), ai.verdict, 'secrets:', item.secrets.length);
    notifyItem(item);
  } catch (e) {
    item.progress = null; item.error = e.message; if (item.status === 'reviewing') item.status = 'error';
    log('review failed', item.repo, e.message);
  }
  save();
}
// diff + secret scan of what would be pushed: the files of the commit AND all commits GitHub does not have yet
// (a password that was committed and removed again would be public in the history)
async function inspect(item) {
  const dir = await mirror(item.repo);
  const key = crypto.createHash('sha1').update(item.id).digest('hex').slice(0, 16);
  const base = state.repos[item.repo]?.pushedSha;
  const hasBase = !!base && (await sh('git', ['-C', dir, 'cat-file', '-e', base + '^{commit}'], { allowFail: true })).code === 0;
  const from = hasBase ? base : EMPTY_TREE;
  const stat = (await sh('git', ['-C', dir, 'diff', '--stat', '--stat-width=120', from, item.sha])).out;
  const diff = (await sh('git', ['-C', dir, 'diff', '--no-color', '--no-ext-diff', '-U3', from, item.sha, '--', '.', ':(exclude)*.lock', ':(exclude)package-lock.json', ':(exclude)*.min.js', ':(exclude)*.svg'])).out;
  item.diffStat = stat.trim().split('\n').slice(-1)[0] || '';
  item.base = hasBase ? base : null;

  const wt = path.join(CACHE, 'wt-' + key);
  let leaks;
  try {
    fs.rmSync(wt, { recursive: true, force: true });
    await sh('git', ['-C', dir, 'worktree', 'add', '--detach', '--force', wt, item.sha]);
    leaks = await gitleaks(['dir', wt], key);
    const range = hasBase ? `${base}..${item.sha}` : item.sha;
    if (+(await sh('git', ['-C', dir, 'rev-list', '--count', range])).out > 0) {
      const seen = new Set(leaks.map(l => l.RuleID + (l.File || '').replace(wt + '/', '')));
      leaks.push(...(await gitleaks(['git', dir, '--log-opts', range], key)).filter(l => !seen.has(l.RuleID + l.File)));
    }
  } finally {
    await sh('git', ['-C', dir, 'worktree', 'remove', '--force', wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
  item.secrets = leaks.slice(0, 200).map(l => ({ file: (l.File || '').replace(wt + '/', ''), line: l.StartLine, rule: l.RuleID,
    desc: (l.Commit ? `nur in der Historie, Commit ${l.Commit.slice(0, 8)}: ` : '') + (l.Description || '') }));
  item.scanned = true;
  return { diff, stat, hasBase };
}
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));


// ---------- Groq review with chunking + rate-limit handling
const CHUNK = +E.AI_CHUNK_CHARS || 14000, MAX_CHUNKS = +E.AI_MAX_CHUNKS || 8;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function groq(messages, maxTokens = 1500) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + CFG.groqKey, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(120000),
      body: JSON.stringify({ model: CFG.groqModel, temperature: 0.1, max_tokens: maxTokens, response_format: { type: 'json_object' }, messages }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return JSON.parse(j.choices[0].message.content);
    const msg = j.error?.message || String(r.status);
    if (r.status === 429 || /rate limit|try again/i.test(msg)) {
      const m = /try again in ([\d.]+)(ms|s|m)/i.exec(msg); const wait = m ? (+m[1]) * ({ ms: 1, s: 1000, m: 60000 }[m[2]]) : 30000;
      log('groq rate limit, warte', Math.round(wait / 1000), 's'); await sleep(Math.min(wait + 1500, 90000)); continue;
    }
    throw new Error('Groq: ' + msg);
  }
  throw new Error('Groq: zu viele Rate-Limit-Versuche');
}
const SYS = `Du bist ein strenger Code-Reviewer für ein privates Homelab-Projekt, das gleich auf GitHub veröffentlicht werden soll.
Prüfe auf: 1) Secrets/Passwörter/Tokens/API-Keys/private Zugangsdaten, 2) Sicherheitslücken (Injection, unsichere Defaults, offene Ports ohne Auth, curl|bash), 3) offensichtliche Bugs, 4) ob es sinnvoll zum Veröffentlichen ist.
Platzhalter wie __RANDOM__, \${VAR}, leere Werte in *.env.example und private LAN-IPs sind KEINE Secrets.
Antworte NUR als JSON: {"verdict":"ok"|"warn"|"block","summary":"2-3 Sätze auf Deutsch","findings":[{"severity":"hoch"|"mittel"|"niedrig","file":"pfad","line":0,"text":"kurz auf Deutsch"}]}.
"block" nur bei echten Secrets oder schweren Sicherheitsproblemen. Maximal 8 Findings.`;
async function aiReview(item, diff, stat, hasBase) {
  // split per file, code/config first, docs last; pack into chunks
  const files = diff.split(/(?=^diff --git )/m).filter(Boolean);
  const isDoc = f => /^diff --git a\/\S+\.(md|txt)\b/.test(f);
  files.sort((a, b) => isDoc(a) - isDoc(b));
  const chunks = []; let cur = '';
  for (let f of files) {
    if (f.length > CHUNK) f = f.slice(0, CHUNK) + '\n[... Datei gekürzt ...]\n';
    if (cur.length + f.length > CHUNK) { chunks.push(cur); cur = ''; }
    cur += f;
  }
  if (cur) chunks.push(cur);
  const skipped = Math.max(0, chunks.length - MAX_CHUNKS);
  const todo = chunks.slice(0, MAX_CHUNKS);
  const head = `Repository: ${item.repo}\nCommit: ${item.title}\nÄnderungen: ${hasBase ? 'seit letztem GitHub-Push' : 'kompletter Stand (noch nie gepusht)'}\nGitleaks-Treffer: ${item.secrets.length ? JSON.stringify(item.secrets.slice(0, 20)) : 'keine'}\n`;
  const parts = [];
  for (let i = 0; i < todo.length; i++) {
    item.progress = `KI prüft Teil ${i + 1}/${todo.length}`; save();
    const res = await groq([{ role: 'system', content: SYS }, { role: 'user', content: `${head}Teil ${i + 1} von ${todo.length}${i === 0 ? `\nDIFF-STAT:\n${stat.slice(-1500)}` : ''}\n\nDIFF:\n${todo[i]}` }]);
    parts.push(res);
  }
  // the model's answer is untrusted: unknown verdicts count as "warn", everything else becomes plain text/numbers
  const rank = { ok: 0, warn: 1, block: 2 };
  const verdict = parts.map(p => Object.hasOwn(rank, p?.verdict) ? p.verdict : 'warn').reduce((v, x) => rank[x] > rank[v] ? x : v, 'ok');
  let findings = parts.flatMap(p => Array.isArray(p?.findings) ? p.findings : []).filter(f => f && typeof f === 'object')
    .map(f => ({ severity: ['hoch', 'mittel', 'niedrig'].includes(f.severity) ? f.severity : 'mittel', file: String(f.file ?? '').slice(0, 200), line: Number.isInteger(+f.line) ? +f.line : 0, text: String(f.text ?? '').slice(0, 500) }));
  const sev = { hoch: 0, mittel: 1, niedrig: 2 }; findings.sort((a, b) => (sev[a.severity] ?? 3) - (sev[b.severity] ?? 3)); findings = findings.slice(0, 12);
  let summary = parts[0]?.summary || '';
  if (parts.length > 1) {
    item.progress = 'KI fasst zusammen'; save();
    try {
      const m = await groq([{ role: 'system', content: 'Fasse mehrere Teil-Reviews eines Repositories zu EINEM Urteil zusammen. Antworte NUR als JSON {"summary":"3-4 Sätze auf Deutsch"}.' },
        { role: 'user', content: JSON.stringify(parts.map(p => ({ verdict: p.verdict, summary: p.summary }))) }], 600);
      summary = m.summary || summary;
    } catch { summary = parts.map(p => p.summary).join(' '); }
  }
  item.progress = null;
  return { verdict, summary: String(summary).slice(0, 2000) + (skipped ? ` (Hinweis: ${skipped} weitere Teile wurden aus Zeitgründen nicht von der KI geprüft – gitleaks hat alles geprüft.)` : ''),
    findings, model: CFG.groqModel, chunks: todo.length, skipped };
}


// ---------- Befunde in den Projektordner (Workspace) schreiben – für die KI im Editor
// Ohne Commit (sonst neuer Build -> neue Prüfung -> Schleife); .review/ wird per .git/info/exclude ignoriert.
const WORKSPACE = E.WORKSPACE_DIR || '';
function workspaceFor(full) {
  if (!WORKSPACE || !fs.existsSync(WORKSPACE)) return null;
  const want = '/' + full.toLowerCase() + '.git';
  for (const d of fs.readdirSync(WORKSPACE)) {
    try {
      const cfg = fs.readFileSync(path.join(WORKSPACE, d, '.git', 'config'), 'utf8').toLowerCase();
      const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(cfg);
      if (m && (m[1].endsWith(want) || m[1].endsWith(want.replace(/\.git$/, '')))) return path.join(WORKSPACE, d);
    } catch {}
  }
  return null;
}
function writeReport(item) {
  try {
    const dir = workspaceFor(item.repo); if (!dir) return null;
    const rd = path.join(dir, '.review'); fs.mkdirSync(rd, { recursive: true });
    if (fs.lstatSync(rd).isSymbolicLink()) throw new Error('.review ist ein Link – Befunde werden nicht geschrieben');
    const ex = path.join(dir, '.git', 'info', 'exclude');
    try { const t = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : ''; if (!t.includes('.review/')) fs.appendFileSync(ex, (t.endsWith('\n') || !t ? '' : '\n') + '.review/\n'); } catch {}
    const a = item.ai || {}, f = a.findings || [], sec = item.secrets || [];
    const when = new Date(item.reviewedAt || Date.now()).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' });
    const md = `# Review-Befunde – ${item.repo}

> Automatisch erzeugt vom Release-Center (${when}). Diese Datei wird **nicht** committet (\`.git/info/exclude\`).

| | |
|---|---|
| Commit | \`${item.sha.slice(0, 8)}\` – ${item.title} |
| KI-Urteil | ${{ ok: '✅ ok', warn: '⚠️ prüfen', block: '⛔ nicht pushen' }[a.verdict] || '–'} (${a.model || 'keine KI'}${a.skipped ? `, ${a.skipped} Teile nicht von der KI geprüft` : ''}) |
| gitleaks | ${sec.length ? `🔑 ${sec.length} mögliche Secrets` : 'keine Secrets'} |

## Zusammenfassung

${a.summary || '–'}

## Befunde

${f.length ? f.map((x, i) => `${i + 1}. **[${x.severity || '?'}]** \`${x.file || '?'}${x.line ? ':' + x.line : ''}\` – ${x.text}`).join('\n') : 'Keine.'}
${sec.length ? `\n## gitleaks\n\n${sec.map(s => `- \`${s.file}:${s.line}\` – ${s.rule} (${s.desc || ''})`).join('\n')}\n` : ''}
## Auftrag an die KI im Editor

1. Gehe die Befunde oben der Reihe nach durch und prüfe jeden **im echten Code** – die Review-KI hat nur einen Diff gesehen und kann sich irren.
2. Behebe echte Probleme mit möglichst kleinen, sauberen Änderungen. Keine neuen Abhängigkeiten ohne Grund.
3. Ist ein Befund ein Fehlalarm oder eine bewusste Design-Entscheidung, ändere nichts, sondern notiere es unten unter „Bewertung“ mit kurzer Begründung.
4. Niemals echte Passwörter/Tokens in Dateien schreiben – Werte gehören in \`.env\` (nicht im Repo) bzw. \`*.env.example\` mit Platzhaltern.
5. Am Ende: Build lokal testen (falls möglich), dann committen und pushen – das Release-Center prüft automatisch neu.

## Bewertung (von der Editor-KI auszufüllen)

`;
    fs.writeFileSync(path.join(rd, 'REVIEW.md'), md);
    fs.writeFileSync(path.join(rd, 'review.json'), JSON.stringify({ repo: item.repo, sha: item.sha, title: item.title, verdict: a.verdict, summary: a.summary, findings: f, secrets: sec, reviewedAt: item.reviewedAt }, null, 2));
    item.reportPath = path.join(path.basename(dir), '.review', 'REVIEW.md');
    return item.reportPath;
  } catch (e) { log('report', e.message); return null; }
}

// ---------- push to GitHub
const pushing = new Set();
async function push(item, opts) {
  if (pushing.has(item.repo)) throw new Error('Für dieses Projekt läuft schon ein Push.');
  pushing.add(item.repo);
  try { return await withRepo(item.repo, () => pushNow(item, opts || {})); } finally { pushing.delete(item.repo); }
}
async function pushNow(item, { visibility, ghName, force }) {
  if (!CFG.ghUser || !CFG.ghToken) throw new Error('GitHub ist nicht verbunden (GITHUB_USER / GITHUB_TOKEN fehlen).');
  if (!['pending', 'error'].includes(item.status)) throw new Error('Dieser Build wartet nicht auf Freigabe – bei Bedarf zuerst „Neu prüfen“.');
  if (!item.scanned && !force) throw new Error('Der Secret-Scan ist für diesen Build nicht gelaufen – „Neu prüfen“ oder „trotzdem pushen“ bestätigen.');
  if (item.secrets?.length && !force) throw new Error('Gitleaks hat mögliche Secrets gefunden – erst bereinigen oder „trotzdem pushen“ bestätigen.');
  if (item.ai?.verdict === 'block' && !force) throw new Error('Die KI rät vom Pushen ab – „trotzdem pushen“ bestätigen.');
  const name = String(ghName || state.repos[item.repo]?.ghName || item.repo.split('/')[1]).replace(/[^\w.-]/g, '-');
  if (/^\.*$/.test(name)) throw new Error('Ungültiger GitHub-Name');
  let r = await gh(`/repos/${CFG.ghUser}/${name}`);
  if (r.status === 404) {
    const forgejoRepo = await fj(`/repos/${item.repo}`).catch(() => ({}));
    r = await gh('/user/repos', { method: 'POST', body: JSON.stringify({ name, private: visibility !== 'public', description: forgejoRepo.description || '', auto_init: false }) });
    if (r.status >= 300) throw new Error('GitHub-Repo anlegen fehlgeschlagen: ' + (r.body?.message || r.status));
    log('created github repo', name, visibility);
  } else if (r.status >= 300) throw new Error('GitHub: ' + (r.body?.message || r.status));
  const dir = await mirror(item.repo);
  const branch = item.branch || 'main';
  await sh('git', ['check-ref-format', `refs/heads/${branch}`]).catch(() => { throw new Error('Ungültiger Branch-Name: ' + branch); });
  const url = `${CFG.ghUrl}/${CFG.ghUser}/${name}.git`;
  const auth = gitAuth(CFG.ghUrl, 'Basic ' + Buffer.from('x-access-token:' + CFG.ghToken).toString('base64'));
  await sh('git', ['-C', dir, 'push', ...(force === 'history' ? ['--force'] : []), url, `${item.sha}:refs/heads/${branch}`], auth);
  // only tags inside the approved history – "--tags" would also publish commits nobody has reviewed
  const tags = (await sh('git', ['-C', dir, 'tag', '--merged', item.sha])).out.split('\n').filter(Boolean).map(t => `refs/tags/${t}`);
  if (tags.length) { const t = await sh('git', ['-C', dir, 'push', url, ...tags], { ...auth, allowFail: true }); if (t.code) log('Tags nicht (alle) gepusht:', t.err.trim().slice(-200)); }
  state.repos[item.repo] = { ...(state.repos[item.repo] || {}), pushedSha: item.sha, ghName: name, pushedAt: Date.now() };
  item.status = 'pushed'; item.pushedAt = Date.now(); item.ghUrl = `${CFG.ghUrl}/${CFG.ghUser}/${name}`; item.error = null;
  // older pending builds of the same repo are superseded
  for (const o of Object.values(state.items)) if (o.repo === item.repo && o.status === 'pending' && o.created < item.created) o.status = 'superseded';
  save(); log('pushed', item.repo, '->', item.ghUrl);
  notify(`🚀 <b>${esc(item.repo.split('/')[1])}</b> ist auf GitHub: ${item.ghUrl}`);
}

// ---------- poll Forgejo for finished runs
async function allRepos() { // Forgejo limits a page to 50 by default
  const out = [];
  for (let page = 1; page <= 40; page++) {
    const l = await fj(`/user/repos?limit=50&page=${page}`);
    if (!l.length) break;
    out.push(...l);
  }
  return [...new Map(out.map(r => [r.full_name, r])).values()];
}
const OPEN = ['pending', 'error', 'queued', 'reviewing'];
async function pollRepo(repo) {
  const runs = (await fj(`/repos/${repo.full_name}/actions/runs?limit=5`)).workflow_runs || [];
  runs.sort((a, b) => a.id - b.id); // oldest first, so a newer build always replaces the older one
  for (const run of runs) {
    const id = `${repo.full_name}#${run.id}`;
    if (Object.hasOwn(state.items, id) || !['success', 'failure'].includes(run.status)) continue;
    const item = state.items[id] = { id, repo: repo.full_name, runId: run.id, title: run.title, sha: run.commit_sha, branch: run.prettyref || 'main',
      runUrl: run.html_url, build: run.status, created: Date.parse(run.stopped || run.updated) || Date.now(), status: run.status === 'success' ? 'queued' : 'failed' };
    save();
    if (run.status !== 'success') { notifyItem(item); continue; }
    for (const o of Object.values(state.items)) if (o.repo === item.repo && o.id !== id && OPEN.includes(o.status) && o.runId < item.runId) o.status = 'superseded';
    review(item);
  }
}
function prune(keep = 50) { // finished builds, per repo; keep has to stay above the 5 runs that are polled
  const by = {};
  for (const i of Object.values(state.items).sort((a, b) => b.created - a.created)) (by[i.repo] ??= []).push(i);
  for (const l of Object.values(by)) for (const i of l.slice(keep)) if (!OPEN.includes(i.status)) delete state.items[i.id];
}
async function poll() {
  if (saveError) save();
  try {
    for (const repo of await allRepos()) {
      try { await pollRepo(repo); }
      catch (e) { if (!/: 404$/.test(e.message)) log('poll', repo.full_name, e.message); } // 404: actions are off in this repo
    }
    prune();
  } catch (e) { log('poll', e.message); }
  setTimeout(poll, CFG.pollMs).unref();
}
// after a restart: continue reviews that were cut off; builds from versions without a working secret scan are checked again
function resume() {
  for (const i of Object.values(state.items).sort((a, b) => a.created - b.created))
    if (['queued', 'reviewing'].includes(i.status) || (i.status === 'pending' && !i.scanned)) review(i);
}

// ---------- Telegram-Bot: Steuerung von Release-Center + Forgejo (long polling, nur erlaubte Chats)
const TG_CHATS = String(CFG.telegramChat || '').split(',').map(s => s.trim()).filter(Boolean);
async function tg(method, body, timeout = 20000) {
  const send = async b => (await fetch(`https://api.telegram.org/bot${CFG.telegramToken}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), signal: AbortSignal.timeout(timeout) })).json();
  let j = await send(body);
  if (!j.ok && /parse entities/i.test(j.description || '')) j = await send({ ...body, parse_mode: undefined, text: body.text.replace(/<[^>]*>/g, '') });
  if (!j.ok && !/not modified/.test(j.description || '')) log('telegram', method, j.error_code, j.description);
  return j;
}
// callback_data may have 64 bytes at most – long repo names are replaced by a hash
const cbKey = id => Buffer.byteLength(id) <= 48 ? id : '~' + crypto.createHash('sha256').update(id).digest('hex').slice(0, 24);
const byKey = (keys, k) => keys.find(x => x === k || cbKey(x) === k);
const VERD_TG = { ok: '✅ Sieht gut aus', warn: '⚠️ Bitte prüfen', block: '⛔ Nicht pushen' };
const short = it => `<b>${esc(it.repo.split('/')[1])}</b> · <code>${esc(it.sha.slice(0, 7))}</code>`;
function itemText(it, details = false) {
  const st = { queued: '⏳ wartet auf Prüfung', reviewing: '🔍 wird geprüft', pending: '🟡 wartet auf Freigabe', pushed: '🚀 gepusht', rejected: '❌ abgelehnt', superseded: '↪️ ersetzt', failed: '💥 Build fehlgeschlagen', error: '⚠️ Prüfung fehlgeschlagen' }[it.status] || it.status;
  let t = `${short(it)}\n${esc(it.title)}\n${st}${it.progress ? ` (${esc(it.progress)})` : ''}`;
  if (it.ai) t += `\n\nKI: ${VERD_TG[it.ai.verdict] || it.ai.verdict}\n${esc(String(it.ai.summary).slice(0, details ? 1200 : 400))}`;
  if (['pending', 'error'].includes(it.status) && !it.scanned) t += '\n⚠️ Secret-Scan nicht gelaufen';
  if (it.secrets?.length) t += `\n🔑 gitleaks: ${it.secrets.length} mögliche Secrets`;
  if (details && it.ai?.findings?.length) t += '\n\n' + it.ai.findings.slice(0, 10).map(f => `• <i>${esc(f.severity)}</i> ${esc(f.file || '')}${f.line ? ':' + f.line : ''} – ${esc(String(f.text).slice(0, 200))}`).join('\n');
  if (details && it.secrets?.length) t += '\n\n' + it.secrets.slice(0, 8).map(s => `🔑 ${esc(s.file)}:${s.line} (${esc(s.rule)})`).join('\n');
  if (it.error) t += `\n\nFehler: ${esc(it.error.slice(0, 300))}`;
  if (it.reportPath && it.status === 'pending') t += `\n📝 Befunde: <code>workspace/${esc(it.reportPath)}</code>`;
  if (it.ghUrl) t += `\n${it.ghUrl}`;
  while (t.length > 4000) t = t.slice(0, t.lastIndexOf('\n')); // whole lines only, a cut tag would make Telegram reject it
  return t;
}
function itemKb(it) {
  const rows = [];
  if (['pending', 'error'].includes(it.status)) {
    rows.push([{ text: '🚀 Pushen', callback_data: `p|${cbKey(it.id)}` }, { text: '❌ Ablehnen', callback_data: `x|${cbKey(it.id)}` }]);
    rows.push([{ text: '🔄 Neu prüfen', callback_data: `r|${cbKey(it.id)}` }, { text: '📄 Details', callback_data: `d|${cbKey(it.id)}` }]);
  } else if (it.status === 'failed' || it.status === 'pushed') rows.push([{ text: '📄 Details', callback_data: `d|${cbKey(it.id)}` }]);
  rows.push([{ text: '🔗 Build-Log', url: (CFG.forgejoPublic || CFG.forgejo) + new URL(it.runUrl).pathname }]);
  return { inline_keyboard: rows };
}
async function notify(text, reply_markup) {
  if (!CFG.telegramToken || !TG_CHATS.length) return;
  for (const chat_id of TG_CHATS) { try { await tg('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) }); } catch (e) { log('telegram', e.message); } }
}
const notifyItem = it => notify(itemText(it), itemKb(it));

const HELP = `<b>git.local – Build &amp; Release</b>
/pending – Builds, die auf Freigabe warten
/builds – letzte Builds aller Projekte
/repos – Projekte (mit Knopf „Build starten“)
/run &lt;repo&gt; – Build manuell starten
/help – diese Hilfe

Nach jedem Build kommt eine Nachricht mit KI-Urteil und Knöpfen zum Pushen.`;

async function workflowsOf(full) {
  try { const l = await fj(`/repos/${full}/contents/.forgejo/workflows`); return l.filter(f => /\.ya?ml$/.test(f.name)).map(f => f.name); } catch { return []; }
}
async function runBuild(full) {
  const repo = await fj(`/repos/${full}`);
  const wfs = await workflowsOf(full);
  if (!wfs.length) return `Kein Workflow in ${full} (.forgejo/workflows fehlt).`;
  const done = [];
  for (const wf of wfs) {
    const r = await fetch(`${CFG.forgejo}/api/v1/repos/${full}/actions/workflows/${encodeURIComponent(wf)}/dispatches`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { Authorization: 'token ' + CFG.forgejoToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ ref: repo.default_branch || 'main' }) });
    done.push(`${wf}: ${r.ok ? 'gestartet ▶️' : 'nicht startbar (' + r.status + ', braucht „workflow_dispatch“)'}`);
  }
  return `<b>${esc(full)}</b>\n` + done.map(esc).join('\n');
}
async function findRepo(name) {
  const repos = await allRepos();
  return repos.find(r => r.name.toLowerCase() === name.toLowerCase() || r.full_name.toLowerCase() === name.toLowerCase());
}

async function onMessage(m) {
  const chat = String(m.chat.id), text = (m.text || '').trim();
  if (!TG_CHATS.includes(chat)) return tg('sendMessage', { chat_id: m.chat.id, text: `Nicht freigeschaltet. Deine Chat-ID: ${chat}` });
  const [cmd, ...args] = text.split(/\s+/); const c = cmd.replace(/@.*/, '').toLowerCase();
  const send = (t, kb) => tg('sendMessage', { chat_id: m.chat.id, text: t, parse_mode: 'HTML', disable_web_page_preview: true, ...(kb ? { reply_markup: kb } : {}) });
  if (c === '/start' || c === '/help') return send(HELP);
  if (c === '/pending') {
    const its = Object.values(state.items).filter(i => ['pending', 'error', 'queued', 'reviewing'].includes(i.status)).sort((a, b) => b.created - a.created);
    if (!its.length) return send('Nichts wartet auf Freigabe. ✨');
    for (const it of its.slice(0, 8)) await send(itemText(it), itemKb(it));
    return;
  }
  if (c === '/builds') {
    const repos = await allRepos(); const runs = [];
    for (const r of repos) for (const run of ((await fj(`/repos/${r.full_name}/actions/runs?limit=4`).catch(() => ({}))).workflow_runs || [])) runs.push({ repo: r.name, ...run });
    runs.sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
    const ic = { success: '✅', failure: '❌', running: '🔄', waiting: '⏳', cancelled: '⛔', blocked: '⏸' };
    return send('<b>Letzte Builds</b>\n' + runs.slice(0, 12).map(r => `${ic[r.status] || '•'} <b>${esc(r.repo)}</b> <code>${esc(r.commit_sha.slice(0, 7))}</code> ${esc(String(r.title).slice(0, 40))} · ${new Date(r.created).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Berlin' })}`).join('\n'));
  }
  if (c === '/repos') {
    const repos = await allRepos();
    const kb = { inline_keyboard: repos.map(r => [{ text: `▶️ ${r.name} bauen`, callback_data: `b|${cbKey(r.full_name)}` }]) };
    return send('<b>Projekte</b>\n' + repos.map(r => { const p = state.repos[r.full_name]; return `• <b>${esc(r.name)}</b>${p?.ghUrl || p?.ghName ? ` → github.com/${esc(CFG.ghUser)}/${esc(p.ghName)}` : ''}`; }).join('\n'), kb);
  }
  if (c === '/run') {
    if (!args[0]) return send('Benutzung: /run &lt;repo&gt;');
    const r = await findRepo(args[0]); if (!r) return send('Repo nicht gefunden.');
    return send(await runBuild(r.full_name));
  }
  return send(HELP);
}

function reject(it) { if (!OPEN.includes(it.status)) return false; it.status = 'rejected'; it.progress = null; save(); return true; }
async function onCallback(q) {
  const chat = String(q.message?.chat?.id);
  const answer = (text, alert = false) => tg('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: alert });
  if (!TG_CHATS.includes(chat)) return answer('Nicht freigeschaltet');
  const [a, key, extra] = String(q.data || '').split('|');
  if (a === 'n') return answer('Abgebrochen');
  if (a === 'b') {
    const id = byKey((await allRepos()).map(r => r.full_name), key); if (!id) return answer('Repo nicht gefunden', true);
    await answer('Starte Build …'); return tg('sendMessage', { chat_id: chat, text: await runBuild(id), parse_mode: 'HTML' }); }
  const id = byKey(Object.keys(state.items), key), it = id && state.items[id]; if (!it) return answer('Eintrag nicht mehr vorhanden', true);
  const edit = () => tg('editMessageText', { chat_id: chat, message_id: q.message.message_id, text: itemText(it), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: itemKb(it) }).catch(() => {});
  if (a === 'd') { await answer(''); return tg('sendMessage', { chat_id: chat, text: itemText(it, true), parse_mode: 'HTML', disable_web_page_preview: true }); }
  if (a === 'x') { if (!reject(it)) return answer('Schon erledigt', true); await answer('Abgelehnt'); return edit(); }
  if (a === 'r') { review(it); await answer('Neue Prüfung gestartet'); return edit(); }
  if (a === 'p') {
    const first = !state.repos[it.repo]?.pushedSha;
    if (first && !extra) {
      await answer('');
      return tg('sendMessage', { chat_id: chat, text: `${short(it)} wird ein <b>neues</b> GitHub-Repo. Sichtbarkeit?`, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🌍 Öffentlich', callback_data: `p|${cbKey(id)}|public` }, { text: '🔒 Privat', callback_data: `p|${cbKey(id)}|private` }]] } });
    }
    if ((it.secrets?.length || it.ai?.verdict === 'block' || !it.scanned) && !extra?.startsWith('f')) {
      await answer('');
      return tg('sendMessage', { chat_id: chat, text: `⚠️ ${short(it)}: ${it.secrets?.length ? `gitleaks fand ${it.secrets.length} mögliche Secrets` : !it.scanned ? 'der Secret-Scan ist nicht gelaufen' : 'die KI rät ab'}. Trotzdem pushen?`, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '⚠️ Trotzdem pushen', callback_data: `p|${cbKey(id)}|f${extra || ''}` }, { text: 'Abbrechen', callback_data: `n|${cbKey(id)}` }]] } });
    }
    await answer('Pushe …');
    try {
      const vis = (extra || '').replace(/^f/, '') || undefined;
      await push(it, { visibility: vis, force: extra?.startsWith('f') || undefined });
    } catch (e) { await tg('sendMessage', { chat_id: chat, text: `❌ Push fehlgeschlagen: ${esc(e.message).slice(0, 500)}`, parse_mode: 'HTML' }); }
    return;
  }
}

async function tgLoop() {
  if (!CFG.telegramToken) return;
  try {
    await tg('setMyCommands', { commands: [{ command: 'pending', description: 'Builds zur Freigabe' }, { command: 'builds', description: 'Letzte Builds' }, { command: 'repos', description: 'Projekte / Build starten' }, { command: 'run', description: 'Build starten: /run <repo>' }, { command: 'help', description: 'Hilfe' }] });
  } catch {}
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 65000);
      if (!r.ok) { await sleep(((r.parameters?.retry_after || 0) + 10) * 1000); continue; } // wrong token, second bot instance, rate limit
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        try { if (u.message) await onMessage(u.message); else if (u.callback_query) await onCallback(u.callback_query); }
        catch (e) { log('telegram handler', e.message); }
      }
    } catch (e) { log('telegram poll', e.message); await sleep(5000); }
  }
}

// ---------- HTTP
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const scriptHash = crypto.createHash('sha256').update(/<script>([\s\S]*?)<\/script>/.exec(INDEX)[1]).digest('base64');
const HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const sha = s => crypto.createHash('sha256').update(s).digest();
// login attempts: 20 wrong ones per minute and client (behind Caddy: X-Forwarded-For), then a pause
const fails = new Map();
function login(req, res) {
  const deny = (code, text, h = {}) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...h }); res.end(text); return false; };
  const ip = `${req.socket.remoteAddress}|${String(req.headers['x-forwarded-for'] || '').slice(-60)}`, now = Date.now();
  for (const [k, f] of fails) if (now - f.since > 60000) fails.delete(k);
  if (fails.get(ip)?.n >= 20) return deny(429, 'Zu viele falsche Anmeldungen – bitte eine Minute warten', { 'Retry-After': '60' });
  const cred = Buffer.from((req.headers.authorization || '').replace(/^Basic /i, ''), 'base64').toString();
  if (crypto.timingSafeEqual(sha(cred), sha(`${CFG.uiUser}:${CFG.uiPass}`))) return true;
  if (req.headers.authorization) { const f = fails.get(ip) || { n: 0, since: now }; f.n++; fails.set(ip, f); log('falsche Anmeldung von', ip); }
  return deny(401, 'Login nötig', { 'WWW-Authenticate': 'Basic realm="Release-Center"' });
}
async function handle(req, res) {
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  if (req.url === '/healthz') { res.statusCode = saveError ? 503 : 200; return res.end(saveError ? 'Speichern fehlgeschlagen' : 'ok'); }
  if (CFG.uiPass && !login(req, res)) return;
  let parts;
  try { parts = req.url.split('?')[0].split('/').map(decodeURIComponent); } catch { return json(res, 400, { error: 'Ungültige Adresse' }); }
  const p = parts.join('/');
  if (p === '/api/state' && req.method === 'GET') {
    const items = Object.values(state.items).sort((a, b) => b.created - a.created).slice(0, 100);
    return json(res, 200, { items, repos: state.repos, github: { user: CFG.ghUser, url: CFG.ghUrl, connected: !!(CFG.ghUser && CFG.ghToken) }, ai: { model: CFG.groqKey ? CFG.groqModel : null }, readOnly: !CFG.uiPass, buildsPath: CFG.buildsPath, forgejo: CFG.forgejoPublic, links: { code: E.CODE_URL || '', dashboard: E.DASHBOARD_URL || '' } });
  }
  if (req.method === 'POST' && p.startsWith('/api/item/')) {
    if (!CFG.uiPass) return json(res, 403, { error: 'Ohne UI_PASSWORD ist die Oberfläche nur lesbar (release-center.env).' });
    // a foreign website can send a form with the saved login, but not JSON
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '') || !['same-origin', undefined].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'Anfrage von einer fremden Seite abgelehnt' });
    let body = '';
    req.setEncoding('utf8');
    for await (const c of req) { body += c; if (body.length > 10000) return json(res, 413, { error: 'zu groß' }); }
    const [, , , id, action] = parts;
    const item = Object.hasOwn(state.items, id) ? state.items[id] : null;
    if (!item) return json(res, 404, { error: 'unbekannt' });
    try {
      const opts = body ? JSON.parse(body) : {};
      if (action === 'push') await push(item, opts);
      else if (action === 'reject') { if (!reject(item)) throw new Error('Dieser Build ist schon erledigt.'); }
      else if (action === 'review') review(item);
      else return json(res, 404, { error: 'unbekannte Aktion' });
      log(action, item.id, 'über die Oberfläche');
      return json(res, 200, { ok: true, item });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p !== '/' || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(INDEX);
}
const server = http.createServer((req, res) => handle(req, res).catch(e => {
  if (e.code !== 'ECONNRESET') log('http', req.method, e.message);
  if (!res.headersSent) json(res, 500, { error: 'interner Fehler' }); else res.destroy();
}));
server.listen(CFG.port, () => {
  log(`release-center on :${server.address().port} · github ${CFG.ghUser ? CFG.ghUser : 'nicht verbunden'} · ki ${CFG.groqKey ? CFG.groqModel : 'aus'}`);
  if (!CFG.uiPass) log('UI_PASSWORD fehlt: Oberfläche ist nur lesbar');
  if (!CFG.forgejoToken) log('FORGEJO_TOKEN fehlt: Builds können nicht abgefragt werden');
  resume(); poll(); tgLoop();
});
// docker stop: finish a running push (state is saved after every change; reviews continue after the restart)
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, async () => {
  log(sig, 'beende'); server.close(); server.closeIdleConnections();
  for (let i = 0; i < 100 && pushing.size; i++) await sleep(250);
  save(); process.exit(0);
});
