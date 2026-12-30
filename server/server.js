// m3m0 のサーバー版。リポジトリの m3m0.html を配信し、メモを SQLite に保存する。外部パッケージは使わない。
// 認証はない。アクセスできる人は、手前（Cloudflare など）で制限する。
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync } = require('node:fs');
const http = require('node:http');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA = process.env.M3M0_DATA || resolve(__dirname, 'data');
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST || '127.0.0.1';
const LIMIT = 64 * 2 ** 20; // 1回の送信の上限

/* 画面。m3m0.html に保存先を切り替える script を足し、CSP で自分自身への通信だけを許可する */
function buildPage() {
  let html = readFileSync(resolve(__dirname, '..', 'm3m0.html'), 'utf8');
  const once = (from, to) => {
    if (html.split(from).length !== 2) throw new Error(`m3m0.html に「${from.trim()}」が1つだけ必要です`);
    html = html.replace(from, () => to);
  };
  const client = readFileSync(join(__dirname, 'client.js'), 'utf8');
  once('<script>\n/* 保存層', `<script>\n${client}</script>\n<script>\n/* 保存層`);
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
  const csp = `default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'`;
  const old = html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/);
  if (!old) throw new Error('m3m0.html に CSP がありません');
  once(old[0], `<meta http-equiv="Content-Security-Policy" content="${csp}">`);
  return { body: Buffer.from(html), csp: `${csp}; frame-ancestors 'none'` };
}

/* 保存。書き込みは、ディスクへの保存が終わってから成功を返す（synchronous=FULL） */
mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(join(DATA, 'm3m0.db'));
db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY, day TEXT NOT NULL, ver INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
INSERT OR IGNORE INTO meta VALUES('rev', 0);`);
const sql = {
  all: db.prepare('SELECT id, day, json FROM posts'),
  ver: db.prepare('SELECT ver FROM posts WHERE id=?'),
  put: db.prepare('INSERT INTO posts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day, ver=excluded.ver, json=excluded.json'),
  del: db.prepare('DELETE FROM posts WHERE id=?'),
  rev: db.prepare("SELECT value FROM meta WHERE key='rev'"),
  bump: db.prepare("UPDATE meta SET value=value+1 WHERE key='rev'"),
};
const rev = () => sql.rev.get().value; // 変更のたびに増える番号
const all = () => sql.all.all().map(p => ({ ...JSON.parse(p.json), id: p.id, day: p.day }));
const fail = (status, code) => Object.assign(new Error(code), { status, code });
function transaction(f) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = rev(), result = f();
    db.exec('COMMIT');
    if (rev() !== before) notify();
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

/* 入力の確認。m3m0.html の復元と同じ条件 */
const str = v => typeof v === 'string', int = v => Number.isSafeInteger(v) && v >= 0;
const isDay = v => str(v) && /^\d{4}-\d\d-\d\d$/.test(v), isId = v => str(v) && /^[\w-]{1,64}$/.test(v);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function clean(p, day) {
  if (!isObject(p) || !str(p.x) || !int(p.t) || !str(p.h) || !/^\d\d:\d\d$/.test(p.h) || (p.d != null && !isDay(p.d))
    || (p.e != null && !int(p.e)) || (p.r != null && !isId(p.r))) throw fail(400, 'invalid_argument');
  const o = { t: p.t, h: p.h, d: p.d || day, x: p.x };
  if (p.e) o.e = p.e;
  if (p.r) o.r = p.r;
  return o;
}
const version = p => p.e || p.t;
const write = (id, day, p) => sql.put.run(id, day, version(p), JSON.stringify(p));

// 投稿、編集、削除。base は、端末が最後に見た版。ほかの端末で変わっていたら、何も書かずに conflict を返す
function put({ day, posts, base }) {
  if (!isDay(day) || !isObject(posts) || !isObject(base)) throw fail(400, 'invalid_argument');
  const list = Object.entries(posts).map(([id, p]) => {
    if (!isId(id)) throw fail(400, 'invalid_argument');
    return [id, p === null ? null : clean(p, day)];
  });
  return transaction(() => {
    for (const [id, p] of list) {
      const now = sql.ver.get(id)?.ver ?? null;
      if (now !== (base[id] ?? null) && !(p === null && now === null)) throw fail(409, 'conflict');
      if (p) write(id, day, p); else sql.del.run(id);
    }
    sql.bump.run();
    return { rev: rev() };
  });
}
// 復元。今あるメモは消さない。同じメモは、あとから編集されたほうを残す
function merge({ posts }) {
  if (!Array.isArray(posts)) throw fail(400, 'invalid_argument');
  const list = posts.map(p => {
    if (!isId(p?.id) || !isDay(p.day)) throw fail(400, 'invalid_argument');
    return [p.id, p.day, clean(p, p.day)];
  });
  return transaction(() => {
    let n = 0;
    for (const [id, day, p] of list) {
      const now = sql.ver.get(id)?.ver;
      if (now === undefined || version(p) > now) { write(id, day, p); n++; }
    }
    if (n) sql.bump.run();
    return { n };
  });
}

/* 変更の通知（Server-Sent Events） */
const streams = new Set();
const notify = () => { for (const s of streams) s.write(`data: ${rev()}\n\n`); };
// Cloudflare は約100秒通信がないと接続を切るため、その前に空の行を送る
const beat = setInterval(() => { for (const s of streams) s.write(':\n\n'); }, 25000);

/* HTTP */
const page = buildPage();
const HEAD = {
  // no-transform: 途中の Cloudflare などに HTML を書き換えさせない（書き換えると CSP のハッシュと合わなくなる）
  'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const send = (res, status, type, body, head) => { res.writeHead(status, { ...HEAD, 'Content-Type': type, ...head }); res.end(body); };
const json = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value));
async function read(req) {
  // 別のサイトのページからの書き込みを防ぐ。JSON の送信は事前確認が必要になり、許可を返さないため届かない
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw fail(415, 'invalid_argument');
  if (Number(req.headers['content-length']) > LIMIT) throw fail(413, 'invalid_argument');
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > LIMIT) throw fail(413, 'invalid_argument'); parts.push(c); }
  try { const v = JSON.parse(Buffer.concat(parts)); if (isObject(v)) return v; } catch {}
  throw fail(400, 'invalid_argument');
}
const routes = {
  'GET /': (req, res) => send(res, 200, 'text/html; charset=utf-8', page.body, { 'Content-Security-Policy': page.csp }),
  'GET /healthz': (req, res) => { rev(); send(res, 200, 'text/plain', 'ok'); },
  'GET /api/posts': (req, res) => json(res, 200, { rev: rev(), posts: all() }),
  'POST /api/posts': async (req, res) => json(res, 200, put(await read(req))),
  'POST /api/restore': async (req, res) => json(res, 200, merge(await read(req))),
  'GET /api/events': (req, res) => {
    res.writeHead(200, { ...HEAD, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${rev()}\n\n`);
    streams.add(res);
    res.on('close', () => streams.delete(res));
  },
};
const server = http.createServer(async (req, res) => {
  try {
    const route = routes[`${req.method} ${req.url.split('?')[0]}`];
    if (!route) throw fail(404, 'not_found');
    await route(req, res);
  } catch (e) {
    if (!e.status) console.error('m3m0:', e);
    if (res.headersSent) return res.destroy();
    const full = e.errcode === 13; // SQLITE_FULL
    if (!req.complete) res.setHeader('Connection', 'close');
    json(res, e.status || (full ? 507 : 500), { code: full ? 'quota_exceeded' : e.code && e.status ? e.code : 'unavailable' });
  }
});
server.listen(PORT, HOST, () => console.log(`m3m0: http://${HOST}:${server.address().port}`));

function stop() {
  clearInterval(beat);
  for (const s of streams) s.destroy();
  server.close(() => { db.close(); process.exit(0); });
  // 処理中の要求を少し待ってから、残りを閉じる。ブラウザが先に開いただけの接続は、idle とみなされず残るため
  setTimeout(() => server.closeAllConnections(), 1000);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
