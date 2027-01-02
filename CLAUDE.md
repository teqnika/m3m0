# CLAUDE.md

開発のルールは [localtaskmgr](https://github.com/teqnika/localtaskmgr) から、m3m0 に合うものを引き継いでいる。m3m0 について利用者が決めたことが優先する。

## 概要

- 1つの HTML ファイル（`m3m0.html`）で動く、個人用の日別メモ。ビルドも依存パッケージもなく（テストを除く）、利用者はファイルをダウンロードし、ブラウザで直接開いて（`file://`）使う。
- サーバー版は、Docker 版（`server/`）と Cloudflare Workers 版（`worker/`）がある。画面は同じ `m3m0.html` を使い、別に作らない。単体で開く使い方は必ず残す（利用者の決定）。
- 公開リポジトリなので、メモのデータ、個人情報、秘密情報、作業環境のパスをコード、文書、コミットに含めない。
- 応答、文書、コミットメッセージは日本語で書く。画面、通知、書き出す Markdown に付ける表記は、すべて英語にする（利用者の決定）。
- 使い方と仕様は `README.md`、不具合と要望は GitHub の Issue で管理する。README に「既知の問題」は書かない。

## 守ること

- **単一ファイル:** HTML、CSS、JavaScript を `m3m0.html` に収める。外部ライブラリ、CDN、Web フォントは使わない。サーバー版も npm パッケージを使わず、Node.js と Workers の標準機能だけで作る。`wrangler` は公開とテストにだけ使う。
- **外部通信なし:** 利用者がリンクを開くとき以外、通信しない。CSP は `default-src 'none'` とし、`connect-src` を加えない。`img-src blob:` は、保存した画像の表示にだけ使う。localtaskmgr にある新しい版の自動確認は、この方針と合わないため引き継いでいない。サーバー版だけは、`server/page.js` が画面を作るときに `connect-src 'self'` を加え、自分のサーバーとだけ通信する。同じく `img-src` に `data:` を加え、画面に埋め込んだアイコンだけを許可する。サーバーが外部と通信するのは、投稿された URL のタイトルを取得するとき（利用者の要望）と、利用者が「Summary」を押してその日のメモを Cloudflare Workers AI に送るとき（利用者の決定。自動では送らない）だけにする。
- **データを失わない:** 公開済みのすべての版のメモ、下書き、バックアップを引き継ぐ。保存の形を変えるときは、旧版のタブと同時に使われる場合も考える。復元は今あるメモを消さない。
- **安全な表示:** 利用者の入力や読み込んだ値を `innerHTML` に渡すときは、必ず `esc()` を通す。通さずに済むなら `textContent` を使う。
- **使いやすさ:** 360px 幅で横にはみ出さず、キーボードだけでも操作できること。ライト/ダークとも文字のコントラスト比は 4.5:1 以上とし、色だけで情報を伝えない。

## 仕様

- 仕様は `README.md` に記載する。このファイルには書かない。
- 仕様は、利用者の指示で決めたもの。変えるときは利用者に確認し、README も一緒に更新する。
- 著作権表示とライセンス（MIT）の名義は `3x4and2` とする。

## 実装の要点

- CSP はすべての `<script>` を sha256 で許可している。1文字でも変えたら、CSP のハッシュも更新する。更新しないと script が動かない（テストで確かめている）。
- メモは IndexedDB（`m3m0-memos` の `posts`）に1投稿1件で保存する。下書きと最終バックアップ日は、localStorage と IndexedDB（`m3m0-settings`）の両方に置き、新しいほうを使う。`file://` では localStorage がまれに空に見え、書いた値も残らないため。テーマは localStorage と IndexedDB（`m3m0-settings`）の両方に置く。
- 画像は、画面で縮小した JPEG（大小の2つ）を、メモとは別に保存する。メモは画像の id を `i` に持つ。`<canvas>` で描き直すことで位置情報などを除くため、元のファイルをそのまま保存しない。単体版は別のデータベース `m3m0-images` に置く。`m3m0-memos` の版を上げると、1.18.0 以前のタブがメモを開けなくなるため。どのメモにも使われない画像は、1日後に消す（単体版は `sweep`、サーバー版は `server/memos.js`）。
- 投稿では画像をメモより先に保存する。復元ではメモを先に入れ、足りない画像だけを足す。バックアップでは画像を1枚1行で最後に並べ、1行ずつ読む。
- 「Export」と「All .md」は、画像があるとき、画面の `zip` で Markdown と画像を無圧縮の ZIP にまとめる。ZIP の中の名前は英数字だけにし、画像の id は使わない。「Copy to Clipboard」には画像の数だけを書く。
- サーバー版は、`server/page.js` が `m3m0.html` の保存層の前に `client.js` を差し込み、CSP を作り直す。Docker 版は起動時に、Workers 版は公開前（`worker/build.js`）に行う。`client.js` が `m3m0.store`（`all`、`put`、`merge`、`watch`、`addImages`、`image`、`missing`）を用意すると、保存層は IndexedDB の代わりにそれを使う。通信のコードは `m3m0.html` に入れない。画面の script は、どの版でも保存層が用意する `m3m0.memos`（`open`、`put`、`watch`、`save`、`addImages`、`image`）だけを通して保存する。
- iPhone のホーム画面用の指定とアイコン（`server/icon.png`）は、`server/page.js` がサーバー版の画面にだけ加える。Cloudflare Access の後ろでは、iPhone がアイコンやマニフェストを別のファイルとして読めないことがあるため、画面の中に埋め込む。
- 入力の確認と保存は `server/memos.js` にまとめ、2つのサーバー版で共通に使う。HTTP の要求の確認と共通のヘッダは `server/common.js` に置く。`server/` にファイルを足したら、`Dockerfile` と `.dockerignore` にも加える。保存は SQLite（Docker 版は `node:sqlite`、Workers 版は1つの Durable Object）。端末が最後に見た版（`e` か `t`）を一緒に送り、サーバーの版と違えば 409 を返して、黙って上書きしない。
- AI の要約は `server/summary.js` にまとめ、サーバー版だけで使う（利用者の決定）。Workers 版は `AI` バインディング、Docker 版は REST API で呼ぶ。メモの内容はログに出さない。テストでは本物の Workers AI を呼ばない（`tests/workers-entry.js`）。
- AI からの利用（MCP）は `server/mcp.js` にまとめ、2つのサーバー版で共通に使い（利用者の決定）、`POST /mcp` で受ける。検索、読み取り、追加だけで、編集と削除は用意しない。サインインは Cloudflare Access の Managed OAuth に任せる。Workers 版は `ctx.access` がない要求を断る。Docker 版は、画面と同じく認証せず、`checkHost` と `checkOrigin` だけを確かめる。AI が書いた URL は、メモの内容を外に送る手段になりうるため、タイトルを取得しない。
- Managed OAuth をオンにすると、サインインの期限が切れたとき、転送の代わりに 401 が返ることがある。`client.js` の `expired` は両方を期限切れとして扱う。
- リンク先のタイトルは `server/titles.js` で取得し、メモとは別の表（`titles`）に置く。本文、バックアップ、競合の判定には影響させない。リンクにする URL の条件は、`m3m0.html` の `INLINE`、`link` と `titles.js` の `links` でそろえる。Docker 版は `server/get.js` で、公開されていないアドレスへの接続を防ぐ。転送先も同じように確かめるので、この確認を通らない `fetch` に替えない。
- Docker 版は、`localhost`、IP アドレス、`M3M0_HOSTS` のホスト名だけを受け付ける（`server/server.js` の `checkHost`）。DNS リバインディングを防ぐためなので、すべての要求で最初に確かめる。
- サーバー版に認証はない。利用者が Cloudflare 側でアクセスを制限する（利用者の決定）。Workers 版は、Access が渡すメールアドレス（`ctx.access`）ごとに Durable Object を分ける（利用者の決定）。前からあるメモは名前が `memos` の Durable Object にあり、最初にサインインした人が持ち主になる（利用者の決定）。この名前と `user:メールアドレス` の形を変えると、公開済みのメモを読めなくなる。`compose.yaml` の初期設定では、起動した PC の外に公開しない。
- `wrangler.jsonc` の `name`、`class_name`、`migrations` の既存の行は変えない。変えると、公開済みの Workers 版のメモを読めなくなる。
- 投稿者は、メモの `u` にメールアドレスで記録する。サーバーが付け、編集しても変えない。
- Workers 版は Workers Logs と Workers Traces を有効にしている（利用者の決定）。URL、ヘッダ、`console` の出力が Cloudflare に残るため、メモの内容や個人情報を入れない。トレースには外部に開いた URL も残るので、`redact_query_string` を外さない。
- 変更の通知は Server-Sent Events。WebSocket は、Worker 単位の Cloudflare Access を使うと 403 になるため使わない。
- 共有された文章は、URL の `#share=` で受け取る（`takeShare`）。ほかのサイトのリンクからも開けるため、自動では投稿しない。「?」の後に入れると Workers Logs に残るため、必ず「#」の後で受け取る。
- 日付はローカル日付の `YYYY-MM-DD` で扱う。`toISOString()` は日付がずれるため、日付を決めるのには使わない。
- ユーザー名やホスト名の `%` を含む URL は、見た目と行き先が異なるおそれがあるため、リンクにしない。
- タグは本文の「#タグ」から画面で作り、別には保存しない。タグの条件は `INLINE` の `[#\uff03]` で始まる選択肢にある。URL の前後に `#` があっても、`titles.js` の `links` と同じ URL がリンクになるようにする。
- 版番号とコミット番号はフッタの `#version` に直接書く。script に入れると、書き換えるたびに CSP のハッシュも変わるため。

## 開発の流れ

1. 該当する Issue がなければ作る。
2. 実装、テスト、レビューの順に進める。指摘があれば直し、もう一度確認する。
3. README の使い方と仕様を、変更後の動作に合わせる。
4. 下の手順で Pull Request を作る。テストが通ると自動でマージされるので、URL を利用者に知らせる。
5. 対応した Issue を閉じる。残した問題は新しい Issue に登録する。

### テスト

自動テストは `tests/` にある。準備と実行方法は `README.md` を参照。

- ローカルでは、修正した部分のテストだけを動かす（`npm test -- -g 名前`）。全件は、ブランチへの push 時、Pull Request の作成・更新時、マージ後に GitHub Actions で動かす。
- 機能を変えたら、対応する確認を足す。通すために確認を緩めたり、減らしたりしない。
- 失敗したら、再実行で成功しても原因を調べる。直さず残す失敗は Issue に登録する。
- Playwright はテストだけで使い、`m3m0.html` には依存を加えない。
- ワークフローのアクションは、タグではなくコミット番号（40 桁）で固定し、後ろに版をコメントで書く。更新は Dependabot が Pull Request を作る。
- CI で動くのは Linux の Chromium だけ。確認していない環境と、残った失敗は、隠さず報告する。

変更した機能に加えて、次を確認する。

- 再読み込みやタブの開き直しをしても、メモが消えない
- 公開済みの版のデータを引き継げ、バックアップを復元すると元に戻る
- 複数のタブを同時に使っても、変更が失われない
- コンソールエラー、CSP 違反、外部通信がない

### 公開

ブランチから Pull Request を作って公開する。`main` に直接プッシュしない。ファイルは自分自身のコミット番号を持てないため、`m3m0.html` を変えるときは2回に分けてコミットする。

1. `#version` の版番号を上げて `(dev)` とし、`CHANGELOG.md` に変更点を書いて、変更をコミットする。
2. そのコミットの番号（7桁）を `#version` と `CHANGELOG.md` に書き込み、別のコミットにする。
3. 最新の `main` を取り込んであることを確かめ、2つのコミットをまとめてプッシュして Pull Request を作る。
4. テストが通ると、GitHub Actions がマージコミットでマージし、ブランチを削除する。squash や rebase はコミット番号が変わり、フッタが `main` にない番号を指すため使わない。
   - 自動マージを待つ Pull Request は1つずつにする。組み合わせた状態をテストせずに公開しないため。
   - データの消失につながる問題や、利用者の決定と違う動作が残るときは、下書き（Draft）にして自動マージを止め、先に利用者に確認する。

`server/` や `worker/` だけの変更でも、`#version` と `CHANGELOG.md` を同じ手順で更新する。README、ライセンス、テストだけの変更では、版番号とコミット番号を変えない。
