// Workers 版を手元で動かす。wrangler dev は、Cloudflare と同じ実行環境（workerd）を使う。
// server.js と同じく、準備ができたら URL を1行出力し、SIGTERM で止まる
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { dirname, join } = require('node:path');

const dir = dirname(process.env.M3M0_WORKER);
let dev, stopping = false;
process.on('SIGTERM', () => { stopping = true; dev.kill('SIGTERM'); });

// 同時に動く別のテストや、OS が自動で割り当てる番号（32768 以降）と重ならない範囲から選ぶ
const pick = () => 20000 + Number(process.env.TEST_PARALLEL_INDEX || 0) % 100 * 100 + Math.floor(Math.random() * 100);

// 起動できたら true、ポートが使用中なら false を返す。それ以外で wrangler が終わったら、このプロセスも終える
async function run(port, url) {
  dev = spawn(join(__dirname, 'node_modules', '.bin', 'wrangler'), ['dev', '--config', join(dir, process.env.M3M0_TEST_ACCESS ? 'wrangler-access.json' : 'wrangler.json'), '--no-bundle',
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', process.env.M3M0_DATA, '--show-interactive-dev-session=false', '--log-level', 'warn'],
  { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let output = '', ready = false, busy = false;
  for (const s of [dev.stdout, dev.stderr]) s.setEncoding('utf8').on('data', text => {
    process.stderr.write(text);
    if (!ready) busy ||= (output += text).includes('Address already in use');
  });
  const exited = once(dev, 'exit');
  dev.on('exit', code => { if (stopping || !busy) process.exit(stopping ? 0 : code || 1); });
  while (!busy && !(await fetch(url, { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false))) await new Promise(ok => setTimeout(ok, 100));
  if (!busy) return ready = true;
  dev.kill('SIGTERM'); // wrangler は、起動に失敗しても自分では終了しない
  await exited;
  return false;
}
(async () => {
  for (let i = 0; i < 5; i++) {
    const port = Number(process.env.PORT) || pick(), url = `http://127.0.0.1:${port}`;
    if (await run(port, url)) return console.log(`m3m0: ${url}`);
    console.error(`ポート ${port} は使用中のため、起動し直します`);
  }
  process.exit(1);
})();
