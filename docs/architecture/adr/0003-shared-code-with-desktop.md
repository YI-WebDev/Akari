# 0003 プラットフォームの共有：Desktop は同じコードをサブモジュールで使う

- 状態: 採用（2026-12（既存の設計を記録））
- 根拠となるコード: `shared/platform.js`, `Akari-Desktop/desktop/shim`

## 背景
拡張機能と Desktop で暗号・データ形式・検証を別々に実装すると、互換性が崩れやすい。

## 決定
- Desktop は Akari を `vendor/akari` サブモジュールとして特定のコミットに固定して取り込み、`chrome.*` を shim で置き換えて同じ service worker のコードを動かす。
- 環境の違い（設定画面、機能の有無）は `globalThis.__akariPlatform`（`Platform` 型）を注入して `shared/platform.js` が一度だけ読む。Akari は Desktop を import しない。
- Desktop が使ってよい名前は `api/public-api.json` に限る（ADR 0007）。

## 結果
- 暗号とデータ形式の実装は 1 つ。Akari の変更は Desktop の固定を進めるまで Desktop に入らない（意図しない取り込みを防ぐ）。
- Akari の内部の名前を変えても、公開 API に無ければ Desktop は壊れない。
