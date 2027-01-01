// メモの確認と保存。Docker 版（server.js）と Cloudflare Workers 版（worker/worker.js）で共通に使う。
// SQLite の開き方だけが違うため、rows（SQL を実行して行を返す）と transaction を受け取る。
const { fail, isObject } = require('./common.js');
const { links } = require('./titles.js');

const SCHEMA = `CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY, day TEXT NOT NULL, ver INTEGER NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS titles(id TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY(id, url)) STRICT;
CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY, small BLOB NOT NULL, data BLOB NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS uses(post TEXT NOT NULL, image TEXT NOT NULL, PRIMARY KEY(post, image)) STRICT;
CREATE INDEX IF NOT EXISTS uses_image ON uses(image);
CREATE TABLE IF NOT EXISTS unused(image TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS zone(name TEXT NOT NULL) STRICT;
INSERT OR IGNORE INTO meta VALUES('rev', 0);`;

/* 入力の確認。m3m0.html の復元（valid）と同じ条件 */
const str = v => typeof v === 'string', int = v => Number.isSafeInteger(v) && v >= 0;
const isDay = v => str(v) && /^\d{4}-\d\d-\d\d$/.test(v), isId = v => str(v) && /^[\w-]{1,64}$/.test(v);
const MAX_IMAGES = 20; // 1つのメモに付けられる画像の数
const isImages = v => Array.isArray(v) && v.length <= MAX_IMAGES && v.every(isId);
const isUser = v => str(v) && v.length <= 320; // 投稿者のメールアドレス
function clean(p, day) {
  if (!isObject(p) || !str(p.x) || !int(p.t) || !str(p.h) || !/^\d\d:\d\d$/.test(p.h) || (p.d != null && !isDay(p.d))
    || (p.e != null && !int(p.e)) || (p.r != null && !isId(p.r)) || (p.u != null && !isUser(p.u)) || (p.i != null && !isImages(p.i))) throw fail(400, 'invalid_argument');
  const o = { t: p.t, h: p.h, d: p.d || day, x: p.x };
  if (p.e) o.e = p.e;
  if (p.r) o.r = p.r;
  if (p.u) o.u = p.u;
  if (p.i?.length) o.i = p.i; // 画像の id
  return o;
}
const version = p => p.e || p.t;
function isZone(v) {
  try { return str(v) && v.length <= 64 && !!new Intl.DateTimeFormat('en-US', { timeZone: v }); } catch { return false; }
}

/* 画像。画面が縮小した JPEG だけを受け取る。1行の上限（Durable Objects は 8 MB）に収める */
const KEEP = 864e5; // どのメモにも使われなくなった画像を残す時間。「Undo」で戻せるように、すぐには消さない
function jpeg(v, limit) {
  let s;
  try { s = str(v) && v.length <= limit * 4 / 3 + 4 && atob(v); } catch {}
  if (!s || !s.startsWith('\xff\xd8\xff')) throw fail(400, 'invalid_argument');
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

// notify は、変更を保存した後に、新しい番号を渡して呼ぶ
function createStore({ rows, transaction }, notify) {
  const rev = () => rows("SELECT value FROM meta WHERE key='rev'")[0].value; // 変更のたびに増える番号
  const bump = () => rows("UPDATE meta SET value=value+1 WHERE key='rev'");
  const find = id => { const r = rows('SELECT json FROM posts WHERE id=?', id)[0]; return r && JSON.parse(r.json); };
  // 投稿者。今あるメモの投稿者は、編集しても変えない。まだないメモは undefined、記録のないメモは ''
  const author = id => { const p = find(id); return p && (p.u || ''); };
  const by = (p, u) => { const { u: _, ...o } = p; return u ? { ...o, u } : o; };
  const ver = id => rows('SELECT ver FROM posts WHERE id=?', id)[0]?.ver ?? null;
  // リンク先のタイトル。メモの本文には入れず、メモから URL が消えたら一緒に消す
  const titled = id => rows('SELECT url FROM titles WHERE id=?', id).map(r => r.url);
  function prune(id, text) {
    const old = titled(id), now = old.length ? links(text) : [];
    for (const u of old) if (!now.includes(u)) rows('DELETE FROM titles WHERE id=? AND url=?', id, u);
  }
  const linksOf = id => { const p = find(id); return p ? links(p.x) : []; };
  // メモが使う画像の記録。どのメモにも使われなくなった画像は unused に入れ、sweep で消す
  const used = image => rows('SELECT 1 FROM uses WHERE image=? LIMIT 1', image).length > 0;
  const release = image => { if (!used(image)) rows('INSERT OR REPLACE INTO unused VALUES(?,?)', image, Date.now()); };
  function attach(post, images) {
    const old = rows('SELECT image FROM uses WHERE post=?', post).map(r => r.image);
    for (const i of old) if (!images.includes(i)) { rows('DELETE FROM uses WHERE post=? AND image=?', post, i); release(i); }
    for (const i of images) if (!old.includes(i)) { rows('INSERT OR IGNORE INTO uses VALUES(?,?)', post, i); rows('DELETE FROM unused WHERE image=?', i); }
  }
  // 容量がいっぱいで保存に失敗しても、空けた分は残るように、保存とは別に行う
  const sweep = () => transaction(() => {
    for (const { image } of rows('SELECT image FROM unused WHERE at<?', Date.now() - KEEP)) {
      rows('DELETE FROM images WHERE id=?', image);
      rows('DELETE FROM unused WHERE image=?', image);
    }
  });
  function write(id, day, p) {
    rows('INSERT INTO posts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day, ver=excluded.ver, json=excluded.json',
      id, day, version(p), JSON.stringify(p));
    prune(id, p.x);
    attach(id, p.i || []);
  }
  function remove(id) {
    rows('DELETE FROM posts WHERE id=?', id);
    prune(id, '');
    attach(id, []);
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
    // 利用者のタイムゾーン。最後に画面を開いた端末のものを覚え、AI がメモを追加するときの日付と時刻に使う。name がなければ、覚えているものを返すだけ
    zone(name) {
      const now = rows('SELECT name FROM zone')[0]?.name ?? '';
      if (!name || name === now || !isZone(name)) return now;
      try {
        transaction(() => { rows('DELETE FROM zone'); rows('INSERT INTO zone VALUES(?)', name); });
        return name;
      } catch (e) { // 容量がいっぱいでも、メモは読めるようにする
        console.error('m3m0:', e);
        return now;
      }
    },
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
      sweep();
      return change(() => {
        for (const [id, p] of list) {
          const now = ver(id);
          if (now !== (base[id] ?? null) && !(p === null && now === null)) throw fail(409, 'conflict');
          if (p) write(id, day, by(p, author(id) ?? (p.u || user))); else remove(id);
        }
        bump();
        return { rev: rev() };
      });
    },
    // 画像は、メモより先に受け取る。同じ id の画像は変わらないため、あれば何もしない
    // done: 復元で、先に入れたメモの画像を足し終えたとき。表示中の端末に読み直させる
    addImages({ images, done }) {
      if (!Array.isArray(images)) throw fail(400, 'invalid_argument');
      const list = images.map(i => {
        if (!isId(i?.id)) throw fail(400, 'invalid_argument');
        return [i.id, jpeg(i.small, 5e5), jpeg(i.data, 5e6)];
      });
      sweep();
      return change(() => {
        for (const [id, small, data] of list) { rows('INSERT OR IGNORE INTO images VALUES(?,?,?)', id, small, data); release(id); }
        if (done === true) bump();
        return { n: list.length };
      });
    },
    image: (id, small) => rows(`SELECT ${small ? 'small' : 'data'} AS b FROM images WHERE id=?`, id)[0]?.b,
    // メモが使っているのに、まだない画像。復元で足りない分だけを送るために使う
    missing: () => ({ missing: rows('SELECT DISTINCT image FROM uses WHERE image NOT IN (SELECT id FROM images)').map(r => r.image) }),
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

// 画像の URL（/api/images/id と /api/images/id/small）。違う URL なら null
const imagePath = path => path.match(/^\/api\/images\/([\w-]{1,64})(\/small)?$/);

module.exports = { SCHEMA, createStore, imagePath, isZone };
