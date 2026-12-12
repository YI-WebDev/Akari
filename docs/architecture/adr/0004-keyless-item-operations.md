# 0004 鍵に触れない項目操作（vault-items.js の分離）

- 状態: 採用（2026-12）
- 根拠となるコード: `background/vault-items.js`, `scripts/quality/architecture.mjs`（`keyless`）

## 背景
`vault-service.js` が 1,015 行あり、鍵・ロック・記録と、項目の CRUD が同じ関数の中にあった。項目操作の変更のたびに、鍵を扱うコードの近くを触ることになっていた。

## 決定
- 項目・ゴミ箱・パスキー削除・アプリ紐付け・保管庫・既定メール・添付の 20 関数を `vault-items.js` に **そのまま** 移す。
- `createItemOperations({ unlocked, mutateData, now, local, removeQuietly })` で必要なものだけを渡す。`unlocked()` はデータと `passwordless` だけを返し、鍵を返さない。
- 書き込みは引き続き `mutateData` の直列キューと鍵世代の確認を通る（ADR 0005 を変えない）。
- `architecture.mjs` の `keyless` 規則で、このモジュールが鍵に触れる名前や鍵のモジュールを使ったら落とす。

## 結果
- `vault-service.js` は 758 行に。項目操作の変更が鍵の扱いに及ばないことを機械で保証する。
- 振る舞いは変えていない（単体 616 件・E2E 84 件が分割の前後で同じく通過）。
