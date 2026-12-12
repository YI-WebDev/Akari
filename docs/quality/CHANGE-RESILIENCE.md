# 仕様変更への耐性の分析（Phase 10）

- 実施日: 2026-12。使い捨ての作業コピー（`git worktree`、すでに削除）で小さな変更を試し、ゲートの反応を記録した。
- 区分: **【実測】** は実際に変更してテスト・ゲートを動かした結果。**【計測】** は grep 等で数えた値。**【推論】** はコードを読んだうえでの見積もり。
- ここに書いた機能は、製品には実装していない（先回りの設計はしない）。

## 実際に試した変更（【実測】）

| 試した変更 | 結果 |
|---|---|
| 項目の種類 `wifi` を `shared/item-types.js` に 1 行足す | 単体テスト 4 件が落ちる（「全 18 種類が saveItem・バックアップ・インポート・Bitwarden の往復で保たれる」）。新しい種類のテストデータを足さない限り通らない＝**網羅の漏れをテストが強制する** |
| `DATA_SCHEMA` を 3 に上げ、移行を足さない | 単体テスト 9 件が落ちる（移行の数の一致、版の往復、新しい版の拒否など） |
| 新しいメッセージ `vault/stats` を処理表に足す（分類しない） | 2 件が落ちる（「全ハンドラーが操作か否かに分類されている」「文字列のメッセージ種別は `MSG` にある」） |
| 公開 API の名前 `generateTotp` を改名 | `public-api.test.js` が落ちる（Desktop が壊れる前に Akari 側で検出） |
| 保管庫全体の暗号化・復号の時間（Node 22、4 コア、実 WebCrypto） | 1,000 件 0.3 MiB：暗号化 4 ms／復号 2 ms。5,000 件 1.7 MiB：17／8 ms。20,000 件 6.9 MiB：68／28 ms。**ブラウザでの `storage.local` への書き込み時間は未測定** |

## 13 のシナリオ

| # | 変更 | 変える必要のあるファイル | 影響するモジュール | 既存機能・データ互換性・セキュリティ | 公開 API | 品質ゲートが効くか |
|---|---|---|---|---|---|---|
| 1 | 新しいアイテム種別 | 【実測】`item-types.js`、英語の文言（`shared/locales/en/types.js`）、アイコン（`popup/views/type-menu.js`）、テスト 4 か所。取り込み・書き出しで対応する場合は `lib/import/importers/*`、`lib/export/bitwarden.js` | shared, lib/vault, popup | データ形式は変わらない（`type` は文字列。古い版は知らない種類を保存し直しても消さない）。セキュリティ影響なし | なし | **効く**（網羅テストが 4 件落ちる） |
| 2 | 新しい認証方式（例: 生体認証で解除） | 【推論】`vault-service.js`（解除）、`lib/vault/record.js`（KEK の作り方を `RECORD_FORMATS` に足す）、`lock.js`、Desktop の store | background, lib, popup, Desktop | **暗号・データ形式の変更なので承認が必要**。`RECORD_FORMATS` は版ごとの表なので、記録の版を足す形で既存データを壊さずに追加できる | 追加のみ | 部分的（記録形式の検査、障害注入、S-3/S-4 のテストは効く。新方式そのもののテストは新規に要る） |
| 3 | 新しい自動入力機能 | 【計測】`autofill` を含むファイル 12。主に `content/autofill.js`（1,154 行、複雑度の最大）、`background/autofill-service.js` | content, background | 既存の入力欄検出への回帰リスクが高い。S-2・S-8 に関わる | なし（menuView を変えるなら Desktop に影響） | 効く（E2E 84 件、keyjacking、送り手の検査）。ただし `content/` の単体カバレッジは 18.5% で、回帰の検出は E2E 頼み（D-COV-1、D-METRIC-1） |
| 4 | 新しい言語 | 【計測】言語の判定が `ja`/`en` の二択で書かれたファイル 10（`shared/i18n.js`, `locale.js`, `background/locale.js`, `content/i18n-page.js`, `popup/views/settings.js` ほか）、`extension/_locales/<lang>/messages.json`、`shared/locales/<lang>/` の 8 ファイル | shared, popup, content, background | データ影響なし。ただし既定の保管庫名を作成時の言語で保存する（監査の P3-03） | なし | 部分的（`i18n-coverage.test.js` が文言の漏れを検出。言語選択の二択の判定は検査されない） |
| 5 | UI の全面的な変更 | 【推論】`popup/views/*`（24 ファイル）、`controllers/*`、`popup.js`、E2E | popup | 状態（`state.js`）は DOM に依存しない（`state-no-ui`）ので、状態とサービスの呼び出しは残せる | **ある**：Desktop が `popup/state.js` の `S`、`views/dom.js` の `h` ほか、`views/io.js`、`views/toast.js` を使う | **効く**（公開 API の契約テスト。E2E は画面の作り直しに合わせて書き直しが要る） |
| 6 | データスキーマの変更 | 【実測】`lib/vault/schema.js`（移行と版）、関係する検証、`vault-schema.test.js` | lib/vault | **データ互換の変更なので承認が必要**。新しい版は古い版で開けない（`details.newer` で表示してデータは守る。ROLLBACK.md） | なし | **効く**（9 件が落ちる） |
| 7 | 外部 API との連携（例: 漏えいパスワードの照会） | 【推論】`manifest.json`（CSP の `connect-src`）、新しい background のモジュール、`PRIVACY.md`、Desktop の CSP | background, manifest | **セキュリティモデルの変更（「外部通信なし」をやめる）なので承認が必要** | なし | 部分的（`layer-imports` で置き場所は強制。通信の有無そのものを検査するゲートは無い） |
| 8 | クラウド同期 | 【推論】暗号化の単位（ADR 0001）、マージ（項目ごとの `updatedAt` と `CONFLICT` は既にある）、保存、CSP | ほぼ全部 | 保管庫全体を 1 つの塊で暗号化しているため、差分同期には形式の変更が要る。**承認が必要** | あり得る | 部分的（直列キュー・鍵世代・CONFLICT のテストは土台として効く） |
| 9 | 複数保管庫のアクセス制御（共有保管庫） | 【推論】記録形式（保管庫ごとの鍵）、`vault-items.js`、`vaults.js`、バックアップ形式、Desktop の store | lib/vault, background, popup, Desktop | 現在の「保管庫」は暗号化の単位ではなく、ラベル。**暗号化の単位を変える設計変更で承認が必要** | あり得る | 部分的 |
| 10 | 新しいプラットフォーム（例: Firefox、macOS 版） | 【計測】`platform.js` を使うファイル 10。`__akariPlatform` の注入（`Platform` 型）と `storageAreaMethods` の実装 | shared, 新しいホスト | 暗号とデータ形式は共有なので互換は保たれる | **ここが契約**（`api/public-api.json` の `globals.consumed` と `storageAreaMethods`） | 効く（公開 API と Desktop 側の契約テストがそのまま新しいホストの検査になる） |
| 11 | 大規模な保管庫 | 【実測】20,000 件で暗号化 68 ms（Node）。書き込みは毎回全体を再暗号化。【推論】`popup/views/list.js` の描画と検索（`search.js`）が先に重くなる | background, popup | データ形式の変更なしで数万件までは実用範囲と推定。性能のために直列キューや再暗号化を省くのは禁止（ADR 0005） | なし | **効かない**（性能のゲートは無い。QUALITY-METRICS.md「測っていないもの」） |
| 12 | 同時更新 | 既に対応：直列キュー（保存の衝突なし）、鍵世代（S-3）、`expectedUpdatedAt` → `ERR.CONFLICT`（編集画面で使用） | background | 互換（`expectedUpdatedAt` は任意） | 追加済み（`errorDetails`） | **効く**（CONFLICT と障害注入のテスト） |
| 13 | 拡張とデスクトップの共有方法の変更 | 【計測】公開 API は 13 モジュール・26 名前・グローバル 3 種・ストレージ API 4 メソッド。Desktop は `vendor/akari` を固定 | shared, Desktop | Desktop は固定を進めるまで影響を受けない | **これが変更そのもの**（`version` を上げ、移行計画を書く。ADR 0007） | **効く**（両側の契約テスト。わざと非公開の名前を使った Desktop の変更が検出されることを確認済み） |

## 改善前との比較

| 観点 | 改善前（監査時） | 改善後 |
|---|---|---|
| 公開 API の破壊 | Desktop の起動時に初めて分かる | Akari の単体テストで分かる（#5, #10, #13） |
| 移行の数と版の不一致 | 検査なし（監査の P3-02） | テストが落ちる（#6） |
| 新しいメッセージの分類漏れ | 監査時に 3 件漏れていた（P3-01） | 分類は 1 か所。漏れはテストが落とす |
| 同時編集の上書き | 検出なし（P2-07） | `CONFLICT`（#12） |
| 新しい項目種別の網羅 | 網羅テストはあった | 変わらず有効（#1） |
| 変更の影響を知る手段 | コードを読むしかない | MODULE-MAP、DEPENDENCY-RULES、公開 API、この表 |

## 残る弱点

- 性能のゲートが無い（#11）。
- `content/autofill.js` が大きく複雑で、単体テストが薄い（#3）。
- 言語の追加は ja/en の二択の判定を 10 ファイルで直す必要がある（#4）。
- 同期と共有は暗号化の単位の決定（ADR 0001）に正面からぶつかる（#8, #9）。現時点の要件には無いので、設計は変えていない。
