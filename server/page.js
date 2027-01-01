// サーバー版の画面を作る。m3m0.html に保存先を切り替える script を足し、CSP で自分自身への通信だけを許可する。
// Docker 版は起動時に、Cloudflare Workers 版は公開前（worker/build.js）に使う。
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

module.exports = function buildPage() {
  let html = readFileSync(resolve(__dirname, '..', 'm3m0.html'), 'utf8');
  const once = (from, to) => {
    if (html.split(from).length !== 2) throw new Error(`m3m0.html に「${from.trim()}」が1つだけ必要です`);
    html = html.replace(from, () => to);
  };
  const client = readFileSync(join(__dirname, 'client.js'), 'utf8');
  once('<script>\n/* 保存層', `<script>\n${client}</script>\n<script>\n/* 保存層`);
  // iPhone のホーム画面に追加したとき、アプリのように全画面で開く。アイコンは、別のファイルにすると
  // Cloudflare Access のサインインが要り、iPhone が読めないことがあるため、画面の中に入れる
  const icon = readFileSync(join(__dirname, 'icon.png')).toString('base64');
  once('<title>m3m0</title>', `<title>m3m0</title>
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="m3m0">
<link rel="apple-touch-icon" href="data:image/png;base64,${icon}">`);
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
  const csp = `default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'`;
  const old = html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/);
  if (!old) throw new Error('m3m0.html に CSP がありません');
  once(old[0], `<meta http-equiv="Content-Security-Policy" content="${csp}">`);
  return { html, version: html.match(/id="version">v([\d.]+)/)?.[1] ?? '0', csp: `${csp}; frame-ancestors 'none'` };
};
