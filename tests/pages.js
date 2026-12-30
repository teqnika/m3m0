// サーバー版がタイトルを取りに行くページの代わり。テストでは外部と通信しない
const html = { 'content-type': 'text/html; charset=utf-8' };
const list = {
  'https://site.test/article?id=1&x=2': [200, html, Buffer.from('<!-- <title>違う</title> --><script>"<title>違う</title>"</script><title data-a="1">\n 記事の&amp;タイトル &lt;b&gt;\n</title>')],
  'https://site.test/moved': [302, { location: '/article?id=1&x=2' }, Buffer.alloc(0)],
  'https://site.test/sjis': [200, { 'content-type': 'text/html' }, Buffer.concat([Buffer.from('<meta charset="Shift_JIS"><title>'), Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('</title>')])], // 日本
  'https://site.test/missing': [404, html, Buffer.from('<title>Not found</title>')],
  'https://site.test/file.pdf': [200, { 'content-type': 'application/pdf' }, Buffer.from('<title>PDF</title>')],
  'https://site.test/plain': [301, { location: 'http://site.test/article' }, Buffer.alloc(0)],
};
module.exports = Object.fromEntries(Object.entries(list).map(([u, [status, headers, body]]) => [u, { status, headers, body: body.toString('base64') }]));
