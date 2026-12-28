# API 契約

Akari には二つの「外から使われる面」があります。

1. **内部メッセージ API**: ページ（popup 等）と content script → service worker。`MSG` 種別と `AkariError`。
2. **公開 API**: Akari Desktop（など別のホスト）が `vendor/akari` 経由で使うモジュール・名前・グローバル。

## 1. 内部メッセージ API

- 種別の正本: `extension/src/shared/messages.js` の `MSG`。送り手の確認: `background/router.js`（S-2）。
- 要求: `{ type: MSG.X, ...payload }`。応答: 成功は `{ ok: true, data }`、失敗は `{ ok: false, error: { code, message, details? } }`。
- 知らない種別には答えない。許されない送り手には `ERR.FORBIDDEN` を返し、ハンドラーを呼ばない。
- `code` は `ERR` のどれか。`details` は `AkariError` が許したキーだけ（現在は `newer`）。`AkariError` 以外の例外は
  `ERR.INTERNAL` になり、`details` を付けず、ログにはメッセージ種別とエラーコードだけを残す。
- ページ側の `shared/api.js` の `send()` が応答を `AkariError` に戻す。
- `vault/saveItem`、`vault/pendingPassword`、`vault/unlinkApp`、`vault/deletePasskey`、`vault/addAttachment` は任意の
  `expectedUpdatedAt` と保存中の項目の `updatedAt` が違うと `ERR.CONFLICT` を返す。省略時の動作は従来どおり。
  パスキー削除を含め成功応答の `item` は画面用に整えた更新後の項目。続く操作にはその版を使う。
- `vault/status` の `lockFailed: true` はロック時の後処理が失敗したことを示す。`ERR.ALARM_UNAVAILABLE` は
  自動ロックを設定できなかった場合に返し、解除・初回作成では再試行後の状態を確かめる。
  `ERR.PASSWORD_CHANGED` は記録の変更が完了し、その後の処理が失敗したことを示す。画面は現在のパスワード設定とロック状態を再取得する。
- `vault/import` の応答の `skippedItems` は、読めずに取り込まなかった項目の数（S-6）。
- `vault/importItems` の `items[]` は、他製品からの添付を任意の `importFiles: [{ name, mime, data }]` で受け取る。
  `data` は内容の base64。保存済みの `attachments`、ID、鍵を入力から引き継がない。通常の添付と同じ検証・暗号化を行い、
  アイテムと添付のメタデータを 1 回の `mutateData` で確定する。保存が失敗したときは今回作った添付本体を取り消す。
  添付を渡した場合のみ応答に `attachments`（追加数）、`duplicateAttachments`（登録済みの数）、
  `skippedAttachments`（無効・容量超過・対応先不明などの数）を追加する。画面は解析時の除外件数を合算する。
  重複する既存アイテムへの添付は、候補が 1 件で取り込み先、タイトル、URL が一致する場合に限る。
- **テスト**: `tests/unit/audit-regressions.test.js`（ルーター、`api.send`、CONFLICT、skippedItems、newer）、
  `tests/unit/vault-service.test.js`、`tests/e2e/*`。

型は `extension/src/shared/types.d.ts` にあり、`tsconfig.json`（checkJs）で検査します。

## 2. 公開 API（`api/public-api.json`、version 1）

**正本は `api/public-api.json`** です。この文書は意味と変え方を説明します。

| 区分 | 内容 |
|---|---|
| `modules` | Desktop が import してよいモジュールと名前（例: `background/vault-service.js` の `isLocked`, `readData`, `mutateData`, `touchActivity`, `getSettings`） |
| `sideEffectImports` | import するだけで副作用があるもの（`vault-service.js` はハンドラーを登録する） |
| `globals.provided` | content script が作り Desktop が呼ぶグローバル: `__akariMenuView.render`, `__akariShadowUi.makeHost`, `__akariI18n.t` / `.lang` |
| `globals.consumed` | Akari が読むホストのグローバル: `__akariPlatform`（`Platform` 型） |
| `menuView` | `render()` の引数・戻り値・既定の文言。戻り値の `key(event)` はキーボード操作を処理すると真を返す |
| `storageKeys` | ホストが知ってよい保存キー（`KEEP_KEY` = `akari.keep`、Desktop の keep.bin に対応） |
| `storageAreaMethods` | `local` と `session` に `get`、`set`、`remove`、`local` にはさらに `getKeys`。ホストに全件取得の `get(null)` は求めない |
| `errorDetails` / `errorLegacyFlags` | `AkariError` の `details` のキーと、互換のために残す直下のフラグ（`e.newer`） |

### 検査

- **Akari 側**: `tests/unit/public-api.test.js` が、列挙した名前が実際に export されていること、グローバルが
  そのメンバーを持つこと、menuView の引数・戻り値、保存キー、エラーの詳細を確かめる（18 件）。
  名前を消す・改名すると、ここが先に落ちる。
- **Desktop 側**: `Akari-Desktop/tests/unit/akari-contract.test.mjs` が、Desktop のコードが `vendor/akari` から
  列挙外のモジュール・名前・グローバルのメンバーを使っていないことを確かめる。

### 変え方（ADR 0007）

| 変更 | 扱い |
|---|---|
| 名前・モジュールの追加 | 互換。`public-api.json` に足し、Akari のテストを通す。`version` は変えない |
| 名前の削除・改名、引数や戻り値の意味の変更、保存キーの変更 | **破壊的変更。承認が必要**。`version` を上げ、Desktop を先に新しい名前へ移し、旧名をしばらく残す移行計画を書く |
| `details` のキーを足す | 互換。`errors.js` の許可リストと `errorDetails` に足す |
| 互換フラグ（`errorLegacyFlags`）の削除 | 破壊的変更。Desktop が `details` だけを見るようになってから（D-DESK-3） |
