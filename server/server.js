// m3m0 のサーバー版。リポジトリの m3m0.html を配信し、メモを SQLite に保存する。外部パッケージは使わない。
// 認証はない。アクセスできる人は、手前（Cloudflare など）で制限する。
const { mkdirSync } = require('node:fs');
const http = require('node:http');
const { isIP } = require('node:net');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { HEAD, ZONE, fail, checkHead, parse } = require('./common.js');
const { get } = require('./get.js');
const mcp = require('./mcp.js');
const { SCHEMA, createStore, imagePath } = require('./memos.js');
const buildPage = require('./page.js');
const { summarize, rest } = require('./summary.js');
const { addTitles } = require('./titles.js');

const DATA = process.env.M3M0_DATA || resolve(__dirname, 'data');
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST || '127.0.0.1';
const LIMIT = 64 * 2 ** 20; // 1回の送信の上限

/* 保存。書き込みは、ディスクへの保存が終わってから成功を返す（synchronous=FULL） */
mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(join(DATA, 'm3m0.db'));
db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;\n${SCHEMA}`);
const prepared = new Map();
const store = createStore({
  rows(sql, ...values) {
    if (!prepared.has(sql)) prepared.set(sql, db.prepare(sql));
    return prepared.get(sql).all(...values);
  },
  transaction(f) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = f();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  },
}, rev => { for (const s of streams) s.write(`data: ${rev}\n\n`); });

/* 変更の通知（Server-Sent Events） */
const streams = new Set();
// Cloudflare は約100秒通信がないと接続を切るため、その前に空の行を送る
const beat = setInterval(() => { for (const s of streams) s.write(':\n\n'); }, 25000);

/* HTTP */
const page = buildPage();
const ai = rest(process.env); // その日のメモの要約に使う Workers AI。設定がなければ null
const send = (res, status, type, body, head) => { res.writeHead(status, { ...HEAD, 'Content-Type': type, ...head }); res.end(body); };
const json = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value));
async function read(req) {
  checkHead(req.headers['content-type'], req.headers['content-length'], LIMIT);
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > LIMIT) throw fail(413, 'invalid_argument'); parts.push(c); }
  return parse(Buffer.concat(parts));
}
// 開いてよいホスト名。悪意のあるサイトが、自分のドメインの行き先をこのサーバーに変えてメモを読み書きするのを防ぐ（DNS リバインディング）。
// IP アドレスは、ドメインではないためこの方法に使えない。localhost と IP アドレスのほかは、M3M0_HOSTS に書いたものだけを許可する
const hosts = new Set(['localhost', ...(process.env.M3M0_HOSTS || '').toLowerCase().split(/[\s,]+/).map(h => h.replace(/^https?:\/\//, '').replace(/[:\/].*$/, '')).filter(Boolean)]);
function checkHost(host = '') {
  const [, v6, name] = host.toLowerCase().match(/^(?:\[([\da-f:.]+)\]|([\w.-]+))(?::\d+)?$/) || [];
  return v6 ? isIP(v6) === 6 : !!name && (isIP(name) === 4 || hosts.has(name));
}
const routes = {
  'GET /': (req, res) => send(res, 200, 'text/html; charset=utf-8', page.html, { 'Content-Security-Policy': page.csp }),
  'GET /healthz': (req, res) => { store.rev(); send(res, 200, 'text/plain', 'ok'); },
  'GET /api/posts': (req, res) => { store.zone(req.headers[ZONE]); json(res, 200, { ...store.all(), ai: !!ai }); }, // ai: 要約を使えるか
  'POST /api/posts': async (req, res) => {
    const v = await read(req);
    json(res, 200, store.put(v));
    addTitles(store, Object.keys(v.posts), get).catch(e => console.error('m3m0:', e));
  },
  'POST /api/restore': async (req, res) => json(res, 200, store.merge(await read(req))),
  'GET /api/images': (req, res) => json(res, 200, store.missing()),
  'POST /api/images': async (req, res) => json(res, 200, store.addImages(await read(req))),
  'POST /api/summary': async (req, res) => json(res, 200, await summarize(ai, store.day((await read(req)).day))),
  // AI のアプリからの接続。画面と同じく認証はない
  'POST /mcp': async (req, res) => {
    const { status, body } = mcp.handle(await read(req), name => req.headers[name], { store, zone: store.zone(), version: page.version });
    if (body) json(res, status, body); else res.writeHead(status, HEAD).end();
  },
  'GET /api/events': (req, res) => {
    res.writeHead(200, { ...HEAD, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${store.rev()}\n\n`);
    streams.add(res);
    res.on('close', () => streams.delete(res));
  },
};
const server = http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (!checkHost(req.headers.host)) {
      if (path.startsWith('/api/') || path === '/mcp') throw fail(403, 'host_not_allowed');
      return send(res, 403, 'text/plain; charset=utf-8', 'm3m0: This host name is not allowed.\nAdd it to M3M0_HOSTS in .env, then run "docker compose up -d".\n');
    }
    const image = req.method === 'GET' && imagePath(path);
    const bytes = image && store.image(image[1], !!image[2]);
    if (bytes) return send(res, 200, 'image/jpeg', bytes);
    if (path === '/mcp') {
      mcp.checkOrigin(req.headers.origin, req.headers.host.toLowerCase());
      if (req.method !== 'POST') return res.writeHead(405, { ...HEAD, Allow: 'POST' }).end();
    }
    const route = routes[`${req.method} ${path}`];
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
