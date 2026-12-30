const { test, expect } = require('playwright/test');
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
  await page.clock.setFixedTime(at('09:05'));
  await page.goto(URL_);
  await expect(page.locator('#empty')).toContainText('今日の最初のメモをどうぞ');
});
test.afterEach(() => expect(errors, 'ページ内のエラー').toEqual([]));

const cards = page => page.locator('#posts > article');
const body = page => cards(page).locator('.body');
async function post(page, text) {
  const n = await cards(page).count();
  await page.locator('#draft').fill(text);
  await page.locator('#send').click();
  await expect(cards(page)).toHaveCount(n + 1);
}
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
  await expect(page.locator('footer #version')).toHaveText(/^v\d+\.\d+\.\d+$/);
  await post(page, 'メモ');
  await page.locator('#prev').click();
  await post(page, 'メモ');
  const weekday = /[（(][日月火水木金土][）)]|[日月火水木金土]曜|[日月火水木金土]・/;
  await expect(page.locator('#days button span')).toHaveText(['今日メモ', '1件メモ']);
  await expect(page.locator('body')).not.toContainText(weekday, { useInnerText: true });
  await page.locator('#q').fill('メモ');
  await expect(page.locator('#posts h3')).toHaveText(['2026-03-10', '2026-03-09']);
  for (const b of await page.locator('#days button').all()) expect(await b.getAttribute('aria-label')).not.toMatch(weekday);
});

test('ボタンの表示が英語になっている', async ({ page }) => {
  await post(page, 'メモ');
  for (let i = 0; i < 4; i++) {
    await page.locator('[data-a=reply]').click();
    await page.locator('#replybox').fill('返信');
    await page.locator('[data-a=rsend]').click();
    await expect(page.locator('#replybox')).toHaveCount(0);
  }
  await expect(page.locator('[data-a=fold]')).toHaveText('Show 2 earlier replies');
  await page.locator('[data-a=reply]').click();
  await page.locator('article > .top [data-a=edit]').click();
  const labels = await page.locator('main button, #toast button, .tools button, .tools label').evaluateAll(
    es => es.flatMap(e => [e.textContent, e.title, e.getAttribute('aria-label') || '']));
  expect(labels).toEqual(expect.arrayContaining(['Post', 'Today', 'Backup', 'Restore', 'Undo', 'Edit', 'Reply', 'Cancel']));
  expect(labels.filter(t => /[^\x00-\x7F]/.test(t))).toEqual([]);
});

test('投稿したメモが時刻つきで表示され、再読み込み後も残る', async ({ page }) => {
  await expect(page.locator('#send')).toBeDisabled();
  await post(page, '最初のメモ');
  await expect(page.locator('#draft')).toHaveValue('');
  await expect(page.locator('#title')).toHaveText('3月10日');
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

test('書きかけの下書きが再読み込み後も残る', async ({ page }) => {
  await page.locator('#draft').fill('書きかけ');
  await page.reload();
  await expect(page.locator('#draft')).toHaveValue('書きかけ');
});

test('編集すると内容が変わり「編集済み」と表示される', async ({ page }) => {
  await post(page, '編集前');
  await page.locator('[data-a=edit]').click();
  await page.locator('#editbox').fill('編集後');
  await page.locator('[data-a=ok]').click();
  await expect(body(page)).toHaveText(['編集後']);
  await page.reload();
  await expect(body(page)).toHaveText(['編集後']);
  await expect(cards(page).locator('time')).toContainText('編集済み');
});

test('親メモを削除すると返信も消え、「Undo」で両方戻る', async ({ page }) => {
  await post(page, '親メモ');
  await page.locator('[data-a=reply]').click();
  await page.locator('#replybox').fill('返信メモ');
  await page.locator('[data-a=rsend]').click();
  await expect(page.locator('.rep .body')).toHaveText('返信メモ');
  await page.locator('article > .top [data-a=del]').click();
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText('メモと返信1件を削除しました');
  await page.locator('#toast button').click();
  await expect(page.locator('article > .body')).toHaveText('親メモ');
  await expect(page.locator('.rep .body')).toHaveText('返信メモ');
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
  await expect(cards(page).locator('time')).toContainText('編集済み');
  await page.reload();
  await expect(box.nth(0)).toBeChecked();
  await expect(box.nth(1)).toBeChecked();
});

test('前の日に追記でき、「Today」で戻れる', async ({ page }) => {
  await page.locator('#prev').click();
  await expect(page.locator('#title')).toHaveText('3月9日');
  await post(page, '昨日の分');
  await expect(cards(page).locator('time')).toContainText('3/10 に追記');
  await page.locator('#now').click();
  await expect(page.locator('#title')).toHaveText('3月10日');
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
  await expect(page.locator('#count')).toHaveText('2件');
  await page.locator('#q').fill('ぶどう');
  await expect(page.locator('#empty')).toHaveText('一致するメモはありません');
});

test('.md で書き出せる', async ({ page }) => {
  await post(page, '朝のメモ');
  const day = await download(page, '#save');
  expect(day.name).toBe('2026-03-10.md');
  expect(day.text).toBe('# 2026-03-10（火）\n\n## 09:05\n\n朝のメモ\n');
  await page.locator('#prev').click();
  await post(page, '前日のメモ');
  const all = await download(page, '#all');
  expect(all.name).toBe('m3m0-all-2026-03-10.md');
  expect(all.text).toMatch(/前日のメモ\n\n---\n\n# 2026-03-10（火）/);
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
  await expect(p2.locator('#toast')).toContainText('1件を復元しました');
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
    await expect(page.locator('#toast')).toContainText('m3m0のバックアップファイルではありません');
  }
  await page.reload();
  await expect(body(page)).toHaveText(['元のメモ']);
});

test('別のタブでの投稿がすぐ反映される', async ({ page, context }) => {
  const tab = await context.newPage();
  await tab.clock.setFixedTime(at('09:06'));
  await tab.goto(URL_);
  await expect(tab.locator('#empty')).toContainText('今日の最初のメモをどうぞ');
  await post(tab, '別タブのメモ');
  await expect(body(page)).toHaveText(['別タブのメモ']);
});
