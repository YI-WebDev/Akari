# 0008 ロックと自動ロック

- 状態: 採用（2026-12（既存の設計を記録））
- 根拠となるコード: `background/vault-service.js`（`lock`, `armAutoLock`, `touchActivity`, `USER_ACTIVITY`）

## 決定
- ロックはセッションの DEK と `akari.keep` を消し、キャッシュを捨てる。消せなかったら成功を装わない（S-5）。
- 自動ロックは `chrome.alarms` で行い、「操作」とみなすメッセージ（`USER_ACTIVITY`）を受けたら 30 秒に 1 回まで延長する。状態の読み取り（`vault/status`, `settings/get`, `backup/status` など）は延長しない。
- 「操作」の分類は `shared/messages.js` の `USER_ACTIVITY`（書き込みは `VAULT_WRITES`）が正本。新しいメッセージ種別を足すと `audit-regressions.test.js` が分類の追加を求めて落ちる。
- 解除の失敗が 5 回続くと、次の試行まで待たせる。
- ポップアップは `akari.session` の削除を監視して閉じる（D-ARCH-1。port での通知に置き換える予定）。

## 結果
- ブラウザを閉じれば必ずロック（`storage.session` が消える）。「しない」はユーザーが明示的に選んだときだけ。
