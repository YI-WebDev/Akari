# 0002 保存先：storage.local と storage.session

- 状態: 採用（2026-12（既存の設計を記録））
- 根拠となるコード: `shared/storage-keys.js`, `background/vault-service.js`

## 背景
MV3 の service worker はいつでも止まるため、解除状態をメモリだけに持てない。ディスクには鍵を置きたくない。

## 決定
- 暗号文・設定は `chrome.storage.local`、解除中の DEK は `chrome.storage.session`（メモリ上、ブラウザ終了で消える）。
- 自動ロック「しない」を選んだときだけ DEK を `storage.local` の `akari.keep` にも置く（マスターパスワードの確認が必要）。
- 両領域を `setAccessLevel(TRUSTED_CONTEXTS)` で content script から閉じる（S-9）。
- Desktop は同じキーを Rust のストアに保存し、`akari.keep` を DPAPI で保護した `keep.bin` にする。

## 結果
- service worker が再起動しても解除状態が続く。ロックは `akari.session` と `akari.keep` を消すこと（S-5）。
- ページ側はストレージを直接触らない（`ui-no-storage`）。
