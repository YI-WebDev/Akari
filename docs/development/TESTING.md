# テスト

## 種類と場所

| 種類 | 場所 | 実行 | CI |
|---|---|---|---|
| 単体 | `tests/unit/*.test.js` | `npm test` | `unit` |
| 品質スクリプト自体の単体 | `tests/unit/quality-*.test.js` | `npm test` | `unit` |
| 契約（公開 API） | `tests/unit/public-api.test.js` | `npm test` | `unit` |
| 障害注入 | `tests/unit/fault-injection.test.js` | `npm test` | `unit` |
| 監査の回帰 | `tests/unit/audit-regressions.test.js`, `keyjacking.test.js` | `npm test` | `unit` |
| E2E（実際の Chromium に拡張を読み込む） | `tests/e2e/*.test.js` | `npm run e2e` | `e2e` |
| 画面の確認（手動） | `tests/ui/*.mjs` | 個別に実行 | なし |

## 書き方

- `node:test` と `node:assert/strict` だけを使う（テストフレームワークを足さない）。
- service worker のテストは `tests/unit/_vault-harness.js` の `makeService()` / `setupUnlocked()` を使う。
  `chrome.*` は `fakeChrome()` / `fakeArea()`、時計は `ctx.clock.t`、反復回数は 1,000 回（速さのため。本番は 600,000 回）。
- DOM が要るときは `tests/unit/_fake-dom.js`。
- **値はダミーだけ**: パスワードは `master-password-1` のような明らかな値。鍵・秘密鍵の形をした値が必要なら
  形だけ真似た無意味な値にし、`scripts/quality/secrets-allowlist.json` に理由付きで載せる。
- 障害注入は、`fakeArea()` のメソッドを差し替えて特定の書き込みだけ失敗させる（`fault-injection.test.js` を参照）。
  「失敗した後もデータが開ける」「失敗を報告する」の両方を確かめる。

## 回帰テストの手順

1. 不具合を再現するテストを書く。
2. **修正前に失敗することを確かめる**（`git stash` で修正を外して実行する等）。
3. 修正して通す。テストの名前に「何が保証されるか」を書く。

## カバレッジ

`npm run coverage` は単体テストのカバレッジを **本番コード全体** に対して測ります（読み込まれないファイルは 0%）。
E2E のカバレッジは測っていません（QUALITY-METRICS.md）。popup・content・passkey は主に E2E で確かめています。

## 他製品の添付ファイルの取り込み

- `node --test tests/unit/import-attachments.test.js tests/unit/importers-structured.test.js` で、Proton Pass の通常・PGP 付き ZIP、1PUX、Bitwarden ZIP、Enpass JSON、KeePass XML を検査する。すべてダミーのファイルを使う。
- ZIP の壊れた内容や重複したパス、同名のアイテム、別の保管庫、共有バイナリ、ゴミ箱を含む容量上限、ロックや書き込み失敗の際の取り消しを確認する。復元後は添付本体のバイト列も照合する。
- ZIP 内に複数の管理ファイルがある場合は順序にかかわらず読み込みを中止する。ゴミ箱や削除済みのものを含め、複数のアイテムが同じ ZIP 内の添付を参照する場合はどのアイテムにも保存しない。1PUX のアイコンと特定できるファイルは除外件数に含めない。
- `node --test tests/e2e/import-attachments.test.js` で、ZIP の選択・ドロップ、パスフレーズの再入力、保存の再試行、件数表示、再取り込み、画像のプレビュー、ダウンロードを確認する。添付に欠損があるときは元データの保管を案内する。
- 拡張の実寸、1366×768 と 390×844 で長いファイル名の表示と操作を確認する。幅に応じて読み込み元の列数が変わっても、矢印キーで同じ列の次のボタンに移動できること。
- 日本語の本文と添付を含むデータの送信サイズが 64 MiB を超えたら、Chrome 拡張の確認画面で書き出しを分けるよう案内し、何も保存せずに別の ZIP を選び直せること。

## セキュリティダッシュボードの確認

- `node --test tests/unit/dashboard.test.js` で、重複を除いた採点、複数の保管庫、認証コード、優先順、パスワード変更からの経過日数と有効期限の境界、書き出し記録を確認する。
- `node --test tests/e2e/dashboard.test.js` で、一時プロファイルごとに仮の保管庫を作り、メニューからの操作、フォーカス、保存と再読み込み、ロック後の遅延応答、言語と表示範囲を確認する。
- 診断一覧の Enter で詳細だけが開くかは、クリップボードを呼び出し回数だけ記録するテスト用の実装に差し替えて確認する。保留中のパスワードがある場合は既存の保留値が維持されることも確認する。
- 通常と OS のアニメーションを減らした設定の両方で、メニュー先頭のダッシュボードから ↓ でゴミ箱に移れることを確認する。ダッシュボードの各項目から Esc で戻ると元のボタンにフォーカスが戻り、もう一度 Esc を押すと閉じる。
- メニュー先頭の要対応件数とダッシュボードの件数を照合し、「パスワード診断を開く」と種類別の一覧から同じログインの詳細へ進む。編集の保存・生成のキャンセル後に「パスワード診断に戻る」でタブと位置を確認する。再読み込みで対象がなくなった場合も操作を続けられること、要対応 0 件でも診断を開けることを確認する。
