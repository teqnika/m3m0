// テストの前に、公開するときと同じ wrangler で Workers 版をまとめる（公開はしない）
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

module.exports = () => {
  const bin = join(__dirname, 'node_modules', '.bin', 'wrangler');
  if (!existsSync(bin)) {
    if (process.env.CI) throw new Error('wrangler がありません');
    return;
  }
  const out = mkdtempSync(join(tmpdir(), 'm3m0-worker-'));
  execFileSync(bin, ['deploy', '--dry-run', '--outdir', out], {
    cwd: resolve(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  process.env.M3M0_WORKER = join(out, 'worker.js');
  return () => rmSync(out, { recursive: true });
};
