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
