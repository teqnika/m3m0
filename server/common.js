// Docker 版（server.js）と Cloudflare Workers 版（worker/worker.js）で共通に使う、要求と返事の扱い
const HEAD = {
  // no-transform: 途中の Cloudflare などに HTML を書き換えさせない（書き換えると CSP のハッシュと合わなくなる）
  'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const ZONE = 'm3m0-time-zone'; // 画面が送る、利用者のタイムゾーン（Asia/Tokyo など）のヘッダ
const fail = (status, code) => Object.assign(new Error(code), { status, code });
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// 本文を読む前の確認。limit は1回の送信の上限
function checkHead(type, length, limit) {
  // 別のサイトのページからの書き込みを防ぐ。JSON の送信は事前確認が必要になり、許可を返さないため届かない
  if (!/^application\/json\b/i.test(type || '')) throw fail(415, 'invalid_argument');
  if (Number(length) > limit) throw fail(413, 'invalid_argument');
}
function parse(text) {
  try { const v = JSON.parse(text); if (isObject(v)) return v; } catch {}
  throw fail(400, 'invalid_argument');
}

module.exports = { HEAD, ZONE, fail, isObject, checkHead, parse };
