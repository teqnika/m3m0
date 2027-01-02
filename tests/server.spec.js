// サーバー版のテスト。Docker 版（server/）と Cloudflare Workers 版（worker/）で同じ内容を確かめる。
// テストごとに、空のデータでサーバーを起動する
const { test, expect } = require('playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer, request } = require('node:http');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const at = hm => new Date(`2026-03-10T${hm}:00+09:00`);
const T = at('08:00').getTime();
let ai, data, child, url, errors, contexts;

const workers = () => test.info().project.name === 'workers';
async function start(port = 0, env = {}) {
  child = spawn(process.execPath, workers() ? [join(__dirname, 'workers.js')] : ['-r', join(__dirname, 'fake-https.js'), resolve(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, M3M0_DATA: data, PORT: String(port), HOST: '127.0.0.1', CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // Workers 版は子プロセス（workerd）も動かすため、まとめて止める
  });
  child.stderr.on('data', text => process.stderr.write(text));
  const failed = once(child, 'exit').then(() => { throw new Error('サーバーを起動できません'); });
  const [line] = await Promise.race([once(child.stdout, 'data'), failed]);
  url = String(line).match(/http:\S+/)[0];
}
async function stop(signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  if (signal === 'SIGKILL') process.kill(-child.pid, signal); else child.kill(signal);
  return (await once(child, 'exit'))[0];
}
async function open(context) {
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); }); // CSP 違反もここに出る
  page.on('request', r => { if (!r.url().startsWith(url) && !/^(blob|data):/.test(r.url())) errors.push(`外部通信: ${r.url()}`); });
  await page.clock.setFixedTime(at('09:05'));
  await page.goto(url);
  await expect(page.locator('#usage')).toHaveText('Storage: Server (connected)');
  await expect(page.locator('#empty')).not.toHaveText('Loading…');
  return page;
}
async function device(browser) { // 別の端末
  const context = await browser.newContext();
  contexts.push(context);
  return open(context);
}
test.beforeEach(async () => {
  test.skip(workers() && !process.env.M3M0_WORKER, 'wrangler がない（tests/ で npm install する）');
  errors = []; contexts = []; data = mkdtempSync(join(tmpdir(), 'm3m0-')); await start();
});
test.afterEach(async () => {
  if (!data) return; // スキップしたとき
  for (const c of contexts) await c.close(); // 残すと、次のテストの間に、止めたサーバーへつなぎ直そうとする
  const found = [...errors]; // サーバーを止めた後の接続エラーは含めない
  const code = await stop();
  rmSync(data, { recursive: true });
  data = undefined;
  expect(code, '終了コード').toBe(0);
  expect(found, 'ページ内のエラー、CSP 違反、外部通信').toEqual([]);
});

const cards = page => page.locator('#posts > article');
const body = page => cards(page).locator('.body');
async function post(page, text) {
  const n = await cards(page).count();
  await page.locator('#draft').fill(text);
  await page.locator('#send').click();
  await expect(cards(page)).toHaveCount(n + 1);
}
const edit = async (page, text) => { await page.locator('[data-a=edit]').click(); await page.locator('#editbox').fill(text); };
const api = (path, value, headers = { 'Content-Type': 'application/json' }) =>
  fetch(url + path, value === undefined ? {} : { method: 'POST', headers, body: JSON.stringify(value) });
const posts = async () => (await (await api('/api/posts')).json()).posts;

test('別の端末と同じメモを使え、投稿、編集、削除がすぐ反映される', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  await post(a, 'A のメモ');
  await expect(body(b)).toHaveText(['A のメモ']);
  await edit(b, 'B が編集');
  await b.locator('[data-a=ok]').click();
  await expect(body(a)).toHaveText(['B が編集']);
  await a.locator('[data-a=del]').click();
  await a.locator('#ask [value=yes]').click();
  await expect(cards(b)).toHaveCount(0);
  await a.locator('#toast button').click();
  await expect(body(b)).toHaveText(['B が編集']);
  // ブラウザの中にはメモを保存しない
  expect((await a.evaluate(() => indexedDB.databases())).map(d => d.name)).not.toContain('m3m0-memos');
});

test('翌日へのコピーと取り消しが、別の端末にも反映される', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  await post(a, '明日も使うメモ');
  const next = b.locator('#days [data-day="2026-03-11"]');
  await a.locator('[data-a=next]').click();
  await expect(next).toContainText('1 memo');
  expect((await posts()).map(p => [p.day, p.d, p.x]).sort()).toEqual([['2026-03-10', '2026-03-10', '明日も使うメモ'], ['2026-03-11', '2026-03-10', '明日も使うメモ']]);
  await a.locator('#toast button').click();
  await expect(next).toHaveCount(0);
  await expect(body(b)).toHaveText(['明日も使うメモ']);
});

test('サーバーを強制終了しても、投稿したメモが残り、画面は自動でつながり直す', async ({ context }) => {
  const page = await open(context);
  await post(page, '残るメモ');
  const { port } = new URL(url);
  await stop('SIGKILL');
  await expect(page.locator('#usage')).toHaveText('Storage: Server (offline)');
  // つながらない間の投稿は、入力欄に戻す
  await page.locator('#draft').fill('送れないメモ');
  await page.locator('#send').click();
  await expect(page.locator('#note')).toContainText('Could not reach the server');
  await expect(page.locator('#draft')).toHaveValue('送れないメモ');
  await expect(body(page)).toHaveText(['残るメモ']);
  await start(port);
  await expect(page.locator('#usage')).toHaveText('Storage: Server (connected)');
  await page.locator('#send').click();
  await expect(body(page)).toHaveText(['残るメモ', '送れないメモ']);
  await page.reload();
  await expect(body(page)).toHaveText(['残るメモ', '送れないメモ']);
  errors = errors.filter(e => !/Failed to load resource|ERR_/.test(e)); // 切断中のエラーは想定どおり
});

test('編集中に別の端末で変わったメモは、確認してから上書きする', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  await post(a, '元');
  await edit(b, 'B の編集');
  await edit(a, 'A の編集');
  await a.clock.setFixedTime(at('09:06'));
  await a.locator('[data-a=ok]').click();
  await expect(body(a)).toHaveText(['A の編集']);
  await expect.poll(async () => (await posts())[0].x).toBe('A の編集');
  await b.clock.setFixedTime(at('09:07'));
  await expect(b.locator('#days i')).toHaveText('A の編集'); // B に変更が届いてから保存する
  await b.locator('[data-a=ok]').click();
  await expect(b.locator('#note')).toContainText('changed in another tab or device');
  await expect(b.locator('#editbox')).toHaveValue('B の編集');
  expect((await posts())[0].x).toBe('A の編集');
  await b.locator('[data-a=ok]').click();
  await expect(body(a)).toHaveText(['B の編集']);
  await expect(b.locator('#note')).toBeHidden();
});

test('変更の通知が届いていない端末からの保存も、確認なしに上書きしない', async ({ context }) => {
  await context.addInitScript(() => { // 通知が届かない状態
    window.EventSource = class { constructor() { setTimeout(() => this.onmessage({ data: '1' })); } };
  });
  const page = await open(context);
  await post(page, '元');
  const [p] = await posts();
  await api('/api/restore', { posts: [{ ...p, x: '別の端末', e: p.t + 1000 }] });
  await edit(page, 'この端末');
  await page.clock.setFixedTime(at('09:06'));
  await page.locator('[data-a=ok]').click();
  await expect(page.locator('#note')).toContainText('changed in another tab or device');
  expect((await posts())[0].x).toBe('別の端末');
  await page.locator('[data-a=ok]').click(); // 確認したので、次は保存する
  await expect(body(page)).toHaveText(['この端末']);
  errors = errors.filter(e => !/409/.test(e));
});

test('編集中や返信中のメモが別の端末で削除されても、書いた文章が入力欄に残る', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  await post(a, '元');
  await b.locator('[data-a=reply]').click();
  await b.locator('#replybox').fill('書きかけの返信');
  await b.locator('[data-a=edit]').click();
  await b.locator('#editbox').fill('書きかけの編集');
  await a.locator('[data-a=del]').click();
  await a.locator('#ask [value=yes]').click();
  await expect(b.locator('#draft')).toHaveValue('書きかけの編集\n書きかけの返信');
  await expect(b.locator('#note')).toContainText('was moved to the box below');
});

test('単体版のバックアップをサーバー版に復元でき、その逆もできる', async ({ context, page: local }) => {
  const FILE = pathToFileURL(resolve(__dirname, '..', 'm3m0.html')).href;
  const backup = async p => {
    const [d] = await Promise.all([p.waitForEvent('download'), p.locator('#backup').click()]);
    return readFileSync(await d.path(), 'utf8');
  };
  const restore = (p, text) => p.locator('#restore').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await local.clock.setFixedTime(at('09:00'));
  await local.goto(FILE);
  await post(local, '単体版のメモ');
  const page = await open(context);
  await post(page, 'サーバー版のメモ');
  await restore(page, await backup(local));
  await expect(page.locator('#toast')).toContainText('Restored 1 memo');
  await expect(body(page)).toHaveText(['単体版のメモ', 'サーバー版のメモ']);
  await restore(local, await backup(page));
  await expect(body(local)).toHaveText(['単体版のメモ', 'サーバー版のメモ']);
});

test('不正な入力と別のサイトからの書き込みを受け付けず、途中まで保存することもない', async () => {
  const good = { t: T, h: '08:00', x: '混入' };
  for (const [path, value] of [
    ['/api/posts', { day: '2026-03-10', base: {}, posts: { ok: good, 'bad id!': good } }],
    ['/api/posts', { day: '2026-03-10', base: {}, posts: { ok: good, ng: { ...good, h: '<b>' } } }],
    ['/api/posts', { day: 'x', base: {}, posts: { ok: good } }],
    ['/api/posts', { day: '2026-03-10', posts: { ok: good } }],
    ['/api/restore', { posts: [{ ...good, id: 'ok', day: '2026-03-10' }, null] }],
    ['/api/restore', []],
  ]) expect((await api(path, value)).status, JSON.stringify(value)).toBe(400);
  // フォームなど、事前確認なしで送れる形式
  expect((await api('/api/posts', { day: '2026-03-10', base: {}, posts: { ok: good } }, { 'Content-Type': 'text/plain' })).status).toBe(415);
  // 2件のうち1件が競合したら、もう1件も保存しない
  await api('/api/restore', { posts: [{ ...good, id: 'a', day: '2026-03-10' }] });
  expect((await api('/api/posts', { day: '2026-03-10', base: {}, posts: { b: good, a: good } })).status).toBe(409);
  expect((await posts()).map(p => p.id)).toEqual(['a']);
  expect((await api('/../server/server.js')).status).toBe(404);
});

test('許可していないホスト名で開くと、メモを読み書きさせず、設定の方法を表示する', async () => {
  test.skip(workers(), 'Workers 版は、Cloudflare に登録したホスト名でしか開けない');
  await stop();
  await start(0, { M3M0_HOSTS: 'https://Memo.example.com/, other.example.com' });
  const ask = (host, path, body) => new Promise((ok, ng) => {
    request(url + path, { method: body ? 'POST' : 'GET', headers: { Host: host, 'Content-Type': 'application/json' } }, async r => {
      let text = ''; for await (const c of r) text += c;
      ok({ status: r.statusCode, text });
    }).on('error', ng).end(body);
  });
  const memo = JSON.stringify({ day: '2026-03-10', base: {}, posts: { a: { t: T, h: '08:00', x: '混入' } } });
  for (const h of ['evil.test', 'evil.test:8080', 'localhost.evil.test', '127.0.0.1.evil.test', 'evil.test@127.0.0.1', 'x.memo.example.com', '1234']) {
    expect((await ask(h, '/api/posts')).status, h).toBe(403);
    expect(await ask(h, '/api/posts', memo), h).toEqual({ status: 403, text: '{"code":"host_not_allowed"}' });
    expect((await ask(h, '/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')).status, h).toBe(403);
    expect((await ask(h, '/')).text, h).toContain('M3M0_HOSTS');
  }
  expect(await posts()).toEqual([]);
  for (const h of ['localhost:8080', 'LOCALHOST', '127.0.0.1', '192.168.1.5:8080', '[::1]:8080', 'memo.example.com', 'MEMO.example.com:443', 'other.example.com']) expect((await ask(h, '/api/posts')).status, h).toBe(200);
});

test('途中で書き換えられず、通信先が自分自身だけのページを返す', async () => {
  const r = await fetch(url), csp = r.headers.get('content-security-policy');
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain('img-src data: blob:;');
  expect(csp).not.toMatch(/https?:|\*/);
  expect(await r.text()).toContain(`content="${csp.replace("; frame-ancestors 'none'", '')}"`);
  expect(r.headers.get('cache-control')).toBe('no-store, no-transform');
});

test('iPhone のホーム画面に追加すると全画面で開き、アイコンを画面の中に持つ', async ({ context }) => {
  const page = await open(context);
  await expect(page.locator('meta[name=apple-mobile-web-app-capable]')).toHaveAttribute('content', 'yes');
  await expect(page.locator('meta[name=apple-mobile-web-app-title]')).toHaveAttribute('content', 'm3m0');
  // 別のファイルにすると、Cloudflare Access の後ろでは iPhone が読めないことがある。CSP で止められないことも確かめる
  const size = await page.evaluate(async () => {
    const i = new Image();
    i.src = document.querySelector('link[rel=apple-touch-icon]').href;
    await i.decode();
    return [i.src.slice(0, 22), i.width, i.height];
  });
  expect(size).toEqual(['data:image/png;base64,', 180, 180]);
});

for (const [name, answer] of [['', { status: 302, headers: { location: 'https://login.test/' } }], ['（Managed OAuth の 401）', { status: 401, headers: { 'www-authenticate': 'Bearer' }, body: '' }]]) test(`サインインの期限が切れたらボタンを表示し、サインインし直しても下書きが残る${name}`, async ({ context }) => {
  const page = await open(context);
  await post(page, '残るメモ');
  // Cloudflare Access と同じく、すべての要求をサインイン画面に転送するか、断る
  const login = r => r.fulfill(answer);
  await page.route(`${url}/**`, login);
  await page.locator('#draft').fill('送れないメモ');
  await page.locator('#send').click();
  await expect(page.locator('#note')).toContainText('Your sign-in has expired');
  await expect(page.locator('#usage')).toHaveText('Storage: Server (signed out) Sign in');
  await expect(page.locator('#draft')).toHaveValue('送れないメモ');
  await expect(body(page)).toHaveText(['残るメモ']);
  await page.unroute(`${url}/**`, login);
  await page.locator('#usage button').click();
  await expect(page.locator('#usage')).toHaveText('Storage: Server (connected)');
  await expect(page.locator('#draft')).toHaveValue('送れないメモ');
  await page.locator('#send').click();
  await expect(body(page)).toHaveText(['残るメモ', '送れないメモ']);
  errors = errors.filter(e => !/401/.test(e));
});

test('幅の狭い画面では下の表示をメニューに移し、つながらないときだけ入力欄の上に出す', async ({ context }) => {
  const page = await open(context), net = page.locator('#net');
  await expect(page.locator('form footer')).toBeVisible();
  await page.setViewportSize({ width: 360, height: 700 });
  await expect(page.locator('footer')).toBeHidden();
  await expect(net).toBeHidden();
  await page.locator('#open').click();
  await expect(page.locator('#menu #usage')).toBeVisible();
  await expect(page.locator('#menu #version')).toBeInViewport();
  await page.keyboard.press('Escape');
  const login = r => r.fulfill({ status: 302, headers: { location: 'https://login.test/' } });
  await page.route(`${url}/**`, login);
  await page.locator('#draft').fill('メモ');
  await page.locator('#send').click();
  await expect(net).toHaveText('Signed out Sign in');
  await page.unroute(`${url}/**`, login);
  await net.locator('button').click();
  await expect(page.locator('#usage')).toHaveText('Storage: Server (connected)');
  await expect(net).toBeHidden();
  const { port } = new URL(url);
  await stop('SIGKILL');
  await expect(net).toHaveText('Offline. Reconnecting…', { timeout: 10000 });
  await start(port);
  await expect(net).toBeHidden({ timeout: 10000 });
  errors = errors.filter(e => !/Failed to load resource|ERR_/.test(e)); // 切断中のエラーは想定どおり
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect(page.locator('form footer')).toBeVisible();
});

test('別のタブでサインインし直すと、再読み込みしなくても元に戻る', async ({ context }) => {
  const page = await open(context);
  const login = r => r.fulfill({ status: 302, headers: { location: 'https://login.test/' } });
  await page.route(`${url}/**`, login);
  await page.locator('#draft').fill('メモ');
  await page.locator('#send').click();
  await expect(page.locator('#usage button')).toHaveText('Sign in');
  await page.unroute(`${url}/**`, login);
  await page.locator('#send').click();
  await expect(body(page)).toHaveText(['メモ']);
  await expect(page.locator('#usage')).toHaveText('Storage: Server (connected)');
});

test('1回の上限より大きいバックアップも、分けて送って復元できる', async ({ context }) => {
  test.setTimeout(60000);
  const page = await open(context), DAY = '2026-03-09'; // 表示する日（3/10）とは分け、描画の時間を除く
  const list = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { t: T + i, h: '08:00', d: DAY, x: `${i} ${'あ'.repeat(6e5)}` }])); // 約 22 MB
  const text = JSON.stringify({ app: 'm3m0', version: 1, days: { [DAY]: { date: DAY, posts: list } } });
  const sizes = [];
  page.on('request', r => { if (r.url().endsWith('/api/restore')) sizes.push(r.postDataBuffer().length); });
  await page.locator('#restore').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await expect.poll(async () => (await posts()).length, { timeout: 20000 }).toBe(12);
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThan(16 * 2 ** 20);
  expect((await posts()).map(p => [p.id, p.x.length]).sort()).toEqual(Object.entries(list).map(([id, p]) => [id, p.x.length]).sort());
});

test('投稿した URL のタイトルを表示し、別の端末にも出る。本文は変えない', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  const u = 'https://site.test/article?id=1&x=2', x = `見る ${u}\n- [ ] https://site.test/moved`;
  await post(a, x);
  for (const p of [a, b]) {
    await expect(body(p).locator('a')).toHaveText(['記事の&タイトル <b>', '記事の&タイトル <b>']);
    await expect(body(p).locator('small')).toHaveText(['site.test', 'site.test']);
    await expect(body(p).locator('a').first()).toHaveAttribute('href', u);
    await expect(body(p).locator('a').first()).toHaveAttribute('title', u);
  }
  expect((await posts())[0].x).toBe(x);
  await a.reload();
  await expect(body(a).locator('a').first()).toHaveText('記事の&タイトル <b>');
  // 編集で足した URL も取得し、消した URL のタイトルは残さない
  await edit(a, '**https://site.test/sjis**');
  await a.locator('[data-a=ok]').click();
  await expect(body(b).locator('a')).toHaveText(['日本']);
  const titles = async () => (await (await api('/api/posts')).json()).titles;
  expect(await titles()).toEqual({ 'https://site.test/sjis': '日本' });
  await a.locator('[data-a=del]').click();
  await a.locator('#ask [value=yes]').click();
  await expect(cards(b)).toHaveCount(0);
  expect(await titles()).toEqual({});
});

test('タイトルを取得できない URL は、短縮して表示する', async ({ context }) => {
  const page = await open(context), q = `?q=${'a'.repeat(60)}`;
  // 最後の1件のタイトルが出たら、ほかの取得も終わっている（まとめて保存するため）
  await post(page, ['missing', 'file.pdf', 'plain'].map(p => `https://site.test/${p}`).join(' ') + ` \`https://site.test/moved\` https://none.invalid/${q} https://site.test/sjis`);
  await expect(body(page).locator('a').last()).toHaveText('日本');
  await expect(body(page).locator('a')).toHaveText(['https://site.test/missing', 'https://site.test/file.pdf', 'https://site.test/plain', `https://none.invalid/?q=${'a'.repeat(15)}…`, '日本']);
});

test('内部のネットワークのアドレスには、タイトルを取りに行かない', async () => {
  test.skip(workers(), 'Workers からは、手元のネットワークにつながらない');
  const { get, isPublic } = require('../server/get.js');
  for (const a of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::']) expect(isPublic(a), a).toBe(false);
  for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) expect(isPublic(a), a).toBe(true);
  let hits = 0;
  const s = require('node:net').createServer(c => { hits++; c.destroy(); }).listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  for (const h of ['127.0.0.1', 'localhost', '2130706433', '[::ffff:127.0.0.1]']) await expect(get(`https://${h}:${port}/`, AbortSignal.timeout(3000)), h).rejects.toThrow('公開されていないアドレス');
  s.close();
  expect(hits).toBe(0);
});

test('タイトルの読み取りが、壊れたページや大きなページでも止まらない', async () => {
  const { findTitle, fetchTitle, links } = require('../server/titles.js');
  expect(findTitle('<svg><title>図</title></svg><TITLE>A&#x3042;&unknown;\u202eB</TITLE>')).toBe('Aあ&unknown;B');
  expect(findTitle('<title>閉じない')).toBe('');
  for (const s of ['<!--', '<script>', '<title ', '<svg>']) {
    const t = Date.now();
    findTitle(s.repeat(3e5));
    expect(Date.now() - t, s).toBeLessThan(2000);
  }
  // 細かく分けて届いても、読み直しを繰り返さず、同じタイトルになる
  const read = (body, n) => fetchTitle('https://a.test/', async () => ({ status: 200, type: 'text/html', cancel() {}, body: (async function* () { for (let i = 0; i < body.length; i += n) yield body.subarray(i, i + n); })() }));
  const page = Buffer.from('<!-- <title>違う</title> --><style></style><noscript><title>違う</title></noscript><script>"</title>"</script><TITLE\nid="a"> 記事の&amp;<b>名前 </TITLE><title>違う</title>');
  for (let n = 1; n <= page.length; n++) expect(await read(page, n), `${n} バイトずつ`).toBe('記事の&<b>名前');
  for (const s of ['<style></style></title>', '<!--</title>', '<title ></title', '<title></titl']) {
    const t = Date.now();
    await read(Buffer.from(s.repeat(1e6 / s.length)), 23);
    expect(Date.now() - t, s).toBeLessThan(2000);
  }
  let hops = 0;
  expect(await fetchTitle('https://loop.test/', async () => { hops++; return { status: 302, location: '/', type: '', cancel() {} }; })).toBe('');
  expect(hops).toBe(6);
  expect(links('```\nhttps://a.test/\n```\n`https://b.test/` https://c.test@d.test/ https://e.test/ https://e.test/')).toEqual(['https://e.test/']);
  expect(links('[名前](https://a.test/)で「b」 (https://c.test/)で https://d.test/（e） https://f.test/g_(h).')).toEqual(['https://c.test/', 'https://d.test/', 'https://f.test/g_(h)']);
  expect(links('**詳しくは https://a.test/** **`https://b.test/` [名前](https://c.test/)** https://d.test/')).toEqual(['https://a.test/', 'https://d.test/']);
});

test('360px 幅で、保存先の表示がはみ出さない', async ({ context }) => {
  const page = await open(context);
  await page.setViewportSize({ width: 360, height: 700 });
  await post(page, 'メモ');
  await page.locator('#open').click(); // footer はメニューの中にある
  expect(await page.evaluate(() => ['main', 'form', 'footer', '#usage'].filter(s => { const e = document.querySelector(s); return e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > innerWidth; }))).toEqual([]);
});

test('http:// で開いて navigator.clipboard を使えなくても、コピーできる', async ({ context }) => {
  await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  const page = await open(context);
  await post(page, 'コピーする');
  await page.evaluate(() => document.addEventListener('copy', () => { window.copied = document.activeElement.value; }));
  await page.locator('#copy').click();
  await expect(page.locator('#toast span')).toHaveText('Copied');
  expect(await page.evaluate(() => window.copied)).toBe('# 2026-03-10 (Tue)\n\n## 09:05\n\nコピーする\n');
});

/* AI の要約。本物の Workers AI は使わない。Workers 版は workers-entry.js、Docker 版はここで立てるサーバーが、受け取ったメモをそのまま返す */
async function startWithAI() {
  if (workers()) return () => {};
  ai = createServer(async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    const { messages } = JSON.parse(Buffer.concat(parts)), text = messages.at(-1).content;
    const ok = req.headers.authorization === 'Bearer token' && req.url === '/accounts/account/ai/run/@cf/google/gemma-4-26b-a4b-it';
    const error = !ok ? [401, 10000] : text.includes('LIMIT') ? [429, 3036] : null;
    res.writeHead(error ? error[0] : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(error ? { success: false, errors: [{ code: error[1], message: 'error' }] }
      : { success: true, result: { choices: text.includes('BROKEN') ? [] : [{ message: { content: `@cf/google/gemma-4-26b-a4b-it\n${text}` }, finish_reason: 'stop' }] } }));
  }).listen(0, '127.0.0.1');
  await once(ai, 'listening');
  await stop();
  await start(0, { CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'token', M3M0_AI_API: `http://127.0.0.1:${ai.address().port}` });
  return () => ai.close();
}

test('その日のメモだけを AI に送り、要約をコピー、投稿できる', async ({ context }) => {
  const close = await startWithAI();
  try {
    await api('/api/restore', { posts: [
      { id: 'x', day: '2026-03-09', t: T, h: '08:00', x: '前の日' }, { id: 'a', day: '2026-03-10', t: T, h: '08:00', x: '<b>会議</b>' },
      { id: 'b', day: '2026-03-10', t: T + 1, h: '08:10', x: '返信', r: 'a' }] });
    const page = await open(context);
    await expect(page.locator('#summary')).toBeHidden();
    await expect(page.locator('#sum')).toHaveText('AI Summary');
    await page.locator('#sum').click();
    const text = page.locator('#summary .body');
    await expect(text).toContainText('[08:00]');
    await expect(text).toContainText('<b>会議</b>'); // タグとして扱わない
    await expect(text).toContainText('[08:10, reply to 08:00]');
    await expect(text).not.toContainText('前の日');
    expect(await posts()).toHaveLength(3); // 投稿するまで保存しない
    // 別の日には表示せず、戻ると残っている
    await page.locator('#prev').click();
    await expect(page.locator('#summary')).toBeHidden();
    await page.locator('#next').click();
    await page.locator('#summary [data-s=post]').click();
    await expect(page.locator('#summary')).toBeHidden();
    await expect(cards(page)).toHaveCount(2);
    // 後から投稿しても、その日の先頭に置く
    await expect(body(page).first().locator('h4')).toHaveText('Summary');
    await expect(cards(page).last()).toContainText('会議');
    await expect(page.locator('#days [aria-current] i')).toHaveText('<b>会議</b>');
    expect((await posts()).find(p => !['x', 'a', 'b'].includes(p.id)).x).toMatch(/^## Summary\n\n/);
    await page.reload();
    await expect(body(page).first().locator('h4')).toHaveText('Summary');
    // 投稿した要約は、次の要約に含めない
    await page.locator('#sum').click();
    await expect(text).toContainText('会議');
    await expect(text).not.toContainText('Summary');
    await page.setViewportSize({ width: 360, height: 700 });
    expect(await page.evaluate(() => ['main', 'header', '#summary'].filter(s => { const e = document.querySelector(s); return e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > innerWidth; }))).toEqual([]);
    await page.locator('#summary [data-s=close]').click();
    await expect(page.locator('#summary')).toBeHidden();
    // 狭い画面では、隠しているボタンを開いて押すと、ボタンを隠して要約を表示する
    await page.locator('#more').click();
    await page.locator('#sum').click();
    await expect(page.locator('#bar')).toBeHidden();
    await expect(text).toContainText('会議');
    await page.locator('#summary [data-s=close]').click();
    await expect(page.locator('#more')).toBeFocused();
  } finally { close(); }
});

test('要約をもう一度投稿すると、前の要約を置き換え、Undo で戻せる', async ({ context }) => {
  const close = await startWithAI();
  try {
    const p = (id, n, x, r) => ({ id, day: '2026-03-10', t: T + n, h: `08:0${n}`, x, ...(r && { r }) });
    const before = [p('a', 0, '会議'), p('s1', 1, '# Summary\n\n古い要約1'), p('s2', 2, '## Summary\n\n古い要約2'), p('r', 3, '要約への返信', 's1')];
    await api('/api/restore', { posts: before });
    const page = await open(context), all = async () => (await posts()).map(({ id, x, r }) => [id, x.slice(0, 16), r]).sort();
    const saved = await all();
    await page.locator('#sum').click();
    await page.locator('#summary [data-s=post]').click();
    await expect(page.locator('#toast span')).toHaveText('Summary replaced');
    await expect(cards(page)).toHaveCount(2);
    await expect(cards(page).first()).toContainText('[08:00]');
    await expect(cards(page).first()).toContainText('要約への返信');
    await expect(cards(page).first()).not.toContainText('古い要約');
    expect((await posts()).map(q => [q.id, q.r]).sort()).toEqual([['a', undefined], ['r', 's2'], ['s2', undefined]]);
    await page.locator('#toast button').click();
    await expect(cards(page)).toHaveCount(3);
    expect(await all()).toEqual(saved);
  } finally { close(); }
});

test('AI を使えないときは理由を表示し、メモはそのまま残る', async ({ context }) => {
  const close = await startWithAI();
  try {
    const page = await open(context), status = page.locator('#summary [role=status]');
    await expect(page.locator('#sum')).toBeDisabled();
    await post(page, 'LIMIT');
    await page.locator('#sum').click();
    await expect(status).toContainText('free daily AI limit is used up');
    await expect(page.locator('#summary [data-s=post]')).toBeHidden();
    await edit(page, 'BROKEN');
    await page.locator('[data-a=ok]').click();
    await expect(body(page)).toHaveText(['BROKEN']);
    await page.locator('#sum').click();
    await expect(status).toContainText('Could not create a summary');
    await expect(body(page)).toHaveText(['BROKEN']);
    expect((await api('/api/summary', { day: 'x' })).status).toBe(400);
    expect((await api('/api/summary', { day: '2026-03-09' })).status).toBe(400);
    await api('/api/restore', { posts: [{ id: 'long', day: '2026-03-08', t: T, h: '08:00', x: 'あ'.repeat(60001) }] });
    expect((await api('/api/summary', { day: '2026-03-08' })).status).toBe(413);
    errors = errors.filter(e => !/429|503/.test(e));
  } finally { close(); }
});

test('AI を設定していない Docker 版には、要約のボタンを表示しない', async ({ context }) => {
  test.skip(workers(), 'Workers 版は、いつも AI を使える');
  const page = await open(context);
  await post(page, 'メモ');
  await expect(page.locator('#sum')).toBeHidden();
  expect((await api('/api/summary', { day: '2026-03-10' })).status).toBe(404);
});

/* ユーザーごとのメモ。Workers 版だけの機能。workers-entry.js が、クッキー test-user の人としてサインインしていることにする */
const A = 'a@example.com', B = 'b@example.com';
const signIn = (context, email) => context.addCookies([{ name: 'test-user', value: encodeURIComponent(email), url }]);
async function signedIn(browser, email) {
  const context = await browser.newContext();
  contexts.push(context);
  await signIn(context, email);
  return open(context);
}
const as = (email, path, value) => fetch(url + path, { ...(value && { method: 'POST', body: JSON.stringify(value) }),
  headers: { 'Content-Type': 'application/json', ...(email !== null && { Cookie: `test-user=${encodeURIComponent(email)}` }) } });
const postsOf = async email => (await (await as(email, '/api/posts')).json()).posts;
const old = { id: 'old', day: '2026-03-10', t: T, h: '08:00', x: '前からあるメモ' };

test('ユーザーごとにメモを分け、サインイン中のユーザーを表示し、投稿者を記録する', async ({ browser }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  const a = await signedIn(browser, A), b = await signedIn(browser, B), a2 = await signedIn(browser, 'A@Example.com');
  await expect(a.locator('#who')).toHaveText(`Signed in as ${A}`);
  await expect(b.locator('#who')).toHaveText(`Signed in as ${B}`);
  await post(a, 'A のメモ');
  await post(b, 'B のメモ');
  await expect(body(a2)).toHaveText(['A のメモ']); // 同じ人の別の端末。大文字と小文字は区別しない
  await b.reload();
  await expect(body(b)).toHaveText(['B のメモ']);
  await expect(body(a)).toHaveText(['A のメモ']);
  expect((await postsOf(A)).map(p => [p.x, p.u])).toEqual([['A のメモ', A]]);
  expect((await postsOf(B)).map(p => [p.x, p.u])).toEqual([['B のメモ', B]]);
  await a.setViewportSize({ width: 360, height: 700 });
  await a.locator('#open').click(); // footer はメニューの中にある
  expect(await a.evaluate(() => ['main', 'form', 'footer', '#who'].filter(s => { const e = document.querySelector(s); return e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > innerWidth; }))).toEqual([]);
});

test('前からあるメモは、最初にサインインした人だけが引き継ぎ、再起動しても変わらない', async ({ browser }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  await as(null, '/api/restore', { posts: [old] });
  expect(await postsOf(null)).toHaveLength(1); // 持ち主が決まるまでは、今までと同じ
  const a = await signedIn(browser, A), b = await signedIn(browser, B);
  await expect(body(a)).toHaveText(['前からあるメモ']);
  await expect(cards(b)).toHaveCount(0);
  await edit(a, '編集した');
  await a.locator('[data-a=ok]').click();
  await expect(body(a)).toHaveText(['編集した']);
  expect((await postsOf(A))[0].u).toBeUndefined(); // 投稿者のわからないメモは、編集してもわからないまま
  // サインインしていない人と、メールアドレスのわからない人には見せない。ヘッダでは名乗れない
  for (const email of [null, '']) for (const path of ['/api/posts', '/api/events']) expect((await as(email, path)).status, path).toBe(403);
  expect((await fetch(`${url}/api/posts`, { headers: { 'm3m0-auth-user': A } })).status).toBe(403);
  const { port } = new URL(url);
  await stop('SIGKILL');
  await start(port);
  expect(await postsOf(B)).toEqual([]);
  expect((await postsOf(A)).map(p => p.x)).toEqual(['編集した']);
  expect((await as(null, '/api/posts')).status).toBe(403);
  errors = errors.filter(e => !/Failed to load resource|ERR_/.test(e));
});

test('別のユーザーとしてサインインし直したら、前のユーザーの画面から書き込ませない', async ({ browser }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  await as(B, '/api/restore', { posts: [{ ...old, id: 'b', x: 'B のメモ' }] });
  const a = await signedIn(browser, A);
  await post(a, 'A のメモ');
  await signIn(a.context(), B);
  await a.locator('#draft').fill('A として書いた');
  await a.locator('#send').click();
  await expect(a.locator('#note')).toContainText('signed in as a different user');
  await expect(a.locator('#draft')).toHaveValue('A として書いた');
  await expect(a.locator('#who')).toHaveText(`Signed in as ${B}`);
  await expect(body(a)).toHaveText(['B のメモ']);
  expect(await postsOf(B)).toHaveLength(1);
  await a.locator('#send').click(); // 確認したので、B のメモとして保存する
  await expect(body(a)).toHaveText(['B のメモ', 'A として書いた']);
  expect((await postsOf(A)).map(p => p.x)).toEqual(['A のメモ']);
  errors = errors.filter(e => !/409/.test(e));
});

test('ほかの人のバックアップを復元すると投稿者を表示し、編集や Undo をしても変わらない', async ({ browser }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  const a = await signedIn(browser, A);
  await post(a, 'A のメモ');
  const [d] = await Promise.all([a.waitForEvent('download'), a.locator('#backup').click()]);
  const b = await signedIn(browser, B), time = b.locator('#posts time');
  await b.locator('#restore').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: readFileSync(await d.path()) });
  await expect(time).toContainText(`By ${A}`);
  await edit(b, 'B が編集');
  await b.locator('[data-a=ok]').click();
  await expect(time).toContainText(`Edited · By ${A}`);
  await b.locator('[data-a=del]').click();
  await b.locator('#ask [value=yes]').click();
  await expect(cards(b)).toHaveCount(0);
  await b.locator('#toast button').click();
  await expect(time).toContainText(`By ${A}`);
  expect((await postsOf(B)).map(p => [p.x, p.u])).toEqual([['B が編集', A]]);
  await expect(a.locator('#posts time')).not.toContainText('By');
});

test('Cloudflare Access が渡すユーザー情報を読める', async ({ context }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  await stop();
  await start(0, { M3M0_TEST_ACCESS: '1' });
  const page = await open(context);
  await expect(page.locator('#who')).toHaveText('Signed in as dev@example.com');
  await post(page, 'メモ');
  expect((await posts()).map(p => p.u)).toEqual(['dev@example.com']);
});

/* AI からの利用（MCP） */
const V = '2026-07-28';
const rpc = (email, method, params, headers = {}) => fetch(`${url}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(email !== null && { Cookie: `test-user=${encodeURIComponent(email)}` }), ...headers } });
const use = async (email, name, args) => {
  const { result } = await (await rpc(email, 'tools/call', { name, arguments: args })).json();
  return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
};

test('AI からメモを検索、追加でき、画面にすぐ反映し、ほかの人のメモは見せない', async ({ browser }) => {
  test.skip(!workers(), 'Workers 版だけの機能');
  expect(await use(A, 'add_memo', { text: '早すぎる' })).toContain('time zone'); // 画面を一度も開いていない
  const a = await signedIn(browser, A);
  await post(a, '会議の資料 #仕事');
  await as(B, '/api/restore', { posts: [{ ...old, id: 'b', x: 'B の会議' }] });
  const found = await use(A, 'search_memos', { query: '会議' });
  expect(found.memos.map(p => p.text)).toEqual(['会議の資料 #仕事']);
  const { added } = await use(A, 'add_memo', { text: 'AI の返信', reply_to: found.memos[0].id });
  expect(added.date).toBe('2026-03-10'); // 返信先と同じ日
  await expect(body(a)).toHaveText(['会議の資料 #仕事', 'AI の返信']);
  const made = (await use(A, 'add_memo', { text: 'https://site.test/article?id=1&x=2' })).added;
  const jp = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts().map(p => [p.type, p.value]));
  expect(made.date).toBe(`${jp.year}-${jp.month}-${jp.day}`); // 端末と同じタイムゾーンの今日
  const saved = await (await as(A, '/api/posts')).json();
  expect(saved.posts.map(p => p.u)).toEqual([A, A, A]);
  expect(saved.titles).toEqual({}); // AI が書いた URL は開かない
  expect((await use(B, 'search_memos', { query: 'メモ 会議' })).memos).toEqual([]);
  expect((await use(B, 'read_memos', { from: '2026-03-10' })).memos.map(p => p.text)).toEqual(['B の会議']);
});

test('サインインしていない人と、別のサイトからは、AI の接続を使えない', async () => {
  test.skip(!workers(), 'Workers 版だけの機能');
  await as(A, '/api/restore', { posts: [old] });
  for (const email of [null, '']) expect((await rpc(email, 'tools/list')).status).toBe(403);
  expect((await rpc(A, 'tools/list', {}, { Origin: 'https://evil.test' })).status).toBe(403);
  expect((await rpc(A, 'tools/list', {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
  for (const method of ['GET', 'DELETE']) expect((await fetch(`${url}/mcp`, { method })).status).toBe(405);
  const r = await rpc(A, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': V } }, { 'MCP-Protocol-Version': V, 'Mcp-Method': 'tools/list' });
  expect(r.status).toBe(200);
  expect((await r.json()).result.tools.map(t => t.name)).toEqual(['search_memos', 'read_memos', 'add_memo']);
});

test('Docker 版でも AI からメモを検索、追加でき、画面にすぐ反映し、再起動しても残る', async ({ context }) => {
  test.skip(workers(), 'Workers 版は、ユーザーごとの確認と一緒に調べる');
  expect(await use(null, 'add_memo', { text: '早すぎる' })).toContain('time zone'); // 画面を一度も開いていない
  const page = await open(context);
  await post(page, '会議の資料 #仕事');
  const { memos: [memo] } = await use(null, 'search_memos', { query: '会議' });
  const { added } = await use(null, 'add_memo', { text: 'AI の返信 https://site.test/article?id=1&x=2', reply_to: memo.id });
  expect(added.date).toBe('2026-03-10'); // 返信先と同じ日
  await expect(body(page)).toHaveCount(2);
  await expect(body(page).last()).toContainText('AI の返信');
  const { port } = new URL(url);
  await stop('SIGKILL');
  await start(port);
  expect((await use(null, 'add_memo', { text: '再起動の後' })).added.date).toMatch(/^\d{4}-\d\d-\d\d$/); // タイムゾーンも残る
  const all = await (await api('/api/posts')).json();
  expect(all.posts).toHaveLength(3);
  expect(all.titles).toEqual({}); // AI が書いた URL は開かない
  // 別のサイトのページ、事前確認なしで送れる形式、POST 以外を断る
  for (const Origin of ['https://evil.test', 'null']) expect((await rpc(null, 'tools/list', {}, { Origin })).status, Origin).toBe(403);
  expect((await rpc(null, 'tools/list', {}, { Origin: url })).status).toBe(200);
  expect((await rpc(null, 'tools/list', {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
  for (const method of ['GET', 'DELETE']) expect((await fetch(`${url}/mcp`, { method })).status).toBe(405);
  const { version } = (await (await rpc(null, 'initialize', { protocolVersion: '2025-11-25' })).json()).result.serverInfo;
  await expect(page.locator('#version')).toContainText(`v${version} `);
  errors = errors.filter(e => !/Failed to load resource|ERR_/.test(e)); // 切断中のエラーは想定どおり
});

test('MCP の新旧の版に応え、間違った要求とツールの引数を断る', async () => {
  test.skip(workers(), '実行環境によらない');
  const { DatabaseSync } = require('node:sqlite');
  const { SCHEMA, createStore, isZone } = require('../server/memos.js');
  const { handle } = require('../server/mcp.js');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const store = createStore({ rows: (q, ...v) => db.prepare(q).all(...v), transaction: f => { db.exec('BEGIN'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } } }, () => {});
  const context = { store, user: A, zone: 'Asia/Tokyo', version: '9.9.9', now: Date.parse('2026-03-10T23:30:00Z') };
  const send = (method, params, headers = {}, id = 1) => handle({ jsonrpc: '2.0', ...(id !== null && { id }), method, params }, k => headers[k] ?? null, context);
  const run = (name, args) => { const { result } = send('tools/call', { name, arguments: args }).body; return result.isError ? result.content[0].text : JSON.parse(result.content[0].text); };
  // initialize で始める版
  expect(send('initialize', { protocolVersion: '2025-06-18' }).body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'm3m0', version: '9.9.9' } });
  expect(send('initialize', { protocolVersion: '2099-01-01' }).body.result.protocolVersion).toBe('2025-11-25');
  expect(send('notifications/initialized', undefined, {}, null)).toEqual({ status: 202 });
  expect(send('tools/list', undefined, { 'mcp-protocol-version': '2025-11-25' }).body.result).not.toHaveProperty('resultType');
  expect(send('resources/list')).toMatchObject({ status: 200, body: { error: { code: -32601 } } });
  // 要求ごとに版を示す版
  const now = (method, params, headers) => send(method, { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': V } }, { 'mcp-protocol-version': V, 'mcp-method': method, ...headers });
  expect(now('server/discover').body.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining([V, '2025-11-25']), cacheScope: 'private' });
  expect(now('tools/call', { name: 'read_memos' }, { 'mcp-name': '=?base64?cmVhZF9tZW1vcw==?=' }).status).toBe(200);
  expect(now('tools/call', { name: 'read_memos' }, { 'mcp-name': 'add_memo' })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
  expect(now('tools/list', {}, { 'mcp-method': undefined })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
  expect(send('tools/list', {}, { 'mcp-protocol-version': V })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
  expect(send('tools/list', {}, { 'mcp-protocol-version': '1900-01-01' })).toMatchObject({ status: 400, body: { error: { code: -32022, data: { requested: '1900-01-01' } } } });
  for (const m of ['initialize', 'ping', 'x']) expect(now(m)).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
  for (const m of [{}, { jsonrpc: '2.0', id: 1, method: 1 }, { jsonrpc: '2.0', id: {}, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 'ping', params: [] }]) expect(handle(m, () => null, context).status).toBe(400);
  // 追加。UTC では前日でも、利用者の今日と時刻になる
  const { id, ...added } = run('add_memo', { text: '１行目\r\nＡＢＣ #仕事' }).added;
  expect(added).toEqual({ date: '2026-03-11', time: '08:30' });
  const reply = run('add_memo', { text: '返信', reply_to: id }).added;
  run('add_memo', { text: 'abc 別の日', date: '2026-03-01' });
  expect(store.all().posts.find(p => p.id === id)).toEqual({ id, day: '2026-03-11', t: context.now, h: '08:30', d: '2026-03-11', x: '１行目\nＡＢＣ #仕事', u: A });
  expect(run('read_memos', {})).toEqual({ today: '2026-03-11', total: 2, memos: expect.arrayContaining([{ id: reply.id, date: '2026-03-11', time: '08:30', reply_to: id, text: '返信' }]) });
  expect(run('read_memos', { from: '2026-03-01' }).memos[0]).toMatchObject({ date: '2026-03-01', written_on: '2026-03-11' });
  expect(run('search_memos', { query: 'abc' }).memos.map(p => p.date)).toEqual(['2026-03-11', '2026-03-01']);
  expect(run('search_memos', { query: 'abc　#仕事' }).total).toBe(1);
  expect(run('search_memos', { query: 'abc', to: '2026-03-10' }).total).toBe(1);
  const first = run('search_memos', { query: 'abc', limit: 1 });
  expect(run('search_memos', { query: 'abc', limit: 1, offset: first.next_offset })).toMatchObject({ total: 2, memos: [{ date: '2026-03-01' }] });
  // 間違いは、AI が直せるように理由を返し、何も保存しない
  const n = store.all().posts.length;
  for (const [name, args, message] of [
    ['add_memo', {}, 'required'], ['add_memo', { text: ' ' }, 'empty'], ['add_memo', { text: 1 }, 'not valid'], ['add_memo', { text: 'x'.repeat(100001) }, 'too long'],
    ['add_memo', { text: 'x', date: '2026-02-30' }, 'real date'], ['add_memo', { text: 'x', reply_to: 'none' }, 'no memo'], ['add_memo', { text: 'x', reply_to: reply.id }, `"${id}"`],
    ['add_memo', { text: 'x', constructor: 'x' }, 'Unknown'], ['search_memos', { query: '　' }, 'empty'], ['search_memos', { query: 'x', limit: 0 }, 'not valid'],
    ['read_memos', { from: '2026-03-02', to: '2026-03-01' }, 'after'],
  ]) expect(run(name, args), JSON.stringify(args).slice(0, 80)).toContain(message);
  expect(send('tools/call', { name: 'delete_memo' }).body.error.code).toBe(-32602);
  expect(store.all().posts).toHaveLength(n);
  // 多すぎるときは分け、長すぎる1件は切って知らせる
  store.merge({ posts: [0, 1, 2].map(i => ({ id: `long${i}`, day: '2026-02-01', t: i, h: '08:00', x: 'あ'.repeat(i ? 15000 : 25000) })) });
  const long = run('read_memos', { from: '2026-02-01' });
  expect([long.memos.length, long.memos[0].text.length, long.next_offset]).toEqual([1, 20000, 1]);
  expect(long.memos[0].text_cut).toContain('25000');
  expect(['Asia/Tokyo', 'UTC', '', 'x/y', null, 'A'.repeat(65)].map(isZone)).toEqual([true, true, false, false, false, false]);
  context.zone = '';
  expect(run('add_memo', { text: 'x' })).toContain('time zone');
  expect(run('search_memos', { query: '返信' }).total).toBe(1);
});

test('ポートが使用中でも、テスト用の Workers 版を起動し直せる', async () => {
  test.skip(!workers(), 'Workers 版のテストの準備だけに関わる');
  await stop();
  // 接続をすぐに切り、起動済みのサーバーと間違えないようにする
  const busy = createServer().on('connection', s => s.destroy()).listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const { port } = busy.address(), started = start(port);
  let retried = false;
  child.stderr.on('data', text => {
    if (!String(text).includes('起動し直します')) return;
    retried = true;
    busy.close();
  });
  try { await started; } finally { busy.close(); }
  expect(retried).toBe(true);
  expect(url).toBe(`http://127.0.0.1:${port}`);
  expect((await fetch(url)).status).toBe(200);
});

/* 画像。実際の写真は使わず、画面の中で描いたものを使う */
// 左半分が赤、右半分が青の画像
const picture = (page, w = 400, h = 300, type = 'image/png') => page.evaluate(([w, h, type]) => {
  const c = document.createElement('canvas'), x = c.getContext('2d');
  c.width = w; c.height = h;
  x.fillStyle = '#f00'; x.fillRect(0, 0, w / 2, h); x.fillStyle = '#00f'; x.fillRect(w / 2, 0, w / 2, h);
  return c.toDataURL(type).split(',')[1];
}, [w, h, type]).then(s => Buffer.from(s, 'base64'));
const file = (buffer, name = 'a.png', mimeType = 'image/png') => ({ name, mimeType, buffer });
async function attach(page, files, button = '[data-add=draft]') {
  const [c] = await Promise.all([page.waitForEvent('filechooser'), page.locator(button).click()]);
  await c.setFiles(files);
  await expect(page.locator('#toast span')).not.toHaveText('Adding images…');
}
const shown = l => l.evaluateAll(l => Promise.all(l.map(i => i.decode().then(() => i.naturalWidth)))); // 表示できていることも確かめる
const pics = page => page.locator('#posts .pics:not([data-pics]) .pic img');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');

test('画像を付けたメモを別の端末でも表示でき、強制終了しても残る。ブラウザの中には保存しない', async ({ context, browser }) => {
  const a = await open(context), b = await device(browser);
  await attach(a, file(await picture(a, 4000, 3000)));
  await a.locator('#send').click();
  for (const p of [a, b]) {
    await expect(pics(p)).toHaveCount(1);
    await expect(pics(p)).toHaveAttribute('src', /^blob:/);
    expect(await shown(pics(p))).toEqual([480]);
  }
  await b.locator('#posts .pic').click();
  await expect(b.locator('#view p')).toHaveText('');
  expect(await shown(b.locator('#view img'))).toEqual([2048]);
  expect((await a.evaluate(() => indexedDB.databases())).map(d => d.name)).not.toContain('m3m0-images');
  const [{ i: [id] }] = await posts(), { port } = new URL(url);
  await stop('SIGKILL');
  await start(port);
  const r = await api(`/api/images/${id}`);
  expect([r.status, r.headers.get('content-type'), r.headers.get('cache-control')]).toEqual([200, 'image/jpeg', 'no-store, no-transform']);
  expect(Buffer.from(await r.arrayBuffer()).subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  await expect(a.locator('#usage')).toHaveText('Storage: Server (connected)', { timeout: 20000 });
  errors = errors.filter(e => !/Failed to load resource|ERR_/.test(e)); // 切断中のエラーは想定どおり
});

test('画像を送れなかったときは、文章と画像を入力欄に戻す', async ({ context }) => {
  const page = await open(context), fail = r => r.abort();
  await attach(page, file(await picture(page)));
  await page.locator('#draft').fill('写真');
  await page.route('**/api/images', fail);
  await page.locator('#send').click();
  await expect(page.locator('#note')).toContainText('Could not reach the server');
  await expect(page.locator('#draft')).toHaveValue('写真');
  await expect(page.locator('form .pic')).toHaveCount(1);
  expect(await posts()).toEqual([]);
  await page.unroute('**/api/images', fail);
  await page.locator('#send').click();
  await expect(pics(page)).toHaveCount(1);
  await expect(page.locator('form .pic')).toHaveCount(0);
  errors = errors.filter(e => !/ERR_FAILED/.test(e));
});

test('単体版の画像をサーバー版に復元でき、その逆もできる。足りない画像だけを送る', async ({ context, browser, page: local }) => {
  const backup = async p => {
    const [d] = await Promise.all([p.waitForEvent('download'), p.locator('#backup').click()]);
    return readFileSync(await d.path());
  };
  const restore = (p, buffer) => p.locator('#restore').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer });
  await local.clock.setFixedTime(at('09:00'));
  await local.goto(pathToFileURL(resolve(__dirname, '..', 'm3m0.html')).href);
  await attach(local, file(await picture(local)));
  await local.locator('#send').click();
  await expect(pics(local)).toHaveCount(1);
  const page = await open(context), other = await device(browser), saved = await backup(local);
  let sent = 0;
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/api/images')) sent++; });
  await restore(page, saved);
  await expect(page.locator('#toast span')).toHaveText('Restored 1 memo and 1 image');
  // メモが先に届き、画像がまだなかった端末でも、足し終えたら表示する
  for (const p of [page, other]) {
    await expect(pics(p)).toHaveAttribute('src', /^blob:/);
    expect(await shown(pics(p))).toEqual([400]);
  }
  // サーバーにある画像も、ZIP で書き出せる
  const [zip] = await Promise.all([page.waitForEvent('download'), page.locator('#save').click()]);
  expect(zip.suggestedFilename()).toMatch(/^\d{4}-\d\d-\d\d\.zip$/);
  const bytes = readFileSync(await zip.path());
  expect(bytes.includes('![Image](images/')).toBe(true);
  expect(bytes.includes(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
  await restore(page, saved);
  await expect(page.locator('#toast span')).toHaveText('Nothing to restore');
  expect(sent).toBe(2); // 画像1枚と、終わりの知らせ
  await attach(page, file(await picture(page, 200, 100)));
  await page.locator('#send').click();
  await expect(pics(page)).toHaveCount(2);
  await restore(local, await backup(page));
  await expect(local.locator('#toast span')).toHaveText('Restored 1 memo and 1 image');
  await expect(pics(local)).toHaveCount(2);
  expect(await shown(pics(local))).toEqual([400, 200]);
  errors = errors.filter(e => !/404/.test(e)); // 画像より先にメモが届いたとき
});

test('JPEG ではないもの、大きすぎるもの、正しくない id の画像を受け付けない', async () => {
  const ok = { id: 'a', data: JPEG, small: JPEG }, text = Buffer.from('<script>alert(1)</script>').toString('base64');
  for (const images of [null, [null], [{ ...ok, id: 'a/b' }], [{ ...ok, data: text }], [{ ...ok, small: text }], [{ ...ok, data: '/9j/***' }], [{ id: 'a', data: JPEG }],
    [ok, { ...ok, small: JPEG.slice(0, 8) + 'A'.repeat(7e5) }]]) expect((await api('/api/images', { images })).status).toBe(400);
  expect((await api('/api/images', { images: [ok] }, { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect((await api('/api/images/a')).status).toBe(404);
  const memo = { t: T, h: '08:00', x: '' };
  for (const i of ['a', ['a/b'], Array(21).fill('a')]) expect((await api('/api/posts', { day: '2026-03-10', base: {}, posts: { p: { ...memo, i } } })).status).toBe(400);
  // 上限に近い大きさは、そのまま保存できる
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(4.9e6, 7)]);
  expect((await api('/api/images', { images: [{ id: 'big', data: big.toString('base64'), small: JPEG }] })).status).toBe(200);
  expect(Buffer.from(await (await api('/api/images/big')).arrayBuffer()).equals(big)).toBe(true);
  expect((await api('/api/images/big/small')).status).toBe(200);
});

test('要約には、画像も画像だけのメモも送らない', async () => {
  test.skip(!workers(), 'Workers AI の代わりを使うテスト');
  await api('/api/posts', { day: '2026-03-10', base: {}, posts: { a: { t: T, h: '08:00', x: '', i: ['pic1'] } } });
  expect(await (await api('/api/summary', { day: '2026-03-10' })).json()).toEqual({ code: 'no_memos' });
  await api('/api/posts', { day: '2026-03-10', base: {}, posts: { b: { t: T, h: '08:01', x: '文章', i: ['pic2'] } } });
  const { text } = await (await api('/api/summary', { day: '2026-03-10' })).json();
  expect(text).toContain('文章');
  expect(text).not.toMatch(/pic|08:00/);
});
