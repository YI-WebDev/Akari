# ベースライン（作業開始時点の測定）

- 測定日: 2026-12（ブランチ `claude/brave-galileo-gapzsj` の作業開始前。Akari `471314c`、Akari Desktop は作業前の main）
- 測定環境: Linux コンテナ、Node.js 22、Playwright 同梱の Chromium。Windows 専用の項目は Windows CI で測った。
- 「未測定」は測っていないことを表します。推測で埋めていません。

## Akari

| 項目 | 作業開始時 | 現在（`docs/quality/FINAL-ASSESSMENT.md` の時点） | 測り方 |
|---|---|---|---|
| 単体テスト | 513 / 513 通過 | 627 / 627 通過 | `npm test` |
| E2E | 79 / 84 通過（英語ロケールで 5 件失敗。ロケールを固定していなかった） | 84 / 84 通過（ja / Asia/Tokyo に固定） | `npm run e2e` |
| ESLint | 設定なし（導入時の検出 177 件） | 0 件 | `npm run lint` |
| 型検査（checkJs） | 設定なし | コア層 0 件、UI 層 147 件（基準値で固定） | `npm run typecheck` |
| アーキテクチャ規則違反 | 検査なし | 0 件（例外 1 件、D-ARCH-1） | `npm run arch` |
| import の循環 | 0 | 0 | `npm run arch` |
| 空の catch（理由なし） | 多数（ESLint 177 件の一部） | 0 | `npm run metrics` |
| 80 行超の関数 | 未測定（測り方を確定した後の値: 8） | 8 | `npm run metrics` |
| 複雑度 15 超 / 入れ子 4 超 | 未測定 | 69 / 16 | `npm run metrics` |
| 単体カバレッジ（読み込んだファイルだけ） | 行 94.94%、分岐 84.67%、関数 75.31% | 行 95.4%、分岐 88.7%、関数 90.9% | `node --test --experimental-test-coverage` |
| 単体カバレッジ（本番コード全体） | 未測定 | 49.6%（124 ファイル中 40 は単体テストで読み込まれない） | `npm run coverage` |
| `router.js` のカバレッジ | 27.91% | 行 100%、分岐 87.9%（送り手マトリクスのテストを追加） | 同上 |
| E2E カバレッジ | 未測定 | 未測定（D-COV-1） | — |
| npm audit | 0 件 | 0 件 | `npm audit` |
| 秘密情報の走査 | 検査なし | 0 件（許可 7 件、すべてダミーと確認） | `npm run secrets` |
| CI | なし | static / unit / e2e / audit（すべて通過） | GitHub Actions |

### 監査の指摘（作業開始時）

P0 0 件、P1 2 件、P2 10 件、P3 16 件。点数 65.5 / 100。修正の対応は FINAL-ASSESSMENT.md にあります。

## Akari Desktop

| 項目 | 作業開始時 | 現在 | 測り方 |
|---|---|---|---|
| JS テスト（Linux） | 73 / 74（1 件は Windows 専用） | 79 / 80（同じ 1 件） | `npm test` |
| JS テスト（Windows） | 未測定 | CI で全件 | Windows CI |
| Rust テスト | 209 通過 | 79d186a の Windows CI では akari-appfill 単体 169 通過、Win32 結合 7 通過・22 失敗・4 除外 | `cargo test` |
| clippy（Windows ターゲット） | 0 警告 | 0 警告 | `cargo clippy --target x86_64-pc-windows-msvc` |
| rustfmt | 859 か所の差 | 0（`rustfmt.toml` を足して整形） | `cargo fmt --check` |
| cargo audit | 未測定（実行すると脆弱性 4 件） | 脆弱性 0 件、許可した警告 6 件（D-DEP-1） | `cargo audit` |
| npm audit | 0 件 | 0 件 | `npm audit` |
| 公開 API の契約テスト | なし | 6 件 | `Akari-Desktop/tests/unit/akari-contract.test.mjs` |
| Windows のリリースビルド | 未測定 | [79d186a の CI](https://github.com/YI-WebDev/Akari-Desktop/actions/runs/48972443361) では結合テストで停止し未実施 | Windows CI |
| 実機の結合テスト（Windows の UI 操作） | 未測定 | 未測定 | — |
