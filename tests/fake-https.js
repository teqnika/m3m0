// Docker 版のテストで node -r に渡す。site.test への接続だけを、pages.js の内容に替える
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const pages = require('./pages.js');
const real = https.request;
https.request = (url, options, done) => {
  const p = pages[url];
  if (!p) return real(url, options, done);
  const r = Readable.from([Buffer.from(p.body, 'base64')]);
  setImmediate(done, Object.assign(r, { statusCode: p.status, headers: p.headers }));
  return Object.assign(new EventEmitter(), { end() {} });
};
