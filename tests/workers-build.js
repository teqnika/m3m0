// テストの前に、公開するときと同じ wrangler で Workers 版をまとめる（公開はしない）
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

module.exports = () => {
  const bin = join(__dirname, 'node_modules', '.bin', 'wrangler');
  if (!existsSync(bin)) {
    if (process.env.CI) throw new Error('wrangler がありません');
    return;
  }
  const out = mkdtempSync(join(tmpdir(), 'm3m0-worker-'));
  execFileSync(bin, ['deploy', join('tests', 'workers-entry.js'), '--dry-run', '--outdir', out], {
    cwd: resolve(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  // site.test への通信だけを、pages.js の内容に替える
  const file = join(out, 'workers-entry.js');
  writeFileSync(file, `{
  const pages = ${JSON.stringify(require('./pages.js'))}, real = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    const p = pages[u];
    return p ? new Response(Uint8Array.from(atob(p.body), c => c.charCodeAt(0)), { status: p.status, headers: p.headers }) : real(u, o);
  };
}
${readFileSync(file, 'utf8')}`);
  // まとめ終えたものを動かす設定。同時に動くテストが、同じファイルを作り直さないようにする
  const config = JSON.parse(readFileSync(resolve(__dirname, '..', 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  delete config.build;
  delete config.ai; // サインインが要るため。workers-entry.js の代わりのものを使う
  writeFileSync(join(out, 'wrangler.json'), JSON.stringify({ ...config, main: 'workers-entry.js' }));
  // wrangler の機能で、Cloudflare Access にサインインした状態を再現する設定
  writeFileSync(join(out, 'wrangler-access.json'), JSON.stringify({ ...config, main: 'workers-entry.js', access: { dev: { aud: 'test', identity: { email: 'Dev@example.com' } } } }));
  process.env.M3M0_WORKER = join(out, 'workers-entry.js');
  return () => rmSync(out, { recursive: true });
};
