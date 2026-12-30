// 公開の前に wrangler が動かす（wrangler.jsonc の build）。Workers ではファイルを読めないため、画面を先に作っておく
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const page = require('../server/page.js')();
writeFileSync(join(__dirname, 'page.gen.js'), `export default ${JSON.stringify(page)};\n`);
