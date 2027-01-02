const { test, expect } = require('playwright/test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const FILE = resolve(__dirname, '..', 'm3m0.html');
const URL_ = pathToFileURL(FILE).href; // 利用者と同じく、ファイルを直接開く
const at = hm => new Date(`2026-03-10T${hm}:00+09:00`);

let errors;
test.beforeEach(async ({ page }) => {
  errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); }); // CSP 違反もここに出る
  page.on('request', r => { if (!/^(file|blob|data):/.test(r.url())) errors.push(`外部通信: ${r.url()}`); });
  await page.clock.setFixedTime(at('09:05'));
  await page.goto(URL_);
  await expect(page.locator('#empty')).toContainText('Write your first memo of the day');
});
test.afterEach(() => expect(errors, 'ページ内のエラー、CSP 違反、外部通信').toEqual([]));

const cards = page => page.locator('#posts > article');
const body = page => cards(page).locator('.body');
async function post(page, text) {
  const n = await cards(page).count();
  await page.locator('#draft').fill(text);
  await page.locator('#send').click();
  await expect(cards(page)).toHaveCount(n + 1);
}
const confirm = page => page.locator('#ask [value=yes]').click(); // 削除の確認画面の「Delete」
const restore = (page, data) => page.locator('#restore').setInputFiles({
  name: 'backup.json',
  mimeType: 'application/json',
  buffer: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)),
});
const backup = posts => ({ app: 'm3m0', version: 1, days: { '2026-03-10': { date: '2026-03-10', posts } } });
async function download(page, button) {
  const [d] = await Promise.all([page.waitForEvent('download'), page.locator(button).click()]);
  return { name: d.suggestedFilename(), text: readFileSync(await d.path(), 'utf8') };
}

test('CSP のハッシュが script の内容と一致し、通信先を許可していない', () => {
  const html = readFileSync(FILE, 'utf8');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  const allowed = [...csp.matchAll(/'(sha256-[^']+)'/g)].map(m => m[1]).sort();
  const actual = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => 'sha256-' + createHash('sha256').update(m[1]).digest('base64')).sort();
  expect(allowed).toEqual(actual);
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toMatch(/connect-src|https?:|\*/);
});

test('ツール名とバージョンを表示し、画面に曜日を表示しない', async ({ page }) => {
  await expect(page.locator('header #brand')).toHaveText('m3m0');
  await expect(page.locator('#sum')).toBeHidden(); // AI の要約はサーバー版だけ
  await expect(page.locator('footer #version')).toHaveText(/^v\d+\.\d+\.\d+ \(([0-9a-f]{7}|dev)\)$/);
  await post(page, 'メモ');
  await page.locator('#prev').click();
  await post(page, 'メモ');
  const weekday = /\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat)|[（(][日月火水木金土][）)]|[日月火水木金土]曜|[日月火水木金土]・/;
  await expect(page.locator('#days button span')).toHaveText(['Todayメモ', '1 memoメモ']);
  await expect(page.locator('body')).not.toContainText(weekday, { useInnerText: true });
  await page.locator('#q').fill('メモ');
  await expect(page.locator('#posts h3')).toHaveText(['2026-03-10', '2026-03-09']);
  for (const b of await page.locator('#days button').all()) expect(await b.getAttribute('aria-label')).not.toMatch(weekday);
});

test('画面、通知、書き出しの表記がすべて英語になっている', async ({ page, context }) => {
  const japanese = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef・]/;
  // メモは英字だけにして、画面に残る日本語を m3m0 の表記だけにする
  const check = async () => {
    const texts = await page.evaluate(() => {
      const out = [document.title], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) if (!walk.currentNode.parentElement.closest('script,style')) out.push(walk.currentNode.data);
      for (const e of document.querySelectorAll('*')) for (const a of ['title', 'aria-label', 'placeholder', 'alt']) out.push(e.getAttribute(a) || '');
      return out;
    });
    expect(texts.filter(t => japanese.test(t))).toEqual([]);
  };
  const toast = async text => { await expect(page.locator('#toast span')).toHaveText(text); await check(); };
  await check();
  await page.locator('#backup').click();
  await toast('No memos yet');
  await post(page, 'memo');
  for (let i = 0; i < 4; i++) {
    await page.locator('[data-a=reply]').click();
    await page.locator('#replybox').fill('reply');
    await page.locator('[data-a=rsend]').click();
    await expect(page.locator('#replybox')).toHaveCount(0);
  }
  await expect(page.locator('[data-a=fold]')).toHaveText('Show 2 earlier replies');
  await page.locator('[data-a=reply]').click();
  await page.locator('article > div > .top [data-a=edit]').click();
  await check();
  await page.locator('[data-a=cancel]').click();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await expect(page.locator('#copy')).toHaveText('Copy to Clipboard');
  await expect(page.locator('#save')).toHaveText('Export');
  await page.locator('#copy').click();
  await toast('Copied');
  const file = await download(page, '#backup');
  await toast('Backed up 5 memos');
  await restore(page, file.text);
  await toast('Nothing to restore');
  await page.locator('#prev').click();
  await expect(page.locator('#empty')).toContainText('No memos on this day');
  await check();
  await post(page, 'late');
  await page.locator('[data-a=reply]').click();
  await page.locator('#replybox').fill('late reply');
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep')).toHaveCount(1);
  const md = await download(page, '#save');
  expect(md.text).toBe('# 2026-03-09 (Mon)\n\n## 09:05 (Added Mar 10)\n\nlate\n\n### 09:05 (Mar 10)\n\nlate reply\n');
  await toast('Saved 2026-03-09.md');
  await page.locator('.rep [data-a=del]').click();
  await expect(page.locator('#asktitle')).toHaveText('Delete this reply?');
  await check();
  await confirm(page);
  await toast('Reply deleted');
  await page.locator('#q').fill('none');
  await check();
  // 表示する条件を作りにくいエラーの文も含め、script の文字列に日本語が残っていない（コメントと URL の区切り文字は除く）
  const code = readFileSync(FILE, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;}])\/\/ ?.*$/gm, '$1').replace('）」』、。', '');
  expect(code.split('\n').filter(l => japanese.test(l))).toEqual([]);
});

test('投稿したメモが時刻つきで表示され、再読み込み後も残る', async ({ page }) => {
  await expect(page.locator('#send')).toBeDisabled();
  await post(page, '最初のメモ');
  await expect(page.locator('#draft')).toHaveValue('');
  await expect(page.locator('#title')).toHaveText('Mar 10');
  await page.reload();
  await expect(body(page)).toHaveText(['最初のメモ']);
  await expect(cards(page).locator('time b')).toHaveText('09:05');
});

test('Ctrl+Enter で投稿し、Enter だけでは改行する', async ({ page }) => {
  await page.locator('#draft').pressSequentially('一行目');
  await page.keyboard.press('Enter');
  await page.keyboard.type('二行目');
  await expect(cards(page)).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await expect(body(page).locator('p')).toHaveText(['一行目', '二行目']);
});

// 下書きと最終バックアップ日は m3m0-settings に保存する。書き込みは入力の直後に終わらないため、テストでは保存を待つ
const setting = (page, key) => page.evaluate(k => window.m3m0.read(k), key);
const draftSaved = (page, text) => expect.poll(async () => (await setting(page, 'm3m0-draft'))?.x).toBe(text);
// localStorage がまれに空に見え、書いた値も残らない Chromium の動作を再現する。addInitScript より後に開いたページで有効
const breakLocalStorage = page => page.addInitScript(() => {
  Storage.prototype.getItem = () => null;
  Storage.prototype.setItem = () => {};
});
// ふつうに読めるページと混ぜるときは、localStorage の中身を固定する（実際の Chromium の動作に左右されないようにする）
const fixLocalStorage = (page, items) => page.addInitScript(v => {
  Storage.prototype.getItem = k => v[k] ?? null;
  Storage.prototype.setItem = (k, x) => { v[k] = x; };
}, items);
const draft = page => page.locator('#draft');

test('書きかけの下書きが再読み込み後も残る', async ({ page }) => {
  await draft(page).fill('書きかけ');
  await draftSaved(page, '書きかけ');
  await page.reload();
  await expect(draft(page)).toHaveValue('書きかけ');
});

test('共有された文章を、書きかけの下書きを残して入力欄に足し、自動では投稿しない', async ({ page, context }) => {
  await page.locator('#draft').fill('書きかけ');
  const text = '記事 <b>100%</b> & #仕事\r\nhttps://example.com/a%2Fb?q=1&r=%E3%81%82#x';
  const p = await context.newPage();
  p.on('pageerror', e => errors.push(String(e)));
  p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await p.clock.setFixedTime(at('09:06'));
  await p.goto(`${URL_}#share=${encodeURIComponent(text)}`);
  const all = `書きかけ\n${text.replace('\r', '')}`;
  await expect(p.locator('#draft')).toHaveValue(all);
  await expect(p.locator('#toast')).toContainText('Press Post');
  await expect(p.locator('#send')).toBeEnabled();
  await expect(cards(p)).toHaveCount(0);
  expect(p.url()).toBe(URL_);
  await p.reload(); // 2回は足さない
  await expect(p.locator('#draft')).toHaveValue(all);
  await p.locator('#send').click();
  await expect(body(p)).toContainText('記事 <b>100%</b> & #仕事');
  await expect(body(p).locator('a')).toHaveAttribute('href', 'https://example.com/a%2Fb?q=1&r=%E3%81%82#x');
  // 開いたままのタブに届いたときと、エンコードされていないとき
  await p.evaluate(() => { location.hash = 'share=100%'; });
  await expect(p.locator('#draft')).toHaveValue('100%');
  // 空のときは、設定の間違いに気づけるように知らせる
  for (const hash of ['share=%20', 'share=', 'Share']) {
    await p.evaluate(h => { document.querySelector('#toast').hidden = true; location.hash = h; }, hash);
    await expect(p.locator('#toast')).toContainText('The shared text was empty');
    expect(p.url()).toBe(URL_);
  }
  await expect(p.locator('#draft')).toHaveValue('100%');
});

test('IndexedDB の応答がなくても、共有された文章が入力欄に入る', async ({ context }) => {
  const p = await context.newPage();
  await p.addInitScript(() => { indexedDB.databases = () => new Promise(() => {}); });
  await p.goto(`${URL_}#share=${encodeURIComponent('共有した文章')}`);
  await expect(p.locator('#draft')).toHaveValue('共有した文章');
});

test('localStorage が空に見えても、下書きと最終バックアップ日が残る', async ({ page }) => {
  await breakLocalStorage(page);
  await page.reload();
  await draft(page).pressSequentially('書きかけ');
  await draftSaved(page, '書きかけ');
  await page.reload();
  await expect(draft(page)).toHaveValue('書きかけ');
  await expect(page.locator('#send')).toBeEnabled();
  await page.locator('#send').click();
  await expect(cards(page)).toHaveCount(1);
  await draftSaved(page, '');
  await download(page, '#backup');
  await expect.poll(() => setting(page, 'm3m0-backup')).toBe('2026-03-10');
  await page.reload();
  await expect(cards(page)).toHaveCount(1);
  await expect(page.locator('#last')).toHaveText('2026-03-10');
  await expect(draft(page)).toHaveValue(''); // 投稿済みの下書きは戻らない
});

test('1.4.1 以前の下書きと最終バックアップ日を引き継ぐ', async ({ page, context }) => {
  const old = await context.newPage();
  await fixLocalStorage(old, { 'memo-draft': '旧版の下書き', 'm3m0-backup': '2026-03-01' });
  await old.goto(URL_);
  await expect(draft(old)).toHaveValue('旧版の下書き');
  await draftSaved(old, '旧版の下書き');
  await expect.poll(() => setting(old, 'm3m0-backup')).toBe('2026-03-01');
  await breakLocalStorage(page);
  await page.reload();
  await expect(draft(page)).toHaveValue('旧版の下書き');
  await expect(page.locator('#last')).toHaveText('2026-03-01');
});

test('localStorage と IndexedDB の下書きが違うときは、新しいほうを使い、旧版のタブで書いた分も失わない', async ({ page, context }) => {
  const copy = (x, t) => JSON.stringify({ x, t });
  for (const [name, items, saved, expected] of [
    ['IndexedDB のほうが新しい', { 'memo-draft': '古い', 'm3m0-draft': copy('古い', 1) }, { x: '新しい', t: 2 }, '新しい'],
    ['投稿して空にしたほうが新しい', { 'memo-draft': '投稿済み', 'm3m0-draft': copy('投稿済み', 1) }, { x: '', t: 2 }, ''],
    ['localStorage のほうが新しい', { 'memo-draft': '新しい', 'm3m0-draft': copy('新しい', 2) }, { x: '古い', t: 1 }, '新しい'],
    ['旧版のタブが後から書いた', { 'memo-draft': '旧版で書いた', 'm3m0-draft': copy('前の値', 1) }, { x: '前の値', t: 1 }, '旧版で書いた'],
    ['旧版の下書きが見えない間に書いた', { 'memo-draft': '旧版の下書き' }, { x: '後から書いた', t: 2, blank: true }, '旧版の下書き\n後から書いた'],
  ]) await test.step(name, async () => {
    await page.evaluate(v => window.m3m0.write(s => s.put(v, 'm3m0-draft')), saved);
    const p = await context.newPage();
    await fixLocalStorage(p, items);
    await p.goto(URL_);
    await draftSaved(p, expected);
    await expect(draft(p)).toHaveValue(expected);
    await p.close();
  });
});

test('保存した下書きを読み込む前に入力しても、どちらも残る', async ({ page }) => {
  await draft(page).fill('前の下書き');
  await draftSaved(page, '前の下書き');
  await breakLocalStorage(page);
  await page.addInitScript(() => {
    const list = indexedDB.databases.bind(indexedDB);
    const gate = new Promise(done => { window.go = done; });
    indexedDB.databases = () => gate.then(list);
  });
  await page.reload();
  await draft(page).pressSequentially('入力');
  await page.evaluate(() => window.go());
  await expect(draft(page)).toHaveValue('前の下書き\n入力');
  await page.keyboard.type('中');
  await expect(draft(page)).toHaveValue('前の下書き\n入力中');
  await draftSaved(page, '前の下書き\n入力中');
});

test('編集すると内容が変わり「Edited」と表示される', async ({ page }) => {
  await post(page, '編集前');
  await page.locator('[data-a=edit]').click();
  await page.locator('#editbox').fill('編集後');
  await page.locator('[data-a=ok]').click();
  await expect(body(page)).toHaveText(['編集後']);
  await page.reload();
  await expect(body(page)).toHaveText(['編集後']);
  await expect(cards(page).locator('time')).toContainText('Edited');
});

test('親メモを削除すると返信も消え、「Undo」で両方戻る', async ({ page }) => {
  await post(page, '親メモ');
  await page.locator('[data-a=reply]').click();
  await page.locator('#replybox').fill('返信メモ');
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep .body')).toHaveText('返信メモ');
  await page.locator('article > div > .top [data-a=del]').click();
  await expect(page.locator('#asktitle')).toHaveText('Delete this memo and 1 reply?');
  await confirm(page);
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText('Deleted memo and 1 reply');
  await page.locator('#toast button').click();
  await expect(page.locator('article > div > .body')).toHaveText('親メモ');
  await expect(page.locator('.rep .body')).toHaveText('返信メモ');
});

test('削除の前に確認し、Cancel か Esc でやめると消えない', async ({ page }) => {
  const ask = page.locator('#ask'), del = page.locator('[data-a=del]');
  await post(page, '<b>大事な</b>メモ');
  await del.click();
  await expect(page.locator('#asktitle')).toHaveText('Delete this memo?');
  await expect(page.locator('#asktext')).toHaveText('<b>大事な</b>メモ'); // HTML として解釈しない
  await expect(page.locator('#askmore')).toBeHidden();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeHidden();
  await del.click();
  await page.keyboard.press('Escape');
  await expect(ask).toBeHidden();
  await expect(cards(page)).toHaveCount(1);
  await page.reload();
  await expect(body(page)).toHaveText(['<b>大事な</b>メモ']);
  // やめた直後、close イベントが届く前にもう一度押しても、次の確認が効く
  await page.evaluate(() => {
    const del = document.querySelector('[data-a=del]');
    del.click();
    document.querySelector('#ask button').click();
    del.click();
  });
  await expect(ask).toBeVisible();
  await confirm(page);
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#toast span')).toHaveText('Memo deleted');
  await page.reload();
  await expect(page.locator('#empty')).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
});

test('削除の確認中に別のタブでメモが変わると、新しい内容で確認し直す', async ({ page, context }) => {
  await post(page, '元');
  const tab = await context.newPage();
  await tab.clock.setFixedTime(at('09:06'));
  await tab.goto(URL_);
  await expect(cards(tab)).toHaveCount(1);
  await page.locator('[data-a=del]').click();
  await tab.locator('[data-a=reply]').click();
  await tab.locator('#replybox').fill('後から付いた返信');
  await tab.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep')).toHaveCount(1);
  await confirm(page);
  await expect(page.locator('#asktitle')).toHaveText('Delete this memo and 1 reply?');
  await expect(page.locator('#askmore')).toContainText('changed in another tab or device');
  await expect(cards(page)).toHaveCount(1);
  await confirm(page);
  await expect(cards(tab)).toHaveCount(0);
  // 確認中に別のタブで削除されたときは、何もしない
  await post(page, '次');
  await expect(cards(tab)).toHaveCount(1);
  await page.locator('[data-a=del]').click();
  await tab.locator('[data-a=del]').click();
  await confirm(tab);
  await expect(cards(page)).toHaveCount(0);
  await confirm(page);
  await expect(page.locator('#ask')).toBeHidden();
  await expect(page.locator('#note')).toBeHidden();
});

test('Markdown を表示し、HTML はタグとして解釈しない', async ({ page }) => {
  await post(page, '# 見出し\n**太字** `code`\n- 項目\n> 引用\nhttps://example.com/a\n<img src=x onerror=alert(1)>\n```\n<b>raw</b>\n```');
  const b = body(page);
  await expect(b.locator('h4')).toHaveText('見出し');
  await expect(b.locator('strong')).toHaveText('太字');
  await expect(b.locator('p code')).toHaveText('code');
  await expect(b.locator('.li')).toHaveText('項目');
  await expect(b.locator('blockquote')).toHaveText('引用');
  await expect(b.locator('a')).toHaveAttribute('href', 'https://example.com/a');
  await expect(b.locator('pre')).toHaveText('<b>raw</b>');
  await expect(b.locator('img, b')).toHaveCount(0);
  await expect(b).toContainText('<img src=x onerror=alert(1)>');
});

test('チェックボックスの状態が保存される', async ({ page }) => {
  await post(page, '- [ ] 牛乳\n- [x] 卵');
  const box = body(page).locator('input');
  await expect(box.nth(0)).not.toBeChecked();
  await expect(box.nth(1)).toBeChecked();
  await box.nth(0).click();
  await expect(cards(page).locator('time')).toContainText('Edited');
  await page.reload();
  await expect(box.nth(0)).toBeChecked();
  await expect(box.nth(1)).toBeChecked();
});

test('メモを翌日にコピーでき、元のメモは変わらず、「Undo」で取り消せる', async ({ page }) => {
  await post(page, '- [ ] 続き\n本文');
  for (const [i, text] of ['返信1', '返信2'].entries()) {
    await page.clock.setFixedTime(at(`09:0${i + 6}`));
    await page.locator('[data-a=reply]').click();
    await page.locator('#replybox').fill(text);
    await page.locator('[data-a=rsend]').click();
    await expect(page.locator('.rep')).toHaveCount(i + 1);
  }
  const next = page.locator('#days [data-day="2026-03-11"]');
  await page.locator('article > div > .top [data-a=next]').click();
  await expect(page.locator('#toast span')).toHaveText('Copied memo and 2 replies to Mar 11');
  await expect(page.locator('#title')).toHaveText('Mar 10'); // 表示中の日は変わらない
  await expect(cards(page)).toHaveCount(1);
  await expect(next).toContainText('1 memo');
  await page.locator('#toast button').click();
  await expect(next).toHaveCount(0);
  await expect(page.locator('.rep')).toHaveCount(2);
  // メモは返信ごと、返信はその返信だけがコピーされる
  await page.locator('article > div > .top [data-a=next]').click();
  await expect(next).toContainText('1 memo');
  await page.clock.setFixedTime(at('09:10'));
  await page.locator('.rep [data-a=next]').first().click();
  await expect(page.locator('#toast span')).toHaveText('Copied to Mar 11');
  await expect(next).toContainText('2 memos');
  await page.reload();
  await next.click();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.locator('.rep .body')).toHaveText(['返信1', '返信2']);
  await expect(cards(page).nth(0).locator('time')).toHaveText(['09:07Added Mar 10', '09:07Mar 10', '09:07Mar 10']);
  await expect(cards(page).nth(1).locator('time')).toHaveText(['09:10Added Mar 10']);
  await expect(cards(page).nth(1).locator('.body')).toHaveText('返信1');
  // コピーを変えても、元のメモは変わらない
  await cards(page).locator('input[type=checkbox]').click();
  await expect(cards(page).locator('time').first()).toContainText('Edited');
  await page.locator('#prev').click();
  await expect(cards(page).locator('input[type=checkbox]')).not.toBeChecked();
  await expect(page.locator('.rep .body')).toHaveText(['返信1', '返信2']);
});

test('翌日へのコピーは、今日ではなくメモの日の次の日に入り、年もまたぐ', async ({ page }) => {
  await page.locator('#jump').fill('2025-12-31');
  await expect(page.locator('#title')).toHaveText('Dec 31');
  await post(page, '大みそか');
  await page.locator('#q').fill('大みそか'); // 検索結果からも使える
  await page.locator('[data-a=next]').click();
  await expect(page.locator('#toast span')).toHaveText('Copied to Jan 1');
  await expect(page.locator('#posts h3')).toHaveText(['2026-01-01', '2025-12-31']);
});

test('360px 幅でも、メモと返信のボタンが時刻に重ならず、はみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 700 });
  await page.locator('#prev').click();
  await post(page, 'メモ');
  await page.locator('[data-a=reply]').click();
  await page.locator('#replybox').fill('返信');
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep')).toHaveCount(1);
  expect(await page.evaluate(() => [...document.querySelectorAll('#posts .top')].filter(e => {
    const r = document.createRange(); r.selectNodeContents(e.querySelector('time'));
    const t = r.getBoundingClientRect(), a = e.querySelector('.act').getBoundingClientRect();
    return e.scrollWidth > e.clientWidth || (t.right > a.left && t.bottom > a.top);
  }).length)).toBe(0);
});

test('長いメモをスクロールしても、読んでいるメモか返信のアイコンが上端に残り、押せる', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 700 });
  const long = name => [name, ...Array.from({ length: 40 }, (_, i) => `- ${i + 1} https://example.com/${i}`)].join('\n');
  await post(page, long('メモ'));
  await page.locator('[data-a=reply]').click();
  await page.locator('#replybox').fill(long('返信'));
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep')).toHaveCount(1);
  const memo = page.locator('article > div:first-child'), rep = page.locator('.rep');
  // 本文の途中が上端に来るまでスクロールし、アイコンの行と一覧の上端の差を返す
  const middle = part => part.evaluate(e => {
    const log = document.getElementById('log'), top = () => log.getBoundingClientRect().top;
    log.scrollTop += e.getBoundingClientRect().top + e.offsetHeight / 2 - top();
    return e.querySelector('.top').getBoundingClientRect().top - top();
  });
  expect(Math.abs(await middle(rep))).toBeLessThan(1);
  await expect(memo.locator('.act')).not.toBeInViewport(); // 返信を読んでいる間に、元のメモのアイコンは残さない
  await rep.locator('[data-a=del]').click({ trial: true });
  expect(Math.abs(await middle(memo))).toBeLessThan(1);
  await memo.locator('[data-a=del]').click({ trial: true });

  // 上へ戻る向きにキーボードで移ったリンクが、残した行の下に隠れない
  await memo.locator('.body a').nth(20).evaluate(e => e.focus({ preventScroll: true }));
  for (let i = 0; i < 8; i++) await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(() => document.activeElement.getBoundingClientRect().top
    - document.activeElement.closest('article').querySelector('.top').getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);

  // 途中で編集を始めても、入力欄が残した行の下に隠れない
  await middle(memo);
  await memo.locator('[data-a=edit]').click();
  await expect(page.locator('#editbox')).toBeFocused();
  expect(await page.evaluate(() => document.getElementById('editbox').getBoundingClientRect().top
    - document.querySelector('article .top').getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);
  await page.locator('[data-a=cancel]').click();

  // 通知は、残した行より手前に出る
  await middle(memo);
  await memo.locator('[data-a=next]').click();
  await page.locator('#toast button').click();
});

test('狭い画面では、日付の一覧をメニューから開き、選ぶと閉じる', async ({ page }) => {
  await page.locator('#prev').click();
  await post(page, '昨日の分');
  await page.locator('#now').click();
  const menu = page.locator('#menu'), button = page.locator('#open'), main = page.locator('main');
  await expect(button).toBeHidden(); // 広い画面では、一覧を左に出したままにする
  await expect(menu).toBeVisible();
  await page.setViewportSize({ width: 360, height: 700 });
  await expect(menu).toBeHidden();
  expect((await main.boundingBox()).width).toBe(360);
  await button.click();
  await page.locator('#days [data-day="2026-03-09"]').click();
  await expect(menu).toBeHidden();
  await expect(body(page)).toHaveText(['昨日の分']);
  expect((await main.boundingBox()).width).toBe(360);
  // キーボードで開閉でき、閉じるとボタンに戻る
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu.getByRole('button', { name: 'Close menu' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  // 閉じるボタンと、メニューの外側でも閉じる
  await button.click();
  await menu.getByRole('button', { name: 'Close menu' }).click();
  await expect(menu).toBeHidden();
  await button.click();
  await page.mouse.click(350, 400);
  await expect(menu).toBeHidden();
  // メニューの中の操作も使え、終わると閉じる
  await button.click();
  expect((await download(page, '#backup')).text).toContain('昨日の分');
  await expect(menu).toBeHidden();
  await button.click();
  await restore(page, backup({ a: { t: at('08:00').getTime(), h: '08:00', x: '復元した分' } }));
  await expect(menu).toBeHidden();
  await button.click();
  await page.locator('#jump').fill('2026-03-10');
  await expect(menu).toBeHidden();
  await expect(body(page)).toHaveText(['復元した分']);
  // 開いたまま画面を広げても、左の一覧に戻る
  await button.click();
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect.poll(() => menu.evaluate(e => e.matches(':popover-open'))).toBe(false);
  expect((await menu.boundingBox()).width).toBe(250);
  expect((await main.boundingBox()).x).toBe(250);
});

test('前の日に追記でき、「Today」で戻れる', async ({ page }) => {
  await page.locator('#prev').click();
  await expect(page.locator('#title')).toHaveText('Mar 9');
  await post(page, '昨日の分');
  await expect(cards(page).locator('time')).toContainText('Added Mar 10');
  await page.locator('#now').click();
  await expect(page.locator('#title')).toHaveText('Mar 10');
  await expect(cards(page)).toHaveCount(0);
  await page.locator('#days [data-day="2026-03-09"]').click();
  await expect(body(page)).toHaveText(['昨日の分']);
});

test('全日から検索し、大文字と小文字を区別しない', async ({ page }) => {
  await post(page, 'Apple を買う');
  await page.locator('#prev').click();
  await post(page, 'apple pie');
  await post(page, 'みかん');
  await page.locator('#q').fill('APPLE');
  await expect(body(page)).toHaveText(['Apple を買う', 'apple pie']);
  await expect(page.locator('#count')).toHaveText('2 memos');
  await page.locator('#q').fill('ぶどう');
  await expect(page.locator('#empty')).toHaveText('No matching memos');
});

const tagList = page => page.locator('#tags button');
test('本文の「#タグ」で日付をまたいで絞り込め、もう一度押すと元の日に戻る', async ({ page }) => {
  await expect(page.locator('#tags')).toBeHidden(); // タグがなければ出さない
  await page.locator('#prev').click();
  await post(page, '昨日の会議 #仕事');
  await page.locator('#now').click();
  // タグの表示名は最後に書いたものになるため、時刻を進めて順番を決める
  await page.clock.setFixedTime(at('09:06'));
  await post(page, '#仕事 資料を作る #Idea');
  await page.clock.setFixedTime(at('09:07'));
  await post(page, '牛乳 #買い物');
  await page.clock.setFixedTime(at('09:08'));
  await post(page, '返信にタグ');
  await cards(page).filter({ hasText: '返信にタグ' }).locator('[data-a=reply]').click();
  await page.locator('#replybox').fill('＃idea');
  await page.clock.setFixedTime(at('09:09'));
  await page.locator('[data-a=rsend]').click();
  await page.clock.setFixedTime(at('09:10'));
  await post(page, '#仕事場 の片付け');
  await expect(tagList(page)).toHaveText(['#idea2', '#仕事2', '#仕事場1', '#買い物1']);
  // メモの中のタグ。前方が同じ「#仕事場」は含めない
  await cards(page).filter({ hasText: '資料' }).locator('.tag').first().click();
  await expect(page.locator('#q')).toHaveValue('#仕事');
  await expect(body(page)).toHaveText(['#仕事 資料を作る #Idea', '昨日の会議 #仕事']);
  await expect(page.locator('#count')).toHaveText('2 memos');
  const work = page.getByRole('button', { name: '#仕事, 2 memos' });
  await expect(work).toHaveAttribute('aria-pressed', 'true');
  await work.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#q')).toHaveValue('');
  await expect(work).toHaveAttribute('aria-pressed', 'false');
  await expect(work).toBeFocused();
  await expect(cards(page)).toHaveCount(4);
  // 大文字と小文字、全角と半角を区別せず、返信のタグでも見つかる
  await tagList(page).first().click();
  await expect(cards(page)).toHaveCount(2);
  // ほかのタグや文字と組み合わせる
  await page.locator('#q').fill('#仕事 #idea');
  await expect(body(page)).toHaveText(['#仕事 資料を作る #Idea']);
  await page.locator('#q').fill('#仕事 会議');
  await expect(body(page)).toHaveText(['昨日の会議 #仕事']);
  await page.locator('#q').fill('');
  await page.reload();
  await expect(tagList(page)).toHaveCount(4);
  // メモを消すとタグも消える
  await cards(page).filter({ hasText: '牛乳' }).locator('[data-a=del]').click();
  await confirm(page);
  await expect(tagList(page)).toHaveText(['#idea2', '#仕事2', '#仕事場1']);
});

test('タグにしないものを区別し、URL のリンクを妨げない', async ({ page }) => {
  await post(page, '# 見出し\n#12 a#b `#code` https://example.com/#frag #https://example.com/x #<b>x</b>\n```\n#block\n```\n（#かっこ）、#v1-2_3。 #前https://example.com/y');
  await expect(body(page).locator('.tag')).toHaveText(['#かっこ', '#v1-2_3', '#前']);
  await expect(tagList(page)).toHaveCount(3);
  await expect(body(page).locator('a')).toHaveText(['https://example.com/#frag', 'https://example.com/x', 'https://example.com/y']);
  await expect(body(page).locator('b')).toHaveCount(0);
});

test('チェックボックスの行のタグを押しても、チェックは変わらない', async ({ page }) => {
  await post(page, '- [ ] 牛乳 #買い物');
  await body(page).locator('.tag').click();
  await expect(page.locator('#q')).toHaveValue('#買い物');
  await expect(body(page).locator('input')).not.toBeChecked();
});

test('狭い画面では、メニューの中のタグを選ぶと閉じて絞り込む', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 700 });
  await post(page, '牛乳 #買い物');
  await page.locator('#open').click();
  await tagList(page).click();
  await expect(page.locator('#menu')).toBeHidden();
  await expect(page.locator('#title')).toHaveText('Search results');
  await expect(cards(page)).toHaveCount(1);
});

test('狭い画面では、検索欄とボタンを普段は隠し、日付の横のボタンで開く', async ({ page, context }) => {
  const more = page.getByRole('button', { name: 'Search and actions' }), q = page.locator('#q'), bar = page.locator('#bar');
  await expect(bar).toBeVisible();
  await expect(page.locator('#more')).toBeHidden(); // 広い画面では、いつも出しておく
  await page.setViewportSize({ width: 360, height: 700 });
  await post(page, '牛乳 #買い物');
  await post(page, '会議');
  await expect(bar).toBeHidden();
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  // キーボードでも開閉できる
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(bar).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(q).toBeFocused();
  // 文字を消しても隠さず、閉じると検索をやめて元の日に戻る
  await q.fill('会議');
  await expect(cards(page)).toHaveCount(1);
  await q.fill('');
  await expect(q).toBeVisible();
  await q.fill('会議');
  await more.click();
  await expect(bar).toBeHidden();
  await expect(q).toHaveValue('');
  await expect(cards(page)).toHaveCount(2);
  // ボタンを押すと、処理をしてから隠す
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await more.click();
  await page.locator('#copy').click();
  await expect(page.locator('#toast')).toContainText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('会議');
  await expect(bar).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  expect((await download(page, '#save')).text).toContain('会議');
  await expect(bar).toBeHidden();
  // タグで絞り込んでいる間は検索欄を出し、元の日に戻ると隠す
  await body(page).getByRole('button', { name: '#買い物' }).click();
  await expect(q).toHaveValue('#買い物');
  await expect(q).toBeVisible();
  await page.locator('#now').click();
  await expect(bar).toBeHidden();
  await expect(cards(page)).toHaveCount(2);
  // 再読み込みすると、隠した状態から始まる
  await more.click();
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
  await expect(bar).toBeHidden();
});

test('.md で書き出せる', async ({ page }) => {
  await post(page, '朝のメモ');
  const day = await download(page, '#save');
  expect(day.name).toBe('2026-03-10.md');
  expect(day.text).toBe('# 2026-03-10 (Tue)\n\n## 09:05\n\n朝のメモ\n');
  await page.locator('#prev').click();
  await post(page, '前日のメモ');
  const all = await download(page, '#all');
  expect(all.name).toBe('m3m0-all-2026-03-10.md');
  expect(all.text).toMatch(/前日のメモ\n\n---\n\n# 2026-03-10 \(Tue\)/);
});

test('1行目の後が空行で文章が続くメモは、書き出しの見出しに1行目を入れる', async ({ page }) => {
  const t = at('08:00').getTime();
  const texts = ['題名\n\n本文1\n\n本文2', '# 見出し記号\n \n\n  字下げ', '1行だけ', '1行目\n2行目\n\n4行目', '空行で終わる\n\n', '- 項目\n\n本文', '```\n\ncode\n```', '\n\n空行で始まる'];
  const posts = Object.fromEntries(texts.map((x, i) => ['p' + i, { t: t + i, h: '08:00', x }]));
  posts.r = { t: t + 99, h: '08:30', d: '2026-03-11', x: '返信の題名\n\n返信の本文', r: 'p0' };
  await restore(page, backup(posts));
  await expect(cards(page)).toHaveCount(texts.length);
  const md = (await download(page, '#save')).text;
  expect(md).toBe('# 2026-03-10 (Tue)\n\n' + [
    '## 08:00 題名\n\n本文1\n\n本文2\n',
    '### 08:30 (Mar 11) 返信の題名\n\n返信の本文\n',
    '## 08:00 見出し記号\n\n  字下げ\n',
    ...texts.slice(2).map(x => `## 08:00\n\n${x}\n`),
  ].join('\n'));
});

test('バックアップしたファイルを、別のブラウザ環境で復元できる', async ({ page, browser }) => {
  await post(page, '引き継ぐメモ');
  const file = await download(page, '#backup');
  expect(file.name).toBe('m3m0-backup-2026-03-10.json');
  await expect(page.locator('#last')).toHaveText('2026-03-10');

  const other = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const p2 = await other.newPage();
  await p2.clock.setFixedTime(at('10:00'));
  await p2.goto(URL_);
  await expect(cards(p2)).toHaveCount(0);
  await restore(p2, file.text);
  await expect(p2.locator('#toast')).toContainText('Restored 1 memo');
  await expect(body(p2)).toHaveText(['引き継ぐメモ']);
  await other.close();
});

test('復元は今あるメモを消さず、あとから編集されたほうを残す', async ({ page }) => {
  await post(page, '手元だけのメモ');
  const t = at('08:00').getTime();
  await restore(page, backup({ a: { t, h: '08:00', x: '新しい', e: t + 2000 }, b: { t: t + 1, h: '08:00', x: '古い' } }));
  await expect(body(page)).toHaveText(['新しい', '古い', '手元だけのメモ']);
  await restore(page, backup({ a: { t, h: '08:00', x: '上書きされない', e: t + 1000 }, b: { t: t + 1, h: '08:00', x: '更新後', e: t + 3000 } }));
  await expect(body(page)).toHaveText(['新しい', '更新後', '手元だけのメモ']);
});

test('壊れたファイルや形式の違うファイルは復元しない', async ({ page }) => {
  await post(page, '元のメモ');
  const good = { t: 1, h: '08:00', x: '混入' };
  for (const bad of ['{', { app: 'other', days: {} }, backup({ ok: good, 'bad id!': good }), backup({ ok: good, ng: { ...good, t: 'x' } })]) {
    await page.locator('#toast').evaluate(e => { e.hidden = true; });
    await restore(page, bad);
    await expect(page.locator('#toast')).toBeVisible();
    await expect(page.locator('#toast')).toContainText('Not an m3m0 backup file');
  }
  await page.reload();
  await expect(body(page)).toHaveText(['元のメモ']);
});

test('別のタブでの投稿がすぐ反映される', async ({ page, context }) => {
  const tab = await context.newPage();
  await tab.clock.setFixedTime(at('09:06'));
  await tab.goto(URL_);
  await expect(tab.locator('#empty')).toContainText('Write your first memo of the day');
  await post(tab, '別タブのメモ');
  await expect(body(page)).toHaveText(['別タブのメモ']);
});

test('フッタに著作権、版番号、コミット番号、リンクを表示する', async ({ page }) => {
  await expect(page.locator('#about')).toHaveText(/^© 2026 3x4and2 · v\d+\.\d+\.\d+ \(([0-9a-f]{7}|dev)\) · Changelog · GitHub$/);
  const version = (await page.locator('#version').textContent()).match(/^v(\S+)/)[1];
  const latest = readFileSync(resolve(__dirname, '..', 'CHANGELOG.md'), 'utf8').match(/^## (\S+?)（/m)[1];
  expect(latest, 'CHANGELOG の最新の版').toBe(version);
  expect(await page.locator('#about a').evaluateAll(l => l.map(a => [a.getAttribute('href'), a.target, a.rel]))).toEqual([
    ['https://github.com/teqnika/m3m0/blob/main/CHANGELOG.md', '_blank', 'noopener noreferrer'],
    ['https://github.com/teqnika/m3m0', '_blank', 'noopener noreferrer'],
  ]);
});

test('IndexedDB の使用量を表示し、投稿、削除、別タブの変更で更新する', async ({ page, context }) => {
  const used = page.locator('footer #used');
  await expect(page.locator('footer #usage')).toHaveText(/^IndexedDB usage: \d+ KB$/);
  // 圧縮で小さくならないよう、不規則な文字列を使う
  const big = page => page.evaluate(() => Array.from({ length: 200000 }, () => String.fromCharCode(0x4e00 + Math.random() * 20000)).join(''));
  // 1 件で約 400 KB。下書きなどを置く m3m0-settings の約 72 KB も加わる
  await post(page, await big(page));
  await expect(used).toHaveText(/^[45]\d\d KB$/);
  const tab = await context.newPage();
  await tab.clock.setFixedTime(at('09:06'));
  await tab.goto(URL_);
  await expect(cards(tab)).toHaveCount(1);
  await post(tab, await big(tab));
  await expect(used).toHaveText(/^[89]\d\d KB$/);
  await tab.close();
  await cards(page).first().locator('[data-a=del]').click();
  await confirm(page);
  await expect(cards(page)).toHaveCount(1);
  await expect(used).toHaveText(/^[45]\d\d KB$/);
});

test('使用量の単位を切り替え、値を得られないときはそう表示する', async ({ page }) => {
  const used = page.locator('#used');
  for (const [result, text] of [
    [{ usage: 0, usageDetails: {} }, '0 KB'],
    [{ usageDetails: { indexedDB: 1 } }, '1 KB'],
    [{ usageDetails: { indexedDB: 5 * 2 ** 20 } }, '5.0 MB'],
    [{ usageDetails: { indexedDB: 1.5 * 2 ** 30 } }, '1.5 GB'],
    [{ usage: 100 }, 'Unavailable'],
    [null, 'Unavailable'],
  ]) {
    await used.evaluate((e, r) => {
      e.textContent = '';
      navigator.storage.estimate = async () => { if (!r) throw new Error('失敗'); return r; };
      document.dispatchEvent(new Event('visibilitychange'));
    }, result);
    await expect(used).toHaveText(text);
  }
});

test('行き先を見間違えやすい URL はリンクにしない', async ({ page }) => {
  await post(page, 'https://example.com@evil.example/ https://example.com%2f@evil.example/ https://a%2eexample/ https://example.com/a%20b@c');
  await expect(body(page).locator('a')).toHaveText(['https://example.com/a%20b@c']);
  await expect(body(page)).toContainText('https://example.com@evil.example/');
});

test('URL の後に続く文章や記号を、リンクに含めない', async ({ page }) => {
  const x = '最新の28件は[モデル一覧](https://example.com/models)で「Free Endpoint」に絞ると確認できます。';
  await post(page, `${x}\n(https://example.com/a)で「b」 https://example.com/c「d」 https://example.com/A_(B) See https://example.com/e. https://example.com/f?g=1,2, https://example.com/日本語（h）`);
  const a = body(page).locator('a');
  await expect(a).toHaveText(['モデル一覧', ...['a', 'c', 'A_(B)', 'e', 'f?g=1,2', '日本語'].map(p => `https://example.com/${p}`)]);
  await expect(a.first()).toHaveAttribute('href', 'https://example.com/models');
  await expect(body(page)).toContainText('最新の28件はモデル一覧 example.comで「Free Endpoint」に絞ると確認できます。');
  expect((await download(page, '#save')).text).toContain(x); // 本文は変えない
});

test('Markdown のリンクは、文字と行き先のホスト名を表示する', async ({ page }) => {
  await post(page, '[<b>x</b>](https://example.com/A_(B)) [https://good.example/](https://evil.example/) [y](https://example.com@evil.example/) [z](javascript:alert(1)) `[c](https://example.com/c)`');
  const a = body(page).locator('a');
  await expect(a).toHaveText(['<b>x</b>', 'https://evil.example/']);
  await expect(a.first()).toHaveAttribute('href', 'https://example.com/A_(B)');
  await expect(body(page).locator('small')).toHaveText(['example.com']);
  await expect(body(page)).toContainText('[y](https://example.com@evil.example/) [z](javascript:alert(1)) [c](https://example.com/c)');
});

test('太字の中の URL と Markdown のリンクも、リンクになる', async ({ page }) => {
  await post(page, '**[名前](https://example.com/a)** **詳しくは https://example.com/b** **`https://example.com/c` #太字 <b>x</b> https://example.com@evil.example/** #タグ');
  const strong = body(page).locator('strong');
  await expect(strong).toHaveText(['名前 example.com', '詳しくは https://example.com/b', 'https://example.com/c #太字 <b>x</b> https://example.com@evil.example/']);
  await expect(strong.locator('a')).toHaveText(['名前', 'https://example.com/b']);
  await expect(strong.locator('a').first()).toHaveAttribute('href', 'https://example.com/a');
  await expect(strong.locator('code')).toHaveText('https://example.com/c');
  await expect(body(page).locator('.tag')).toHaveText(['#タグ']);
  await expect(tagList(page)).toHaveCount(1);
});

test('長い URL は 40 文字に短縮し、ホスト名は途中で切らない', async ({ page }) => {
  const u = `https://example.com/${'a'.repeat(50)}`, host = `https://www.example.com.${'long.'.repeat(8)}example`, fit = `https://example.com/${'b'.repeat(20)}`;
  await post(page, `${u} ${host}/path ${fit}`);
  await expect(body(page).locator('a')).toHaveText([`https://example.com/${'a'.repeat(19)}…`, `${host}…`, fit]);
  await expect(body(page).locator('a').first()).toHaveAttribute('href', u);
  await expect(body(page).locator('a').first()).toHaveAttribute('title', u);
  expect((await download(page, '#save')).text).toContain(u);
});

for (const width of [360, 1000]) for (const colorScheme of ['light', 'dark']) {
  test(`${width}px・${colorScheme} で、はみ出さず、コントラスト比が 4.5:1 以上`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.emulateMedia({ colorScheme });
    await page.locator('#prev').click(); // Today ボタンも並び、ヘッダが最も混み合う
    await post(page, `# 見出し\n**太字** \`code\` https://example.com/${'a'.repeat(80)}\n- [x] 済\n- 項目 #タグ #${'long'.repeat(20)}\n> 引用\n\`\`\`\ncode\n\`\`\``);
    if (width === 360) await page.locator('#open').click(); // メニューの中も確かめる
    await expect(page.locator('#days')).toBeVisible();
    const check = () => page.evaluate(() => {
      const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const rgba = c => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
      const mix = (f, b, a = f[3]) => [0, 1, 2].map(i => f[i] * a + b[i] * (1 - a)).concat(1);
      const parents = e => { const l = []; for (; e; e = e.parentElement) l.unshift(e); return l; };
      const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (e, color) => {
        const bg = parents(e).reduce((b, x) => mix(rgba(getComputedStyle(x).backgroundColor), b), [255, 255, 255, 1]);
        const fg = mix(rgba(color), bg, parents(e).reduce((o, x) => o * getComputedStyle(x).opacity, 1));
        const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
      };
      const bad = [];
      for (const e of document.querySelectorAll('body *')) {
        if (e.closest('script,style,svg') || !e.getClientRects().length) continue;
        const name = `${e.tagName}#${e.id}.${e.className}`;
        const text = [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim());
        if (text && !e.disabled) { const r = ratio(e, getComputedStyle(e).color); if (r < 4.5) bad.push(`${name} ${r.toFixed(2)}`); }
        if (e.placeholder) { const r = ratio(e, getComputedStyle(e, '::placeholder').color); if (r < 4.5) bad.push(`${name} の案内文 ${r.toFixed(2)}`); }
        const box = e.getBoundingClientRect();
        if (box.right > innerWidth + 0.5 || (/^(MAIN|HEADER|FORM|FOOTER|H1)$/.test(e.tagName) && e.scrollWidth > e.clientWidth)) bad.push(`${name} がはみ出す`);
      }
      return bad;
    });
    expect(await check()).toEqual([]);
    if (width === 360) {
      await page.keyboard.press('Escape');
      await page.locator('#more').click(); // 隠している検索欄とボタンも確かめる
      await expect(page.locator('#bar')).toBeVisible();
      expect(await check()).toEqual([]);
    }
    // 通知は入力欄に重ならない
    await page.locator('[data-a=del]').click();
    await expect(page.locator('#ask')).toBeVisible();
    expect(await check()).toEqual([]); // 削除の確認画面
    await confirm(page);
    await expect(page.locator('#toast')).toBeVisible();
    const toast = await page.locator('#toast').boundingBox(), form = await page.locator('#form').boundingBox();
    expect(toast.y + toast.height).toBeLessThanOrEqual(form.y);
    expect(toast.x).toBeGreaterThanOrEqual(form.x);
  });
}

test('キーボードだけで投稿、編集、削除、取り消しができる', async ({ page }) => {
  const tabTo = async selector => {
    for (let i = 0; i < 40; i++) {
      if (await page.evaluate(s => document.activeElement.matches(s), selector)) return;
      await page.keyboard.press('Tab');
    }
    throw new Error(`Tab で ${selector} に移れない`);
  };
  await tabTo('#draft');
  await page.keyboard.type('キーで投稿');
  await page.keyboard.press('Control+Enter');
  await expect(body(page)).toHaveText(['キーで投稿']);
  await tabTo('[data-a=edit]');
  await page.keyboard.press('Enter');
  await page.keyboard.type('と編集');
  await page.keyboard.press('Control+Enter');
  await expect(body(page)).toHaveText(['キーで投稿と編集']);
  await tabTo('[data-a=del]');
  await page.keyboard.press('Enter');
  await expect(page.locator('#ask button', { hasText: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#ask')).toBeHidden();
  await expect(page.locator('[data-a=del]')).toBeFocused(); // やめると、元のボタンに戻る
  await expect(body(page)).toHaveText(['キーで投稿と編集']);
  await page.keyboard.press('Enter');
  await tabTo('#ask [value=yes]');
  await page.keyboard.press('Enter');
  await expect(cards(page)).toHaveCount(0);
  await tabTo('#toast button');
  await page.keyboard.press('Enter');
  await expect(body(page)).toHaveText(['キーで投稿と編集']);
});

const LIGHT = 'rgb(238, 241, 240)', DARK = 'rgb(13, 20, 22)';
const background = (page, color) => expect(page.locator('body')).toHaveCSS('background-color', color);

test('テーマを選ぶと配色が変わり、別のタブにも反映される', async ({ page, context }) => {
  const theme = page.getByRole('combobox', { name: 'Theme' });
  await expect(theme.locator('option')).toHaveText(['Auto', 'Light', 'Dark']);
  // Auto は OS の設定に従う
  await expect(theme).toHaveValue('');
  await page.emulateMedia({ colorScheme: 'dark' });
  await background(page, DARK);
  // OS の設定より、選んだテーマを優先する
  await theme.selectOption('Light');
  await background(page, LIGHT);
  const tab = await context.newPage(); // OS の設定はライト
  await tab.goto(URL_);
  await expect(tab.locator('#theme')).toHaveValue('light');
  await theme.selectOption('Dark');
  await background(page, DARK);
  await expect(tab.locator('#theme')).toHaveValue('dark');
  await background(tab, DARK);
  // Auto に戻すと、どちらのタブもそれぞれの OS の設定に従う
  await theme.selectOption('Auto');
  await background(page, DARK);
  await expect(tab.locator('#theme')).toHaveValue('');
  await background(tab, LIGHT);
});

test('選んだテーマが再読み込み後も残り、localStorage を読めなくても戻る', async ({ page }) => {
  // 選んだ直後の数ミリ秒で再読み込みすると IndexedDB への書き込みが間に合わないため、保存を待つ
  const saved = value => expect.poll(() => page.evaluate(() => new Promise(done => {
    const q = indexedDB.open('m3m0-settings', 1);
    q.onsuccess = () => {
      const r = q.result.transaction('settings').objectStore('settings').get('m3m0-theme');
      r.onsuccess = () => { q.result.close(); done(r.result); };
    };
  }))).toBe(value);
  await page.locator('#theme').selectOption('Dark');
  await saved('dark');
  await page.reload();
  await expect(page.locator('#theme')).toHaveValue('dark');
  await background(page, DARK);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#theme')).toHaveValue('dark');
  await background(page, DARK);
  await page.locator('#theme').selectOption('Auto');
  await saved('');
  await page.reload();
  await expect(page.locator('#theme')).toHaveValue('');
  await background(page, LIGHT);
});

test('保存したテーマは body ができる前に決まり、不正な値は使わない', async ({ page }) => {
  await page.addInitScript(() => {
    // localStorage がまれに空に見える Chromium の動作に左右されないよう、読み取りの結果を固定する
    const value = new URLSearchParams(location.search).get('theme');
    Storage.prototype.getItem = key => (key === 'm3m0-theme' ? value : null);
    new MutationObserver((_, o) => {
      if (!document.body) return;
      window.themeAtBody = document.documentElement.dataset.theme || '';
      o.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  for (const [value, expected] of [['dark', 'dark'], ['light', 'light'], ['x', '']]) {
    await page.goto(`${URL_}?theme=${value}`);
    expect(await page.evaluate(() => window.themeAtBody)).toBe(expected);
    await expect(page.locator('#theme')).toHaveValue(expected);
  }
});

test('AI の要約は、前の版で投稿したものも、画面と書き出しの先頭に置く', async ({ page }) => {
  const t = at('08:00').getTime(), p = (x, n, r) => ({ t: t + n, h: `08:0${n}`, x, ...(r && { r }) });
  await restore(page, backup({ a: p('Summary of a book', 0), b: p('## Summary\n\n- 新', 2), c: p('# Summary\n\n- 旧', 1), d: p('# Summary\n\n返信', 3, 'a') }));
  await expect(body(page)).toHaveText(['Summary旧', 'Summary新', 'Summary of a book', 'Summary返信']);
  expect((await download(page, '#save')).text).toBe('# 2026-03-10 (Tue)\n\n## Summary\n\n- 旧\n\n## Summary\n\n- 新\n\n## 08:00\n\nSummary of a book\n\n### 08:03 Summary\n\n返信\n');
});

test('iPhone のホーム画面から開いたときは、共有メニューで保存する', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.standalone = true;
    navigator.canShare = () => true;
    navigator.share = async ({ files: [f] }) => {
      if (window.cancel) throw new DOMException('', 'AbortError');
      window.shared = [f.name, f.type, await f.text()];
    };
  });
  await page.reload();
  await post(page, 'メモ');
  // 共有メニューを閉じたときは、保存したことにしない
  await page.evaluate(() => { window.cancel = true; });
  await page.locator('#backup').click();
  await page.locator('#save').click();
  await expect(page.locator('#toast')).toBeHidden();
  await expect(page.locator('#last')).toHaveText('Never');
  await page.evaluate(() => { window.cancel = false; });
  await page.locator('#save').click();
  await expect(page.locator('#toast')).toContainText('Saved 2026-03-10.md');
  expect(await page.evaluate(() => window.shared)).toEqual(['2026-03-10.md', 'text/markdown', expect.stringContaining('メモ')]);
  await page.locator('#backup').click();
  await expect(page.locator('#last')).toHaveText('2026-03-10');
  expect((await page.evaluate(() => window.shared)).slice(0, 2)).toEqual(['m3m0-backup-2026-03-10.json', 'application/json']);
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
const tray = page => page.locator('form [data-pics] .pic');
const pics = page => page.locator('#posts .pics:not([data-pics]) .pic img');
const imageIds = page => page.evaluate(() => new Promise(ok => {
  const q = indexedDB.open('m3m0-images');
  q.onupgradeneeded = () => q.transaction.abort();
  q.onerror = () => ok([]);
  q.onsuccess = () => { const r = q.result.transaction('images').objectStore('images').getAllKeys(); r.onsuccess = () => { q.result.close(); ok(r.result); }; };
}));

test('画像だけのメモと、文章に画像を付けたメモを投稿でき、押すと大きく開く。再読み込み後も残る', async ({ page }) => {
  await attach(page, [file(await picture(page, 4000, 3000)), file(await picture(page))]);
  await expect(tray(page)).toHaveCount(2);
  await tray(page).nth(1).locator('.rm').click();
  await expect(tray(page).locator('.rm')).toBeFocused();
  await page.locator('#send').click();
  await expect(pics(page)).toHaveCount(1);
  await expect(tray(page)).toHaveCount(0);
  await expect(page.locator('#send')).toBeDisabled();
  await page.clock.setFixedTime(at('09:06'));
  await attach(page, file(await picture(page)));
  await post(page, '写真つき');
  await page.reload();
  await expect(pics(page)).toHaveCount(2);
  await expect(pics(page).nth(1)).toHaveAttribute('src', /^blob:/);
  expect(await shown(pics(page))).toEqual([480, 400]);
  await expect(body(page)).toHaveText(['写真つき']);
  await page.locator('#posts .pic').first().click();
  await expect(page.locator('#view p')).toHaveText('');
  expect(await shown(page.locator('#view img'))).toEqual([2048]);
  await page.locator('[data-v=size]').click();
  await expect(page.locator('[data-v=size]')).toHaveAttribute('aria-pressed', 'true');
  expect((await page.locator('#view img').boundingBox()).width).toBe(2048);
  await page.keyboard.press('Escape');
  await expect(page.locator('#view')).toBeHidden();
  await expect(page.locator('#posts .pic').first()).toBeFocused();
});

test('写真の向きを直し、撮影場所などの情報を残さない', async ({ page }) => {
  // 右に90度回して表示する指定と、撮影場所の代わりの文字を入れた EXIF
  const jpg = await picture(page, 400, 300, 'image/jpeg');
  const tiff = Buffer.concat([Buffer.from('4d4d002a00000008000101120003000000010006000000000000', 'hex'), Buffer.from('GPS-SECRET')]);
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
  const size = Buffer.alloc(2); size.writeUInt16BE(exif.length + 2);
  await attach(page, file(Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xe1]), size, exif, jpg.subarray(2)]), 'a.jpg', 'image/jpeg'));
  await page.locator('#send').click();
  await expect(pics(page)).toHaveCount(1);
  const saved = Buffer.from(JSON.parse((await download(page, '#backup')).text).images[0].data, 'base64');
  expect(saved.includes('GPS-SECRET')).toBe(false);
  expect(saved.includes('Exif')).toBe(false);
  const [w, h, top] = await page.evaluate(async s => {
    const i = new Image(); i.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(s), c => c.charCodeAt(0))])); await i.decode();
    const c = document.createElement('canvas'), x = c.getContext('2d'); c.width = i.width; c.height = i.height; x.drawImage(i, 0, 0);
    return [i.width, i.height, [...x.getImageData(150, 20, 1, 1).data]];
  }, saved.toString('base64'));
  expect([w, h]).toEqual([300, 400]);
  expect(top[0]).toBeGreaterThan(200); // 左にあった赤が上に来る
});

test('貼り付けとドラッグで、書いている場所に画像を付ける。文字と一緒なら文字を優先する', async ({ page }) => {
  await post(page, 'メモ');
  const give = (target, type, data, text = '') => page.evaluate(([target, type, data, text]) => {
    const d = new DataTransfer();
    d.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'a', { type: 'image/png' }));
    if (text) d.setData('text/plain', text);
    const e = type === 'paste' ? new ClipboardEvent(type, { clipboardData: d, bubbles: true, cancelable: true }) : new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true });
    document.querySelector(target).dispatchEvent(e);
    return e.defaultPrevented;
  }, [target, type, data, text]);
  const png = (await picture(page)).toString('base64');
  expect(await give('#draft', 'paste', png, 'セル')).toBe(false);
  expect(await give('#draft', 'paste', png)).toBe(true);
  await expect(tray(page)).toHaveCount(1);
  expect(await give('#log', 'dragover', png)).toBe(true);
  expect(await give('#log', 'drop', png)).toBe(true);
  await expect(tray(page)).toHaveCount(2);
  await page.locator('[data-a=edit]').click();
  await page.locator('#editbox').fill('編集中');
  await give('#editbox', 'paste', png);
  await expect(page.locator('.edit .pic')).toHaveCount(1);
  await expect(page.locator('#editbox')).toHaveValue('編集中');
  await page.locator('[data-a=ok]').click();
  await expect(pics(page)).toHaveCount(1);
  await page.locator('[data-a=reply]').click();
  await give('#replybox', 'drop', png);
  await expect(page.locator('.rbox .pic')).toHaveCount(1);
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep .pic')).toHaveCount(1);
  await expect(tray(page)).toHaveCount(2);
});

test('画像ではないファイルと、読めない画像を付けない', async ({ page }) => {
  await attach(page, file(Buffer.from('not an image')));
  await expect(page.locator('#toast span')).toHaveText('Could not read 1 file. This browser may not support the format.');
  await expect(tray(page)).toHaveCount(0);
  await expect(page.locator('#send')).toBeDisabled();
});

test('1つのメモに付けられる画像は 20 枚まで', async ({ page }) => {
  await attach(page, Array(21).fill(file(await picture(page, 20, 20))));
  await expect(page.locator('#toast span')).toHaveText('Up to 20 images per memo');
  await expect(tray(page)).toHaveCount(20);
});

test('投稿していない画像も、下書きとして再読み込み後に残る', async ({ page }) => {
  await attach(page, file(await picture(page)));
  await expect.poll(async () => (await setting(page, 'm3m0-draft-images'))?.length).toBe(1);
  await page.reload();
  await expect(tray(page)).toHaveCount(1);
  await page.locator('#send').click();
  await expect(pics(page)).toHaveCount(1);
  await expect.poll(async () => (await setting(page, 'm3m0-draft-images')).length).toBe(0);
  await page.reload();
  await expect(pics(page)).toHaveCount(1);
  await expect(tray(page)).toHaveCount(0);
});

test('削除した画像は「Undo」で戻り、1日たつと消える。翌日にコピーした画像は残る', async ({ page }) => {
  await attach(page, [file(await picture(page)), file(await picture(page))]);
  await post(page, '写真');
  await page.locator('[data-a=del]').click();
  await expect(page.locator('#asktext')).toHaveText('写真 (2 images)');
  await confirm(page);
  await expect(cards(page)).toHaveCount(0);
  await page.locator('#toast button').click();
  await expect(pics(page)).toHaveCount(2);
  expect(await shown(pics(page))).toEqual([400, 400]);
  await page.locator('[data-a=next]').click();
  await expect(page.locator('#toast span')).toHaveText('Copied to Mar 11');
  await page.locator('[data-a=edit]').click();
  await page.locator('.edit .rm').first().click();
  await page.locator('.edit .rm').first().click();
  await page.locator('[data-a=ok]').click();
  await expect(pics(page)).toHaveCount(0);
  await page.locator('#next').click();
  await page.locator('[data-a=edit]').click();
  await page.locator('.edit .rm').first().click();
  await page.locator('[data-a=ok]').click();
  await expect(pics(page)).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => new Promise(ok => { const q = indexedDB.open('m3m0-images'); q.onsuccess = () => { const r = q.result.transaction('unused').objectStore('unused').count(); r.onsuccess = () => { q.result.close(); ok(r.result); }; }; }))).toBe(1);
  expect(await imageIds(page)).toHaveLength(2);
  await page.clock.setFixedTime(new Date(at('09:06').getTime() + 864e5));
  await page.reload();
  await expect.poll(async () => (await imageIds(page)).length).toBe(1);
  await expect(pics(page)).toHaveCount(1);
  expect(await shown(pics(page))).toEqual([400]);
});

test('画像をバックアップから戻せ、途中で切れたファイルは何も復元しない', async ({ page, browser }) => {
  await attach(page, [file(await picture(page)), file(await picture(page))]);
  await post(page, '写真');
  const { text } = await download(page, '#backup');
  await expect(page.locator('#toast span')).toHaveText('Backed up 1 memo');
  expect(JSON.parse(text).images).toHaveLength(2); // 全体も正しい JSON
  await restore(page, text);
  await expect(page.locator('#toast span')).toHaveText('Nothing to restore');
  for (const data of [text, JSON.stringify(JSON.parse(text), null, 2)]) { // 別のツールで整形し直したものも読める
    const context = await browser.newContext(), other = await context.newPage();
    await other.clock.setFixedTime(at('09:05'));
    await other.goto(URL_);
    await restore(other, text.slice(0, -4));
    await expect(other.locator('#toast span')).toHaveText('Not an m3m0 backup file');
    await expect(cards(other)).toHaveCount(0);
    await restore(other, data);
    await expect(other.locator('#toast span')).toHaveText('Restored 1 memo and 2 images');
    await expect(pics(other)).toHaveCount(2);
    expect(await shown(pics(other))).toEqual([400, 400]);
    await context.close();
  }
});

// 書き出した ZIP を展開する。壊れていないことは、Python の標準機能で確かめる
function unzip(path) {
  const code = 'import sys,zipfile,json,base64\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:[base64.b64encode(z.read(i)).decode(),list(i.date_time)] for i in z.infolist()}))';
  const files = JSON.parse(execFileSync('python3', ['-I', '-c', code, path], { maxBuffer: 2 ** 26 }));
  return Object.fromEntries(Object.entries(files).map(([k, [v, time]]) => [k, { data: Buffer.from(v, 'base64'), time }]));
}
async function exportZip(page, button) {
  const [d] = await Promise.all([page.waitForEvent('download'), page.locator(button).click()]);
  return { name: d.suggestedFilename(), files: unzip(await d.path()) };
}

test('画像があるメモは、Markdown と画像を ZIP で書き出す。コピーには画像の数だけを書く', async ({ page, context }) => {
  await attach(page, file(await picture(page)));
  await page.locator('#send').click();
  await expect(page.locator('#days i')).toHaveText('Image');
  await page.clock.setFixedTime(at('09:06'));
  await attach(page, [file(await picture(page, 300)), file(await picture(page, 200))]);
  await post(page, '写真');
  const day = await exportZip(page, '#save');
  await expect(page.locator('#toast span')).toHaveText('Saved 2026-03-10.zip');
  expect(day.name).toBe('2026-03-10.zip');
  expect(Object.keys(day.files)).toEqual(['2026-03-10.md', 'images/2026-03-10-1.jpg', 'images/2026-03-10-2.jpg', 'images/2026-03-10-3.jpg']);
  expect(day.files['2026-03-10.md'].data.toString()).toBe('# 2026-03-10 (Tue)\n\n## 09:05\n\n![Image](images/2026-03-10-1.jpg)\n\n## 09:06\n\n写真\n\n![Image](images/2026-03-10-2.jpg)\n\n![Image](images/2026-03-10-3.jpg)\n');
  expect(day.files['2026-03-10.md'].time).toEqual(await page.evaluate(() => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), 0]; }));
  // 大きいほうの画像が、対応する順番で入っている
  const widths = await page.evaluate(l => Promise.all(l.map(async s => { const i = new Image(); i.src = URL.createObjectURL(m3m0.util.blob(s)); await i.decode(); return i.naturalWidth; })),
    [1, 2, 3].map(n => day.files[`images/2026-03-10-${n}.jpg`].data.toString('base64')));
  expect(widths).toEqual([400, 300, 200]);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#copy').click();
  await expect(page.locator('#toast span')).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('# 2026-03-10 (Tue)\n\n## 09:05\n\n(1 image)\n\n## 09:06\n\n写真\n\n(2 images)\n');

  // すべての日。翌日にコピーして共通になった画像は、1つだけ入れる
  await cards(page).nth(1).locator('[data-a=next]').first().click();
  await expect(page.locator('#days button')).toHaveCount(2);
  const all = await exportZip(page, '#all');
  expect(all.name).toBe('m3m0-all-2026-03-10.zip');
  expect(Object.keys(all.files)).toEqual(['m3m0-all-2026-03-10.md', ...Object.keys(day.files).slice(1)]);
  const md = all.files['m3m0-all-2026-03-10.md'].data.toString();
  expect(md).toContain('\n---\n\n# 2026-03-11 (Wed)');
  expect(md.match(/images\/2026-03-10-2\.jpg/g)).toHaveLength(2);
});

test('画像が見つからないときも、残りを書き出して知らせる', async ({ page }) => {
  const posts = { a: { t: at('08:00').getTime(), h: '08:00', x: '写真', i: ['gone'] } };
  await restore(page, backup(posts));
  await expect(cards(page)).toHaveCount(1);
  const md = await download(page, '#save');
  expect(md).toEqual({ name: '2026-03-10.md', text: '# 2026-03-10 (Tue)\n\n## 08:00\n\n写真\n\n(Image not found)\n' });
  await expect(page.locator('#toast span')).toHaveText('Saved 2026-03-10.md. 1 image not found');
});

test('iPhone のホーム画面から画像を書き出すとき、共有メニューが開かなければ、もう一度押して保存できる', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.standalone = true;
    navigator.canShare = () => true;
    navigator.share = async ({ files: [f] }) => {
      if (window.refuse) throw new DOMException('', window.refuse);
      window.shared = [f.name, f.type];
    };
  });
  await page.reload();
  await attach(page, file(await picture(page)));
  await post(page, '写真');
  await page.evaluate(() => { window.refuse = 'AbortError'; });
  await page.locator('#save').click();
  await expect(page.locator('#toast span')).toHaveText('Export canceled');
  await page.evaluate(() => { window.refuse = 'NotAllowedError'; });
  await page.locator('#save').click();
  await expect(page.locator('#toast span')).toHaveText('Export is ready');
  await page.evaluate(() => { window.refuse = ''; });
  await page.locator('#toast button').click();
  await expect(page.locator('#toast span')).toHaveText('Saved 2026-03-10.zip');
  expect(await page.evaluate(() => window.shared)).toEqual(['2026-03-10.zip', 'application/zip']);
});

test('幅の狭い画面でも、画像を付けた入力欄と一覧が横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 700 });
  await attach(page, Array(6).fill(file(await picture(page, 20, 20))));
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#log').scrollWidth <= document.querySelector('#log').clientWidth);
  expect(await fits()).toBe(true);
  await expect(page.locator('#send')).toBeInViewport();
  await post(page, '写真');
  expect(await fits()).toBe(true);
  await page.locator('[data-a=edit]').click();
  expect(await fits()).toBe(true);
});

test.describe('画像の切り替え', () => {
  test.use({ hasTouch: true });
  // 幅がそれぞれ違う画像を付けたメモを投稿し、開く
  async function openImages(page, n, first = 0) {
    const files = [];
    for (let i = 0; i < n; i++) files.push(file(await picture(page, 600 + i * 10, 600)));
    await attach(page, files);
    await page.locator('#send').click();
    await expect(pics(page)).toHaveCount(n);
    await page.locator('#posts .pic').nth(first).click();
  }
  const at = page => page.locator('#view p');
  // 画面の中央に見えている画像の幅
  const visible = page => page.evaluate(() => { const r = document.querySelector('#view .area').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).naturalWidth; });
  async function flick(page, x, down = 0, { fingers = 1, wait = 0 } = {}) {
    const c = await page.context().newCDPSession(page), { width, height } = page.viewportSize(), y = height / 2 - down / 2;
    const send = (type, ...touchPoints) => c.send('Input.dispatchTouchEvent', { type, touchPoints });
    const points = i => Array.from({ length: fingers }, (_, id) => ({ x: width / 2 - x / 2 + x * i / 10 + id * 60, y: y + down * i / 10, id }));
    await send('touchStart', ...points(0));
    for (let i = 1; i <= 10; i++) await send('touchMove', ...points(i));
    await page.waitForTimeout(wait);
    await send('touchEnd');
  }

  test('フリック、矢印キー、ボタンで、同じメモの画像を切り替える', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await openImages(page, 4, 1);
    await expect(at(page)).toHaveText('2 / 4');
    expect(await visible(page)).toBe(610);
    await flick(page, -250);
    await expect(at(page)).toHaveText('3 / 4');
    await expect.poll(() => visible(page)).toBe(620);
    await flick(page, 250);
    await expect(at(page)).toHaveText('2 / 4');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft'); // 最初の画像より前には進まない
    await expect(at(page)).toHaveText('1 / 4');
    await expect.poll(() => visible(page)).toBe(600);
    await expect(page.locator('[data-v=prev]')).toBeDisabled();
    await page.locator('[data-v=next]').focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
    await expect(at(page)).toHaveText('4 / 4');
    await expect.poll(() => visible(page)).toBe(630);
    await expect(page.locator('[data-v=prev]')).toBeFocused();
    await page.setViewportSize({ width: 700, height: 390 }); // 画面を回しても、同じ画像のまま
    await expect.poll(() => visible(page)).toBe(630);
    await expect(at(page)).toHaveText('4 / 4');
    // 表示中の画像の前後だけを読み込む
    expect(await page.locator('#view img').evaluateAll(l => l.map(i => i.naturalWidth >= 600))).toEqual([false, false, true, true]);
    await page.keyboard.press('Escape');
    await expect(page.locator('#view')).toBeHidden();
    await expect(page.locator('#posts .pic').nth(1)).toBeFocused();
  });

  test('実際の大きさのときは、フリックで切り替わらず画像の中を動かせる', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await openImages(page, 2);
    await expect(at(page)).toHaveText('1 / 2');
    await page.locator('[data-v=size]').click();
    await flick(page, -250);
    await flick(page, -250);
    await expect.poll(() => page.locator('#view .slide').first().evaluate(e => e.scrollLeft)).toBe(210);
    await expect(at(page)).toHaveText('1 / 2');
    await page.locator('[data-v=next]').click();
    await expect(at(page)).toHaveText('2 / 2');
    await expect(page.locator('[data-v=size]')).toHaveAttribute('aria-pressed', 'false');
  });

  test('下へのフリックで閉じ、途中でやめたときや拡大中は閉じない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await openImages(page, 2);
    const view = page.locator('#view'), moved = () => page.locator('#view .area').evaluate(e => e.style.transform);
    await expect(at(page)).toHaveText('1 / 2');
    await flick(page, 0, 80, { wait: 400 }); // 少しだけ、ゆっくり動かした
    expect(await moved()).toBe('');
    await flick(page, 0, -300); // 上
    await flick(page, 0, 300, { fingers: 2 });
    await page.locator('[data-v=size]').click();
    await flick(page, 0, 300);
    await page.locator('[data-v=size]').click();
    await flick(page, -250, 60); // ななめは、切り替えとして扱う
    await expect(at(page)).toHaveText('2 / 2');
    await expect(view).toBeVisible();
    await flick(page, 0, 200);
    await expect(view).toBeHidden();
    // もう一度開くと、元の位置に表示する
    await page.locator('#posts .pic').first().click();
    await expect(at(page)).toHaveText('1 / 2');
    expect(await moved()).toBe('');
    expect(await visible(page)).toBe(600);
  });

  test('画像が1枚だけのときは、切り替えのボタンを出さない', async ({ page }) => {
    await openImages(page, 1);
    await expect(at(page)).toHaveText('');
    await expect(page.locator('[data-v=next]')).toBeHidden();
    await page.keyboard.press('ArrowRight');
    expect(await visible(page)).toBe(600);
  });
});
