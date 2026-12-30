// Workers 版を手元で動かす。wrangler に含まれる Miniflare（Cloudflare と同じ実行環境 workerd）を使う
const { Miniflare } = require('miniflare');

const mf = new Miniflare({
  host: process.env.HOST, port: Number(process.env.PORT), cf: false,
  modules: true, scriptPath: process.env.M3M0_WORKER, compatibilityDate: '2026-04-07',
  durableObjects: { MEMOS: { className: 'Memos', useSQLite: true } }, durableObjectsPersist: process.env.M3M0_DATA,
});
mf.ready.then(url => console.log(`m3m0: ${url.origin}`), e => { console.error(e); process.exit(1); });
process.on('SIGTERM', async () => { await mf.dispose(); process.exit(0); });
