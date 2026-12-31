// Workers 版を手元で動かす。wrangler dev は、Cloudflare と同じ実行環境（workerd）を使う。
// server.js と同じく、準備ができたら URL を1行出力し、SIGTERM で止まる
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { dirname, join } = require('node:path');

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}
(async () => {
  const port = Number(process.env.PORT) || await freePort(), url = `http://127.0.0.1:${port}`;
  const dir = dirname(process.env.M3M0_WORKER);
  const dev = spawn(join(__dirname, 'node_modules', '.bin', 'wrangler'), ['dev', '--config', join(dir, process.env.M3M0_TEST_ACCESS ? 'wrangler-access.json' : 'wrangler.json'), '--no-bundle',
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', process.env.M3M0_DATA, '--show-interactive-dev-session=false', '--log-level', 'warn'],
  { cwd: dir, stdio: ['ignore', 2, 2], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let stopping = false;
  dev.on('exit', code => process.exit(stopping ? 0 : code || 1));
  process.on('SIGTERM', () => { stopping = true; dev.kill('SIGTERM'); });
  while (!(await fetch(url).then(r => r.ok, () => false))) await new Promise(ok => setTimeout(ok, 100));
  console.log(`m3m0: ${url}`);
})();
