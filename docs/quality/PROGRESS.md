# 作業の記録と引き継ぎ

## 2026-12-15 マージ前の再検証

- ロックと解除・再開・設定保存の競合、パスワード変更後の失敗通知、別画面の編集と添付の再試行を検証。既存の暗号・KDF・保管庫の形式を維持した。
- 旧版で保存できた TOTP の再編集、画面を覆う要素とキー操作、コピー失敗、読み込めない項目と添付の通知を修正。
- Windows でも品質検査を直接起動できるようにし、測定や基準値が欠けたら失敗させる。DOM の型検査で解消した 6 件を反映し、基準を 147 件から 141 件に下げた。
- Desktop が利用するメニューのキー操作を公開契約に明記。取り込み先は Akari のマージ後の main とし、Desktop の契約テストと Windows CI で確認する。
- Windows で `npm run check` の単体 685 件と全品質検査が通過。`npm run e2e` は Chrome で 101 件通過。削除の再試行中のワーカー停止、再解除後の旧画面の応答、添付の部分成功と再試行を含む。

## 2026-12 長期保守性の確立（ブランチ `claude/brave-galileo-gapzsj`）

目的: 監査（65.5 点、P1 2 件・P2 10 件）の指摘を直し、品質ゲート・契約・文書で保守性を機械的に守れるようにする。

### 終わったこと（コミット順）

| コミット | 内容 |
|---|---|
| 9c134a2 | ESLint と checkJs を導入。理由のない空の catch をなくす |
| 8f0b6f6 | P1/P2 の修正（鍵世代、パスワード変更の順序、keyjacking、ストレージ保護、TOTP の規則、CONFLICT、skippedItems、エラーの詳細）と回帰テスト（修正前に失敗することを確認） |
| 2c83862 | UI モックの OpenSSH 秘密鍵形式の値をダミーに置き換え（D-HIST-1） |
| 3e18f14 | 状態と表示の分離、lib から DOM を除く、プラットフォームの型、E2E のロケール固定 |
| 4818820 | 品質ゲート（アーキテクチャ・メトリクス・型・カバレッジ・秘密情報・書式・レポート）、CI、公開 API の契約 |
| 3d2504d | メトリクスの測り方の修正（ソースを変えずに測り直し） |
| 788423c | `vault-service.js` から鍵に触れない項目操作を `vault-items.js` に分離（ADR 0004） |
| 936fb04 | ストレージ保護・操作の分類・移行のテスト |
| （このコミット） | AGENTS.md・CLAUDE.md・CONTRIBUTING.md・docs/ 一式、文書の整合テスト（パス・リンク・負債 ID）。P2-06（再開の失敗の記録）と P3-01（書き込み／操作の分類を `shared/messages.js` に一本化）。`import-missing` 規則。品質スクリプトのファイル一覧を頑健に（シンボリックリンクで落ちない）。ゲートの訓練（FINAL-ASSESSMENT.md）と仕様変更耐性の分析（CHANGE-RESILIENCE.md） |

Akari Desktop 側: keep.bin の失効（564fb5b）、公開 API の契約テスト（ff9337c）、rustfmt（2e2e960）、Windows CI（3d75123）、
RustSec の 4 件の修正（59beeee）、CI の改行設定（bcdf832）。

### 決めたこと

- 整形ツールは入れない（ADR 0006）。状態の応答にストレージ保護を足すと既存の deepEqual テストが壊れるため、アクセサー `storageProtection()` にした。
- エラーの詳細は `details` に移し、Desktop が使う `e.newer` は残す（ADR 0007）。

### 残っていること

ROADMAP.md の表。とくに Desktop の `vendor/akari` を、この作業が main に入った後のコミットに固定し直すこと。

### 引き継ぎの注意

- E2E は `CHROME_PATH` が必要（docs/development/SETUP.md）。
- Desktop の Rust は Linux ではビルドできない（Windows 専用の依存）。clippy は `--target x86_64-pc-windows-msvc` で、先に `node scripts/build-frontend.mjs` で `dist/` を作る。
