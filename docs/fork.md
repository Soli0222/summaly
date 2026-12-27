# Fork の変更点

比較対象は `misskey-dev/summaly` の master、コミット
[`24fb951`](https://github.com/misskey-dev/summaly/commit/24fb951c5add9c6b1fd6f180da11bab064b803a1)
（6.0.0）です。移行時の注意は [migrating-v6.md](migrating-v6.md) を参照してください。

## 配布とリリース

- npm には公開せず、`ghcr.io/soli0222/summaly:<version>` と
  `oci://ghcr.io/soli0222/charts/summaly` を配布します。
- アプリは `<upstream>-psr.<major>.<minor>.<patch>`、chart は独立した SemVer です。
  `6.0.0-psr.5.0.0` は通常の production リリースとして扱います。
- upstream の npm・Docker 公開 workflow は復活させず、既存の shared-workflows と
  repo-baseline による release/chart PR 運用を維持します。
- イメージの既存バージョンを別リビジョンで上書きしません。`latest` も進めません。
- 詳細は [releasing.md](releasing.md) を参照してください。

## サーバーとログ

- Fastify プラグインで `/health` の `{ status: 'ok', timestamp: ISO8601 }` を維持します。
  スタンドアロンサーバーには upstream の `/healthz` もあります。
- `followRedirects` の既定値は `true`。登録時オプション、または
  `SUMMALY_FOLLOW_REDIRECTS` がクエリより優先します。
- Fastify 標準 logger を使用し、`X-Request-ID` または UUID を `requestId` にします。
  受信ログには method、URL、query、User-Agent、IP を含め、level は文字列です。
- `LOG_LEVEL` は既定 `info`。production は JSON、それ以外は `pino-pretty` の stream です。
  worker 用外部ファイルを使わないため、どちらも自己完結した server bundle で動きます。
- `SummalyOptions.logger` と Fastify の request logger から、ページ取得開始・成功を記録します。
  取得失敗は Fastify が stack 付きで記録し、応答には stack を含めません。
- `SUMMALY_RESPONSE_TIMEOUT` / `SUMMALY_OPERATION_TIMEOUT` は従来通り、
  ライブラリでもモジュール読み込み時の既定値に反映します。

## fork 独自プラグイン

どちらも `src/builtin-plugins/` にあり、新しい context API で通信します。
User-Agent、言語、タイムアウト、サイズ上限、agent、proxy、安全対策を共有します。

- **ニコニコ動画**: `nicovideo.jp` / `www.nicovideo.jp` の通常取得が HTTP エラーなら
  `www.nicozon.net` を試し、公式 favicon・埋め込みプレイヤー・サイト名を設定します。
  非公開 IP の拒否はフォールバックの理由にしません。
- **X / Twitter**: 投稿 URL を正規化して `publish.x.com/oembed` を使います。
  著者名・ハンドル・本文（改行を含む）を抽出し、失敗時は通常の HTML を要約します。

## 取得時の安全対策

- カスタム agent が指定されていても、各要求・リダイレクトの接続先を検証します。
  検証済み DNS 応答を agent に渡し、応答の socket peer も確認します。
- preliminary HEAD で非公開 IP を拒否した場合は、元 URL の取得へ進まず失敗させます。
- IPv6 は `2000::/3` 内の public unicast 以外を既定で拒否します。
  upstream の `allowedPrivateNetworks` による明示的例外は利用できます。
- oEmbed の権限リストは `split(';')` と `trim()` で処理します。
  長い空白に対する正規表現の再走査を避け、従来通り空の権限リストも受け付けます。
- Helm の非 root・read-only root filesystem・capabilities 削除・
  service account token 無効化・`enableServiceLinks: false` を維持します。

## 開発と検証

- Node / pnpm / dependencies と Actions は fork の Renovate 運用で固定します。
  `renovate.json5` を使用し、upstream の `renovate.json` は復活させません。
- upstream v6 のテストと型互換性チェックに、fork 独自プラグイン・ログ・安全対策の
  回帰テストを追加しています。
- リリース用の Node test とアプリ用の Vitest は別々に実行します。
- コンテナ CI は amd64 / arm64 をそれぞれビルドし、公開ポート経由の `/health`、
  `/healthz`、要約、非公開 IP 拒否、終了処理をテストします。
