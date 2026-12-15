# AGENTS.md — Akari で作業する人と AI エージェントへの指示

この文書が開発ルールの **唯一の正本** です。`CLAUDE.md` などはここを指すだけにします。
詳しい根拠は `docs/` にあり、ここには「守ること」と「手順」だけを書きます。

## 1. このリポジトリ

- Chrome 拡張機能（Manifest V3）のパスワードマネージャー。ビルド工程なし、素の ES Modules（`extension/src/`）。
- **Akari Desktop**（別リポジトリ）が `vendor/akari` サブモジュールとしてこのコードを取り込みます。
  Desktop が使ってよいものは `api/public-api.json` に列挙したものだけです（docs/architecture/API-CONTRACTS.md）。
- 構成と依存の向き: docs/architecture/ARCHITECTURE.md、MODULE-MAP.md、DEPENDENCY-RULES.md。

## 2. 絶対に守ること

1. 既存の機能・UI・保存データ・暗号化データとの互換性を保つ。
2. docs/architecture/SECURITY-INVARIANTS.md の S-1〜S-9 を弱めない。
3. テストを削除・無効化・緩和して通さない。誤った実装に合わせて期待値を変えない。
4. 失敗を黙って捨てない。無視する `catch` には理由をコメントで書く（ESLint `no-empty`）。
5. 鍵・パスワード・保管庫の中身をログに出さない（`console.error` / `console.warn` だけ可）。
6. 本物の認証情報・鍵・保管庫データをテストやログに使わない。テストの値は明らかなダミーにする。
7. 必要のない依存・フレームワーク・抽象化を足さない。拡張本体は実行時依存ゼロ（`third_party/` の同梱物だけ）。
8. `main` に直接 push しない。強制 push・履歴の書き換え・リリースは人間の指示があるときだけ。
9. 変更が Akari Desktop に与える影響を必ず確かめる（§6）。

## 3. 承認が必要な変更（先に根拠と移行計画を示して人間の承認を得る）

- 暗号方式・鍵の扱い・KDF の変更。保存形式（`akari.*` キー、記録、`DATA_SCHEMA`）の非互換な変更。
- `api/public-api.json` の項目の削除・改名・意味の変更（追加は承認不要だが ADR 0007 の手順に従う）。
- セキュリティ不変条件・送り手の確認（router）・CSP・manifest の権限の変更。
- 既存ユーザーの操作が変わる UI 変更。

## 4. 作業手順（12 ステップ）

1. **読む**: この文書、変更する層の ARCHITECTURE-RULES.md、関係する不変条件と ADR。
2. **範囲を決める**: 変更するファイルと、触れない境界を書き出す。Desktop への影響の有無も決める。
3. **基準を取る**: `npm run check` を実行し、変更前に全部通ることを確かめる。
4. **テストを先に書く**: 不具合なら再現テストを書き、**修正前に失敗する** ことを確かめる。
5. **最小の変更で実装する**: 既存の仕組み（直列キュー、`mutateData`、`AkariError`/`ERR`、`isValidSecret` など）を再利用する。
6. **正本を一つに保つ**: 同じ規則（TOTP、メッセージ種別、エラーコード、検証、移行）を二か所に書かない（§5）。
7. **型**: 境界（メッセージ、保存データ、公開 API）に JSDoc 型を付ける。`any` やキャストで型エラーを隠さない。
8. **ゲートを通す**: `npm run check`（lint、単体、品質レポート）。UI や content script に触れたら `npm run e2e` も。
9. **数値を下げない**: 品質レポートで悪化した値があれば直す。基準値の更新は「測り方を変えたとき」か
   「実際に良くなったとき」だけ。理由をコミットに書く（QUALITY-METRICS.md）。
10. **例外は記録する**: 規則の例外は理由・範囲・解消条件を付けて `scripts/quality/architecture-exceptions.json` か
    docs/quality/TECHNICAL-DEBT.md に書く。解消したら消す（古い例外はゲートが落とす）。
11. **文書を直す**: 振る舞い・規則・公開 API が変わったら、同じコミットで docs と `api/public-api.json` を直す。
12. **報告する**: 実行したコマンドと結果、実行していない検証（E2E、Windows など）を区別して書く。
    未実施のテストを成功扱いしない。

## 5. 正本の場所（ここ以外に同じ規則を書かない）

| 規則 | 正本 |
|---|---|
| メッセージ種別・エラーコード | `extension/src/shared/messages.js`（`MSG`, `ERR`） |
| エラーの形と許す詳細 | `extension/src/shared/errors.js`（`AkariError`） |
| 送り手の確認 | `extension/src/background/router.js` |
| 保存キー | `extension/src/shared/storage-keys.js` |
| TOTP の秘密鍵の規則 | `extension/src/lib/totp.js`（`isValidSecret`, `MAX_SECRET_CHARS`） |
| データ形式と移行 | `extension/src/lib/vault/schema.js`（`DATA_SCHEMA`, `MIGRATIONS`） |
| 記録形式と暗号 | `extension/src/lib/vault/record.js`, `extension/src/lib/crypto.js` |
| 入力の検証の部品 | `extension/src/lib/vault/common.js` |
| 書き込み・「操作」とみなすメッセージ | `extension/src/shared/messages.js`（`VAULT_WRITES`, `USER_ACTIVITY`。テスト: `audit-regressions.test.js`） |
| 公開 API | `api/public-api.json` |
| 層と依存の規則 | `scripts/quality/architecture.mjs`（説明は ARCHITECTURE-RULES.md） |

## 6. Akari Desktop への影響の確かめ方

- `api/public-api.json` に載っているモジュール・名前・グローバル・ストレージ API を変えたら、Desktop の
  `Akari-Desktop/tests/unit/akari-contract.test.mjs` と `desktop/shim` を確認する。
- Desktop は `vendor/akari` を特定のコミットに固定しています。Akari 側の変更が main に入ったら、
  Desktop 側でサブモジュールを進め、Desktop の `npm test` と Windows CI を通します。

## 7. コマンド

```bash
npm ci                 # 開発用の依存（拡張本体には不要）
npm run check          # lint → 単体テスト → 品質レポート（CI の static/unit と同じ）
npm run e2e            # Chromium で E2E（CHROME_PATH で実行ファイルを指定できる）
npm run quality -- --md quality-report.md   # 品質レポートを Markdown で
```

ゲートの一覧: docs/quality/QUALITY-GATES.md。テストの書き方: docs/development/TESTING.md。

## 8. 引き継ぎ

進行中の作業・決定・残り作業は docs/quality/PROGRESS.md に書きます。作業を終えるとき、または中断するときに更新してください。
