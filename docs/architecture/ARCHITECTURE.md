# アーキテクチャ

## 全体像

```
 ┌───────────── 拡張機能のページ（信頼する） ─────────────┐      ┌──── Web ページ（信頼しない） ────┐
 │ popup/   passkey/   offscreen/                         │      │ content/（classic script,       │
 │   │ shared/api.js（send）                               │      │  isolated world / MAIN world）  │
 └───┼────────────────────────────────────────────────────┘      └──────────────┬──────────────────┘
     │ chrome.runtime.sendMessage / ports                                       │ sendMessage
     ▼                                                                          ▼
 ┌───────────────────────── background/（service worker） ─────────────────────────────────┐
 │ router.js       種別ごとの送り手確認（S-2）、AkariError の受け渡し                     │
 │ vault-service   鍵・記録・ロック・設定・バックアップ。直列キュー（ADR 0005）             │
 │ vault-items     項目・保管庫・添付の操作。鍵には触れない（ADR 0004）                     │
 │ autofill-service / passkey-service / clipboard / badge                                │
 └──────────────┬─────────────────────────────────────────────────────────────────────────┘
                │ import
                ▼
 ┌───────────── lib/（純粋。chrome / DOM を使わない） ─────────────┐   shared/（定数・型・小さな部品）
 │ crypto, vault/{record,schema,items,backup,...}, totp, webauthn   │
 └──────────────────────────────────────────────────────────────────┘
                │
                ▼ chrome.storage.local（akari.vault 等：暗号文） / chrome.storage.session（akari.session：DEK）
```

- **信頼の境界は二つ**: (1) 拡張機能のページ ↔ Web ページ（content script は Web ページと同じ画面に住み、
  悪意あるページに操作されうる）、(2) service worker ↔ 保存領域（保存されるのは暗号文と包んだ鍵だけ）。
- **鍵を持つのは service worker の `vault-service.js` だけ**。ページは結果だけを受け取る（S-1）。
- **保管庫の更新を直列化**。認証、記録、設定、セッションの順に必要なキューを使い、記録を書き込む直前に鍵世代とデータの版を確かめる（S-3、ADR 0005）。

## 層

| 層 | 役割 | import してよい層 |
|---|---|---|
| `shared/` | 定数（`MSG`, `ERR`, 保存キー）、`AkariError`、ドメイン判定、i18n、プラットフォーム差 | shared |
| `lib/` | 純粋な処理：暗号、記録形式、データ検証、移行、インポート、TOTP、WebAuthn | lib, shared（副作用なし）, third_party |
| `background/` | service worker。メッセージ処理と状態 | background, lib, shared |
| `popup/` | ポップアップ UI（`state.js` が状態、`views/` が表示、`controllers/` が操作） | popup, lib, shared |
| `passkey/`, `offscreen/` | パスキー確認ウィンドウ、クリップボード用 offscreen 文書 | 自分, lib, shared |
| `content/` | Web ページに入る classic script。何も import しない | なし |

機械的な検査の内容は ARCHITECTURE-RULES.md、層ごとの依存の理由は DEPENDENCY-RULES.md、
ファイルごとの役割は MODULE-MAP.md を見てください。

## Akari Desktop との関係

Akari Desktop（Tauri 2, Windows）は `vendor/akari` にこのリポジトリを取り込み、`desktop/shim` で
`chrome.*` を置き換えて同じ service worker のコードを動かします。Desktop が使ってよい名前は
`api/public-api.json` に限ります（API-CONTRACTS.md、ADR 0003 と 0007）。

## 決定の記録

`docs/architecture/adr/` に、暗号化の単位、保存先、ロック、直列書き込み、プラットフォームの共有、
メッセージ（IPC）、公開 API についての決定と理由があります。
