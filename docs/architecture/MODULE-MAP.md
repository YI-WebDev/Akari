# モジュール一覧（MODULE-MAP）

`extension/src/` の本番コードの役割です。行数は 2026-12 時点の物理行（`wc -l`）。
新しいファイルを足したらここに 1 行足してください。

## background/（service worker）

| ファイル | 行 | 役割 |
|---|---:|---|
| `sw.js` | 8 | 入口。各サービスを読み込む |
| `router.js` | 45 | メッセージの登録と送り手の確認（S-2）。`AkariError` の詳細だけを返す |
| `vault-service.js` | 980 | 鍵、記録の読み書き、解除・ロック・自動ロック、パスワード変更、設定、バックアップ、直列キュー、鍵世代（S-1, S-3〜S-5, S-9） |
| `vault-items.js` | 387 | 項目・ゴミ箱・パスキー削除・アプリ紐付け・保管庫・既定メール・添付の操作と他製品からの取り込み。保管庫のデータ鍵に触れずに `mutateData` と `unlocked()` を使う（ADR 0004） |
| `autofill-service.js` | 486 | 自動入力の候補、入力、保存の提案 |
| `passkey-service.js` | 511 | WebAuthn の作成・認証の仲介 |
| `clipboard.js` | 77 | クリップボードの消去予約（offscreen 経由） |
| `badge.js` | 81 | ツールバーのバッジ |
| `locale.js` | 8 | 言語の適用 |

## lib/（純粋な処理）

| ファイル | 役割 |
|---|---|
| `crypto.js` | PBKDF2、DEK の生成・包み・解き、AES-GCM（WebCrypto の呼び出しはここに集める） |
| `vault.js` | `lib/vault/*` の再輸出 |
| `vault/record.js` | 保管庫の記録形式（`version`, `kdf`, `wrappedKey`, `data`）、作成・開く・封をする |
| `vault/schema.js` | データ形式の版（`DATA_SCHEMA`）と移行（`MIGRATIONS`） |
| `vault/common.js` | 検証の部品（`isObject`, `isInt`, `isSafeInt`, `isFiniteNumber`, `oneOf`, `invalid`） |
| `vault/items.js`, `passwords.js`, `passkeys.js`, `apps.js`, `attachments.js`, `trash.js`, `vaults.js`, `settings.js` | 項目と付属物の検証・変更 |
| `vault/backup.js`, `vault/import-items.js` | バックアップの読み書き、他製品からの取り込み（読めない項目は数える、S-6） |
| `totp.js` | TOTP と秘密鍵の規則（正本） |
| `webauthn.js`, `cbor.js` | パスキーの形式 |
| `pgp.js` | PGP 形式のバックアップ（同梱の openpgp を使う） |
| `generator.js`, `wordlist.js`, `strength.js`, `health.js` | パスワード生成・強度・健全性 |
| `qr.js` | QR の読み取り（`OffscreenCanvas` のみ） |
| `bitwarden-format.js`, `import/`, `export/` | 他製品との取り込み・書き出し形式 |
| `import/attachments.js` | 各形式の添付をアイテムごとに解決。ZIP 内の照合、埋め込みデータの読み取り、サイズと件数の制限、除外件数の集計 |

## shared/

| ファイル | 役割 |
|---|---|
| `messages.js` | `MSG`（メッセージ種別）と `ERR`（エラーコード）の正本 |
| `errors.js` | `AkariError`（許した詳細だけを持つ） |
| `api.js` | ページ側の `send()`。エラーを `AkariError` に戻す |
| `storage-keys.js` | 保存キーの正本 |
| `platform.js` | 拡張 / Desktop の違い（`Platform`） |
| `domain.js`, `psl-data.js` | 登録可能ドメインの判定（同梱 PSL） |
| `i18n.js`, `locale.js`, `locales/` | 文言 |
| `item-types.js` | 項目の種類と欄の定義 |
| `bytes.js`, `email.js`, `time.js`, `theme.js`, `ports.js` | 小さな部品 |
| `types.d.ts` | 境界の型（メッセージ、保存データ、Platform） |

## popup/

- `popup.js`（490 行）: 起動、画面の切り替え、ロック検知（D-ARCH-1）。
- `state.js`: 状態とサービスワーカーとのやりとり。DOM と表示（toast）には触れない（`state-no-ui`）。
- `controllers/`: キーボード、メニュー、選択、自動入力、クリップボード、画面遷移。
- `views/`: 各画面（一覧、詳細、編集、設定、インポート、エクスポート、ゴミ箱 など）。
- `views/import.js` が読み込み元の選択、ZIP の自動判定、確認と保存を管理する。`views/import-skipped.js` は `lib/import/attachments.js` が集めた対象外の添付の情報を確認画面だけに表示する。除外理由と一覧は保存メッセージに含めない。
- `views/health.js` がパスワード診断とダッシュボードの画面遷移を管理し、`views/dashboard.js` が改善の優先順、スコアの内訳、有効期限、書き出し記録を表示する。判定と採点は `lib/health.js`、選択中の保管庫の集計は `popup/state.js`、詳細画面と共通の期限判定は `views/format.js` が担当する。

## content/（Web ページに入る classic script）

| ファイル | 役割 |
|---|---|
| `autofill.js`（1154 行） | 入力欄の検出、候補メニュー、入力 |
| `shadow-ui.js` | 閉じた Shadow DOM のホストと見え方の確認（S-8）。`__akariShadowUi` |
| `menu-view.js` | 候補メニューの描画。`__akariMenuView`（Desktop も使う） |
| `i18n-page.js` | ページ内の文言。`__akariI18n` |
| `webauthn-page.js`（MAIN world）, `webauthn-bridge.js` | `navigator.credentials` の差し替えと橋渡し |

## その他

- `passkey/passkey.js`: パスキーの確認ウィンドウ。
- `offscreen/offscreen.js`: クリップボード操作用。
- `third_party/`: 同梱の openpgp、jsQR（`tests/unit/third-party.test.js` が npm 版と一致することを確かめる）。
