// m3m0 の Cloudflare Workers 版。メモは Durable Object の SQLite に保存する。
// 認証はない。アクセスできる人は Cloudflare Access で制限する。
import { DurableObject } from 'cloudflare:workers';
import memos from '../server/memos.js';
import titles from '../server/titles.js';
import page from './page.gen.js';
import summary from '../server/summary.js';

const { SCHEMA, createStore, fail, isObject } = memos;
const encoder = new TextEncoder();
const LIMIT = 16 * 2 ** 20; // 1回の送信の上限。メモリの上限（128 MB）に収める。画面は大きな復元を分けて送る
const HEAD = {
  // no-transform: Cloudflare の機能に HTML を書き換えさせない（書き換えると CSP のハッシュと合わなくなる）
  'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { ...HEAD, 'Content-Type': 'application/json' } });

async function read(req) {
  // 別のサイトのページからの書き込みを防ぐ。JSON の送信は事前確認が必要になり、許可を返さないため届かない
  if (!/^application\/json\b/i.test(req.headers.get('content-type') || '')) throw fail(415, 'invalid_argument');
  if (Number(req.headers.get('content-length')) > LIMIT) throw fail(413, 'invalid_argument');
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for await (const c of req.body ?? []) {
    size += c.length;
    if (size > LIMIT) throw fail(413, 'invalid_argument');
    text += decoder.decode(c, { stream: true });
  }
  try { const v = JSON.parse(text + decoder.decode()); if (isObject(v)) return v; } catch {}
  throw fail(400, 'invalid_argument');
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
    this.store = createStore({
      rows: (q, ...values) => sql.exec(q, ...values).toArray(),
      transaction: f => ctx.storage.transactionSync(f),
    }, rev => this.send(`data: ${rev}\n\n`));
    this.streams = new Set();
    this.ai = env.AI;
  }

  async fetch(req) {
    try {
      switch (`${req.method} ${new URL(req.url).pathname}`) {
        case 'GET /api/posts': return json(200, { ...this.store.all(), ai: !!this.ai }); // ai: 要約を使えるか
        case 'POST /api/posts': {
          const v = await read(req), result = this.store.put(v);
          this.ctx.waitUntil(titles.addTitles(this.store, Object.keys(v.posts), get).catch(e => console.error('m3m0:', e)));
          return json(200, result);
        }
        case 'POST /api/restore': return json(200, this.store.merge(await read(req)));
        case 'POST /api/summary': return json(200, await summary.summarize(this.ai, this.store.day((await read(req)).day)));
        case 'GET /api/events': return this.events();
      }
      throw fail(404, 'not_found');
    } catch (e) {
      // 読まずに断った送信は、読み捨ててから返事をする。残したまま返すと、中継する側がエラーを記録する
      if (req.body && !req.bodyUsed) await req.body.pipeTo(new WritableStream()).catch(() => {});
      if (e.status) return json(e.status, { code: e.code });
      console.error('m3m0:', e);
      if (/SQLITE_FULL/.test(e.message)) return json(507, { code: 'quota_exceeded' });
      if (/SQLITE_TOOBIG/.test(e.message)) return json(413, { code: 'invalid_argument' }); // 1件が大きすぎる
      return json(500, { code: 'unavailable' });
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

export default {
  fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith('/api/')) return env.MEMOS.get(env.MEMOS.idFromName('memos')).fetch(req);
    if (req.method === 'GET' && pathname === '/') {
      return new Response(page.html, { headers: { ...HEAD, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': page.csp } });
    }
    return json(404, { code: 'not_found' });
  },
};
