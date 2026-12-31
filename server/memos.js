// メモの確認と保存。Docker 版（server.js）と Cloudflare Workers 版（worker/worker.js）で共通に使う。
// SQLite の開き方だけが違うため、rows（SQL を実行して行を返す）と transaction を受け取る。
const { links } = require('./titles.js');

const SCHEMA = `CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY, day TEXT NOT NULL, ver INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS titles(id TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY(id, url)) STRICT;
INSERT OR IGNORE INTO meta VALUES('rev', 0);`;
const fail = (status, code) => Object.assign(new Error(code), { status, code });

/* 入力の確認。m3m0.html の復元と同じ条件 */
const str = v => typeof v === 'string', int = v => Number.isSafeInteger(v) && v >= 0;
const isDay = v => str(v) && /^\d{4}-\d\d-\d\d$/.test(v), isId = v => str(v) && /^[\w-]{1,64}$/.test(v);
const isUser = v => str(v) && v.length <= 320; // 投稿者のメールアドレス
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function clean(p, day) {
  if (!isObject(p) || !str(p.x) || !int(p.t) || !str(p.h) || !/^\d\d:\d\d$/.test(p.h) || (p.d != null && !isDay(p.d))
    || (p.e != null && !int(p.e)) || (p.r != null && !isId(p.r)) || (p.u != null && !isUser(p.u))) throw fail(400, 'invalid_argument');
  const o = { t: p.t, h: p.h, d: p.d || day, x: p.x };
  if (p.e) o.e = p.e;
  if (p.r) o.r = p.r;
  if (p.u) o.u = p.u;
  return o;
}
const version = p => p.e || p.t;

// notify は、変更を保存した後に、新しい番号を渡して呼ぶ
function createStore({ rows, transaction }, notify) {
  const rev = () => rows("SELECT value FROM meta WHERE key='rev'")[0].value; // 変更のたびに増える番号
  const bump = () => rows("UPDATE meta SET value=value+1 WHERE key='rev'");
  // 投稿者。今あるメモの投稿者は、編集しても変えない。まだないメモは undefined、記録のないメモは ''
  const author = id => { const r = rows('SELECT json FROM posts WHERE id=?', id)[0]; return r && (JSON.parse(r.json).u || ''); };
  const by = (p, u) => { const { u: _, ...o } = p; return u ? { ...o, u } : o; };
  const ver = id => rows('SELECT ver FROM posts WHERE id=?', id)[0]?.ver ?? null;
  // リンク先のタイトル。メモの本文には入れず、メモから URL が消えたら一緒に消す
  const titled = id => rows('SELECT url FROM titles WHERE id=?', id).map(r => r.url);
  function prune(id, text) {
    const old = titled(id), now = old.length ? links(text) : [];
    for (const u of old) if (!now.includes(u)) rows('DELETE FROM titles WHERE id=? AND url=?', id, u);
  }
  const linksOf = id => { const r = rows('SELECT json FROM posts WHERE id=?', id)[0]; return r ? links(JSON.parse(r.json).x) : []; };
  function write(id, day, p) {
    rows('INSERT INTO posts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day, ver=excluded.ver, json=excluded.json',
      id, day, version(p), JSON.stringify(p));
    prune(id, p.x);
  }
  function change(f) {
    const before = rev(), result = transaction(f), now = rev();
    if (now !== before) notify(now);
    return result;
  }
  return {
    rev,
    day: day => {
      if (!isDay(day)) throw fail(400, 'invalid_argument');
      return rows('SELECT id, json FROM posts WHERE day=?', day).map(p => ({ ...JSON.parse(p.json), id: p.id }));
    },
    all: () => ({ rev: rev(), posts: rows('SELECT id, day, json FROM posts').map(p => ({ ...JSON.parse(p.json), id: p.id, day: p.day })),
      titles: Object.fromEntries(rows('SELECT url, title FROM titles').map(r => [r.url, r.title])) }),
    untitled: ids => ids.flatMap(id => { const old = titled(id); return linksOf(id).filter(u => !old.includes(u)).map(url => ({ id, url })); }),
    // 取得している間に、メモが消されたり URL が変わったりしていたら、保存しない
    setTitles(list) {
      change(() => {
        let n = 0;
        for (const { id, url, title } of list) if (linksOf(id).includes(url)) { rows('INSERT OR REPLACE INTO titles VALUES(?,?,?)', id, url, title); n++; }
        if (n) bump();
      });
    },
    // 投稿、編集、削除。base は、端末が最後に見た版。ほかの端末で変わっていたら、何も書かずに conflict を返す
    // user: 投稿した人。わからないとき（Docker 版など）は空
    put({ day, posts, base }, user = '') {
      if (!isDay(day) || !isObject(posts) || !isObject(base)) throw fail(400, 'invalid_argument');
      const list = Object.entries(posts).map(([id, p]) => {
        if (!isId(id)) throw fail(400, 'invalid_argument');
        return [id, p === null ? null : clean(p, day)];
      });
      return change(() => {
        for (const [id, p] of list) {
          const now = ver(id);
          if (now !== (base[id] ?? null) && !(p === null && now === null)) throw fail(409, 'conflict');
          if (p) write(id, day, by(p, author(id) ?? (p.u || user))); else { rows('DELETE FROM posts WHERE id=?', id); prune(id, ''); }
        }
        bump();
        return { rev: rev() };
      });
    },
    // 復元。今あるメモは消さない。同じメモは、あとから編集されたほうを残す
    merge({ posts }) {
      if (!Array.isArray(posts)) throw fail(400, 'invalid_argument');
      const list = posts.map(p => {
        if (!isId(p?.id) || !isDay(p.day)) throw fail(400, 'invalid_argument');
        return [p.id, p.day, clean(p, p.day)];
      });
      return change(() => {
        let n = 0;
        for (const [id, day, p] of list) {
          const now = ver(id);
          if (now === null || version(p) > now) { write(id, day, by(p, p.u || author(id))); n++; }
        }
        if (n) bump();
        return { n };
      });
    },
  };
}

module.exports = { SCHEMA, createStore, fail, isObject };
