// m3m0 の Cloudflare Workers 版。メモは Durable Object の SQLite に保存する。
// 認証は Cloudflare Access に任せる。サインインした人のメールアドレスごとに、メモを別の Durable Object に分ける。
import { DurableObject } from 'cloudflare:workers';
import common from '../server/common.js';
import memos from '../server/memos.js';
import summary from '../server/summary.js';
import titles from '../server/titles.js';
import mcp from './mcp.js';
import page from './page.gen.js';

const { HEAD, fail, checkHead, parse } = common;
const { SCHEMA, createStore, imagePath } = memos;
const encoder = new TextEncoder();
const USER = 'm3m0-auth-user'; // Worker から Durable Object に、サインイン中のユーザーを伝えるヘッダ。名前に auth を含むと、Workers Logs がメールアドレスを伏せる
const ZONE = 'm3m0-time-zone'; // 画面が送る、利用者のタイムゾーン（Asia/Tokyo など）
const VERSION = page.html.match(/id="version">v([\d.]+)/)?.[1] ?? '0';
const LIMIT = 16 * 2 ** 20; // 1回の送信の上限。メモリの上限（128 MB）に収める。画面は大きな復元を分けて送る
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { ...HEAD, 'Content-Type': 'application/json' } });

async function failed(req, e) {
  // 読まずに断った送信は、読み捨ててから返事をする。残したまま返すと、中継する側がエラーを記録する
  if (req.body && !req.bodyUsed) await req.body.pipeTo(new WritableStream()).catch(() => {});
  if (e.status) return json(e.status, { code: e.code });
  console.error('m3m0:', e);
  if (/SQLITE_FULL/.test(e.message)) return json(507, { code: 'quota_exceeded' });
  if (/SQLITE_TOOBIG/.test(e.message)) return json(413, { code: 'invalid_argument' }); // 1件が大きすぎる
  return json(500, { code: 'unavailable' });
}

async function read(req) {
  checkHead(req.headers.get('content-type'), req.headers.get('content-length'), LIMIT);
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for await (const c of req.body ?? []) {
    size += c.length;
    if (size > LIMIT) throw fail(413, 'invalid_argument');
    text += decoder.decode(c, { stream: true });
  }
  return parse(text + decoder.decode());
}

// Workers からは、手元のネットワークの中の機器にはつながらない。転送先は titles.js が確かめるため、自動では追わない
async function get(url, signal) {
  const r = await fetch(url, { signal, redirect: 'manual', headers: titles.HEADERS });
  return { status: r.status, location: r.headers.get('location'), type: r.headers.get('content-type') || '', body: r.body, cancel: () => r.body?.cancel() };
}

export class Memos extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    sql.exec(SCHEMA);
    sql.exec('CREATE TABLE IF NOT EXISTS owner(email TEXT NOT NULL) STRICT');
    sql.exec('CREATE TABLE IF NOT EXISTS zone(name TEXT NOT NULL) STRICT');
    this.sql = sql;
    this.store = createStore({
      rows: (q, ...values) => sql.exec(q, ...values.map(v => v instanceof Uint8Array ? v.buffer : v)).toArray(),
      transaction: f => ctx.storage.transactionSync(f),
    }, rev => this.send(`data: ${rev}\n\n`));
    this.streams = new Set();
    this.ai = env.AI;
  }

  // ユーザーごとに分ける前からあるメモの持ち主。決まるまでは ''。email を渡すと、まだ決まっていないときだけその人に決める
  owner(email) {
    const now = this.sql.exec('SELECT email FROM owner').toArray()[0]?.email;
    if (now || !email) return now ?? '';
    this.sql.exec('INSERT INTO owner VALUES(?)', email);
    return email;
  }

  // 利用者のタイムゾーン。最後に画面を開いた端末のものを覚え、AI がメモを追加するときの日付と時刻に使う
  zone(name) {
    const now = this.sql.exec('SELECT name FROM zone').toArray()[0]?.name ?? '';
    if (!name || name === now || !mcp.isZone(name)) return now;
    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM zone');
        this.sql.exec('INSERT INTO zone VALUES(?)', name);
      });
      return name;
    } catch (e) { // 容量がいっぱいでも、メモは読めるようにする
      console.error('m3m0:', e);
      return now;
    }
  }

  async fetch(req) {
    const user = decodeURIComponent(req.headers.get(USER) || '');
    // 画面が表示しているユーザーと、サインイン中のユーザーが違うときは、別の人のメモに書き込まないように断る
    const take = async () => {
      const v = await read(req);
      if (v.user !== undefined && v.user !== user) throw fail(409, 'user_changed');
      return v;
    };
    try {
      const { pathname } = new URL(req.url), image = req.method === 'GET' && imagePath(pathname);
      const bytes = image && this.store.image(image[1], !!image[2]);
      if (bytes) return new Response(bytes, { headers: { ...HEAD, 'Content-Type': 'image/jpeg' } });
      switch (`${req.method} ${pathname}`) {
        case 'GET /api/posts':
          this.zone(req.headers.get(ZONE));
          return json(200, { ...this.store.all(), user, ai: !!this.ai }); // ai: 要約を使えるか
        case 'POST /api/posts': {
          const v = await take(), result = this.store.put(v, user);
          this.ctx.waitUntil(titles.addTitles(this.store, Object.keys(v.posts), get).catch(e => console.error('m3m0:', e)));
          return json(200, result);
        }
        case 'POST /api/restore': return json(200, this.store.merge(await take()));
        case 'GET /api/images': return json(200, this.store.missing());
        case 'POST /api/images': return json(200, this.store.addImages(await take()));
        case 'POST /api/summary': return json(200, await summary.summarize(this.ai, this.store.day((await take()).day)));
        case 'GET /api/events': return this.events();
        case 'POST /mcp': {
          const { status, body } = mcp.handle(await read(req), name => req.headers.get(name), { store: this.store, user, zone: this.zone(), version: VERSION });
          return body ? json(status, body) : new Response(null, { status, headers: HEAD });
        }
      }
      throw fail(404, 'not_found');
    } catch (e) {
      return failed(req, e);
    }
  }

  // 変更の通知（Server-Sent Events）。WebSocket は、Worker 単位の Cloudflare Access では使えない（403 になる）
  events() {
    let stream;
    const body = new ReadableStream({
      start: c => { stream = c; },
      cancel: () => this.drop(stream),
    });
    this.streams.add(stream);
    stream.enqueue(encoder.encode(`data: ${this.store.rev()}\n\n`));
    // 約100秒通信がないと切られるため、その前に空の行を送る
    this.beat ??= setInterval(() => this.send(':\n\n'), 25000);
    return new Response(body, { headers: { ...HEAD, 'Content-Type': 'text/event-stream' } });
  }
  send(text) {
    for (const s of this.streams) {
      // 受け取られずにたまり続ける接続は、相手がいないとみなして閉じる。開いている間は実行時間に数えられるため
      try { if (s.desiredSize < -20) s.close(); else { s.enqueue(encoder.encode(text)); continue; } } catch {}
      this.drop(s);
    }
  }
  drop(stream) {
    this.streams.delete(stream);
    if (!this.streams.size) { clearInterval(this.beat); this.beat = undefined; }
  }
}

let owner = ''; // 前からあるメモの持ち主。一度決まると変わらないため、覚えておく
// AI のアプリからの接続（worker/mcp.js）。誰のメモかがわからないときは使わせない
async function connect(req, env, access) {
  mcp.checkOrigin(req.headers.get('origin'), req.url);
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { ...HEAD, Allow: 'POST' } });
  if (!access) throw fail(403, 'no_user');
  return api(req, env, access);
}
async function api(req, env, access) {
  const at = name => env.MEMOS.get(env.MEMOS.idFromName(name)), old = at('memos'); // この名前を変えると、前からあるメモを読めなくなる
  let user = '';
  if (access) {
    user = String((await access.getIdentity())?.email ?? '').trim().toLowerCase();
    if (!user) throw fail(403, 'no_user'); // サービストークンなど、人を特定できないとき
  }
  owner ||= await old.owner(user);
  // Access を通っていないとき。持ち主が決まった後は、その人のメモを見せない
  if (!user && owner) throw fail(403, 'no_user');
  const headers = new Headers(req.headers);
  headers.set(USER, encodeURIComponent(user)); // 送られてきた同じ名前のヘッダは使わない
  return (user === owner ? old : at(`user:${user}`)).fetch(new Request(req, { headers }));
}

export default {
  async fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith('/api/')) return api(req, env, ctx.access).catch(e => failed(req, e));
    if (pathname === '/mcp') return connect(req, env, ctx.access).catch(e => failed(req, e));
    if (req.method === 'GET' && pathname === '/') {
      return new Response(page.html, { headers: { ...HEAD, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': page.csp } });
    }
    return json(404, { code: 'not_found' });
  },
};
