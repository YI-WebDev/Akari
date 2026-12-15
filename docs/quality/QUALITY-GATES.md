# 品質ゲート

すべて `.github/workflows/ci.yml` で、push とプルリクエストのたびに実行します（権限は `contents: read` だけ）。
どれか 1 つでも落ちたらマージしません。手元では `npm run check`（＋ `npm run e2e`）で同じものを実行できます。

## Akari

| ゲート | 検査するもの | コマンド | CI ジョブ | 落ちる条件 |
|---|---|---|---|---|
| 構文・lint | 構文エラー、正しさの規則、XSS・`eval` の禁止、`console.log` の禁止、理由のない空の catch | `npm run lint` | static | 1 件でも |
| アーキテクチャ | 層の依存、鍵へのアクセス、純粋さ、グローバル、循環ほか（ARCHITECTURE-RULES.md） | `npm run arch` | static | 1 件でも、または古い例外 |
| 型 | checkJs（`tsconfig.json`） | `npm run typecheck` | static | ファイルのエラーが基準値より増える／0 のファイルに出る |
| メトリクス | 関数の長さ・複雑度・入れ子、空の catch、重複 | `npm run metrics` | static | 基準値より悪化 |
| カバレッジ | 単体テストの本番コード全体の行カバレッジ | `npm run coverage` | static | 基準値から 0.1 ポイント超の低下 |
| 秘密情報 | 鍵・トークンの形をした文字列（値は表示しない） | `npm run secrets` | static | 許可リスト外が 1 件でも |
| 書式 | 行末空白、最終行の改行、LF、タブ字下げ、BOM | `npm run format:check` | static | 1 件でも |
| 単体・契約・障害注入 | `tests/unit/**`（公開 API、文書の整合、品質スクリプト自体を含む） | `npm test` | unit | 1 件でも |
| E2E | 実際の Chromium に拡張を読み込み、言語 ja・Asia/Tokyo に固定 | `npm run e2e` | e2e | 1 件でも |
| 依存の脆弱性 | npm の既知の脆弱性（moderate 以上） | `npm audit --audit-level=moderate` | audit | 1 件でも |
| 同梱物の改変 | openpgp・jsQR が記録した版の npm パッケージから作ったものと一致 | `node --test tests/unit/third-party.test.js` | audit | 不一致 |

static ジョブの結果は `quality-report.json`（成果物、90 日保存）とジョブの要約に出ます。

## Akari Desktop（同じ方針。詳細は Desktop の docs/quality/QUALITY-GATES.md）

Windows で JS テスト、`vendor/akari` の固定の確認、`cargo fmt --check`、`clippy -D warnings`、`cargo test`、
リリースビルド、`npm audit`、`cargo audit`。Akari の main との互換性は変更時と週 1 回の参考ジョブで確かめます。

## ゲートが本当に効くことの確認

各検査スクリプトには「わざと違反したコードを検出する」単体テストがあります（`tests/unit/quality-*.test.js`）。
`quality-cli.test.js` は空白や日本語を含むパスからも起動し、測定失敗、基準値の欠損、空の結果などで失敗することを確かめます。
単体テストとカバレッジ測定のファイル並列数は 2 に揃え、時間制限のある入力テストでの負荷のばらつきを抑えます。
さらに作業中に、実際のコードに違反を入れてゲートが落ちることを確かめました（FINAL-ASSESSMENT.md「ゲートの訓練」）。

## ブランチ保護（推奨設定。**未適用**）

適用はリポジトリの所有者が行います（AI エージェントは設定を変えません）。
GitHub → Settings → Rules → Rulesets → New branch ruleset:

1. 対象: `main`（Default branch）。Enforcement: Active。
2. Restrict deletions、Block force pushes を有効にする。
3. Require a pull request before merging（承認 1 件、新しい push で古い承認を取り消す、会話の解決を必須）。
4. Require status checks to pass: `lint, architecture, types, metrics, secrets, format, coverage`、`unit tests`、
   `end-to-end (Chromium, ja, Asia/Tokyo)`、`dependency audit`。Require branches to be up to date を有効にする。
5. Desktop も同様に、`js`、`rust`、`audit` の各ジョブを必須にする（`akari-main` は参考なので必須にしない）。
