# 0009 メッセージ（IPC）と送り手の確認

- 状態: 採用（2026-12（既存の設計の記録と強化））
- 根拠となるコード: `background/router.js`, `shared/messages.js`, `shared/errors.js`, `shared/api.js`

## 決定
- ページ・content script と service worker の通信は `chrome.runtime.sendMessage` の 1 経路。
- 種別は `MSG` に、エラーコードは `ERR` に一元化する。種別ごとに `from: 'extension' | 'content'` を登録し、router が送り手を確かめる（S-2）。
- エラーは `AkariError(code, message, details)`。`details` は許したキーだけを通す。それ以外の例外は `INTERNAL` にする。
- Desktop では shim（`desktop/shim/chrome.js`）の `runtime.sendMessage` が、同じページ内の router に拡張機能のページとして渡す。Rust 側とは Tauri の IPC（`desktop/shim/ipc.js`）で通信する。

## 結果
- メッセージの追加は `MSG` への追加・router への登録・`VAULT_WRITES` / `USER_ACTIVITY` の分類・型（`types.d.ts`）の 4 か所。分類漏れはテストが検出する。
