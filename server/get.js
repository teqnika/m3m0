// Docker 版で、メモの中の URL のページを開く。
// 家や会社のネットワークの中にある機器を開かせないため、つなぐ直前に、行き先のアドレスが公開のものかを確かめる
const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const { HEADERS } = require('./titles.js');

const closed = new BlockList(), open6 = new BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) closed.addSubnet(a, n, 'ipv4');
open6.addSubnet('2000::', 3, 'ipv6'); // IPv6 は、公開の範囲だけを許す
for (const [a, n] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) closed.addSubnet(a, n, 'ipv6'); // 特別な用途と、IPv4 を埋め込める範囲
const isPublic = a => isIP(a) === 4 ? !closed.check(a, 'ipv4') : isIP(a) === 6 && open6.check(a, 'ipv6') && !closed.check(a, 'ipv6');

// 名前を調べた結果をそのまま接続に使うため、確かめた後に行き先が変わることはない
function lookup(host, options, done) {
  dns.lookup(host, options, (e, address, family) => {
    if (e) return done(e);
    const list = Array.isArray(address) ? address.map(a => a.address) : [address];
    if (!list.length || !list.every(isPublic)) return done(new Error('公開されていないアドレス'));
    done(null, address, family);
  });
}

const get = (url, signal) => new Promise((ok, ng) => {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublic(host)) return ng(new Error('公開されていないアドレス')); // アドレスを直接書いた URL では lookup が呼ばれない
  https.request(url, { signal, lookup, agent: false, headers: { ...HEADERS, 'Accept-Encoding': 'identity' } }, r => {
    r.on('error', () => {}); // 途中で閉じたとき。読んでいる側には別に伝わる
    ok({ status: r.statusCode, location: r.headers.location, type: r.headers['content-type'] || '', body: r, cancel: () => { r.destroy(); } });
  }).on('error', ng).end();
});

module.exports = { get, isPublic };
