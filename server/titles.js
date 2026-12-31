// メモの中の URL のページを開き、タイトルを読む。Docker 版と Workers 版で共通に使う。
// ページの開き方だけが違うため、get（{ status, location, type, body } を返す）を受け取る。
const MAX_LINKS = 20; // 1つのメモで開く URL の数。Workers の無料プランは、1回の処理で開けるのが転送を含めて50まで
const MAX_HOPS = 5, MAX_BYTES = 2 * 2 ** 20, TIMEOUT = 10000;

// m3m0.html がリンクにする URL と同じものを選ぶ。コードの中、行き先を見間違えやすい URL、表示する文字が決まっている [文字](URL) は除く
function links(text) {
  const found = new Set();
  const read = s => {
    for (const [u, , bold] of s.matchAll(/`([^`]+)`|\*\*(.+?)\*\*|https:\/\/(?:[^\s<>"'`()\uff08\uff09\u300c-\u300f\u3010\u3011\u3008-\u300b\u3001\u3002\uff0c\uff0e\uff01\uff1f]|\([^\s<>"'`()\uff08\uff09\u300c-\u300f\u3010\u3011\u3008-\u300b\u3001\u3002\uff0c\uff0e\uff01\uff1f]*\))+(?<![.,:;!?])|\[([^\[\]]+)\]\((https:\/\/(?:[^\s<>"'`()]|\([^\s<>"'`()]*\))+)\)/g)) {
      if (bold) read(bold); // 太字の中の URL もリンクになる
      else if (u.startsWith('https://') && !/^https:\/\/[^\/?#\\]*[@%]/.test(u) && URL.canParse(u)) found.add(u);
    }
  };
  let code = false;
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) { code = !code; continue; }
    if (code) continue;
    read(line);
  }
  return [...found].slice(0, MAX_LINKS);
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', hellip: '…',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', times: '×', yen: '¥' };
function decode(s) {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]+));/g, (all, dec, hex, name) => {
    if (name) return Object.hasOwn(NAMED, name) ? NAMED[name] : all;
    const n = dec ? Number(dec) : parseInt(hex, 16);
    return n && n <= 0x10ffff && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : '';
  });
}
// 制御文字と、文字の並びを逆にする記号を除き、1行にまとめる
const tidy = s => [...decode(s).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()].slice(0, 200).join('');

// コメントや script の中の <title> は読まない。閉じるタグがなければ終わるので、どんなページでも長さに比例した時間で済む
function findTitle(html) {
  const open = /<(?:!--|(?:title|script|style|noscript|svg)(?=[\s>\/]))/gi;
  for (let m; (m = open.exec(html));) {
    const name = m[0].slice(1).toLowerCase();
    if (name === '!--') {
      const end = html.indexOf('-->', open.lastIndex);
      if (end < 0) return '';
      open.lastIndex = end + 3;
      continue;
    }
    const start = html.indexOf('>', open.lastIndex);
    if (start < 0) return '';
    const close = new RegExp(`</${name}`, 'gi');
    close.lastIndex = start + 1;
    const end = close.exec(html);
    if (!end) return '';
    if (name === 'title') return tidy(html.slice(start + 1, end.index));
    open.lastIndex = close.lastIndex;
  }
  return '';
}

function decoder(type, head) {
  const name = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? new TextDecoder('latin1').decode(head.slice(0, 1024)).match(/<meta[^>]{0,200}?charset\s*=\s*["']?([\w-]+)/i)?.[1];
  try { return new TextDecoder(name || 'utf-8'); } catch { return new TextDecoder(); }
}

async function readTitle(type, body) {
  let text = '', size = 0, dec;
  for await (const c of body) {
    dec ??= decoder(type, c);
    const from = Math.max(0, text.length - 8);
    text += dec.decode(c, { stream: true });
    size += c.length;
    // 見つかったら、残りは受け取らない（抜けると接続も閉じる）
    if (/<\/title/i.test(text.slice(from))) { const t = findTitle(text); if (t) return t; }
    if (size > MAX_BYTES) break;
  }
  return '';
}

async function fetchTitle(url, get) {
  const signal = AbortSignal.timeout(TIMEOUT);
  try {
    for (let i = 0; i <= MAX_HOPS; i++) {
      if (new URL(url).protocol !== 'https:') return '';
      const r = await get(url, signal);
      if (r.status >= 300 && r.status < 400 && r.location) {
        await r.cancel();
        url = new URL(r.location, url).href;
        continue;
      }
      if (r.status < 200 || r.status > 299 || !r.body || !/^(text\/html|application\/xhtml\+xml)\b/i.test(r.type)) { await r.cancel(); return ''; }
      const t = await readTitle(r.type, r.body);
      return t.includes('\ufffd') ? '' : t; // 文字コードが分からず、読めなかった
    }
  } catch {} // つながらない、遅い、証明書が正しくないなど。URL をそのまま表示する
  return '';
}

// 保存したメモに、まだタイトルのない URL があれば取得する。保存の返事は待たせない
async function addTitles(store, ids, get) {
  const jobs = store.untitled(ids), found = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let j; (j = jobs.shift());) {
      const title = await fetchTitle(j.url, get);
      if (title) found.push({ ...j, title });
    }
  }));
  store.setTitles(found);
}

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; m3m0)', Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'ja,en;q=0.8' };

module.exports = { links, findTitle, fetchTitle, addTitles, HEADERS };
