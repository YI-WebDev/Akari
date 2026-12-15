# データモデル

## 保存先とキー（正本: `extension/src/shared/storage-keys.js`）

| キー | 領域 | 中身 | 秘密か |
|---|---|---|---|
| `akari.vault` | local | 保管庫の記録（下記）。暗号文と包んだ鍵 | 暗号化済み |
| `akari.session` | session | 解除中の DEK（生の鍵） | **秘密**。ブラウザを閉じると消える |
| `akari.keep` | local | 自動ロック「しない」ときだけの DEK | **秘密**。ロックで消す（S-5） |
| `akari.settings` | local | 設定（自動ロック分、言語、テーマ など） | 秘密ではない |
| `akari.backup` | local | バックアップの催促の状態 | 秘密ではない |
| `akari.att.<id>` | local | 添付ファイル（ファイルごとの鍵で AES-GCM） | 暗号化済み |
| `akari.swept` | session | 参照されない添付の掃除を済ませた印 | 秘密ではない |

Desktop では同じキーを Rust 側のストアが保存し、`akari.keep` は DPAPI で保護した `keep.bin` になります。

## 保管庫の記録（`lib/vault/record.js`, `VAULT_VERSION = 1`）

```jsonc
{
  "version": 1,
  "kdf": { "name": "PBKDF2", "hash": "SHA-256", "iterations": 600000, "salt": "<base64, 16 bytes>" },
  "wrappedKey": { "iv": "<base64>", "ct": "<base64>" },   // KEK で AES-GCM により包んだ DEK
  "data": { "iv": "<base64>", "ct": "<base64>" },         // DEK で暗号化した JSON（下記のデータ）
  "passwordless": true                                    // マスターパスワードなしのときだけ
}
```

- 読み込み時に `version`、`kdf`（反復 1,000〜10,000,000、塩 8 バイト以上）、箱の形を検査し、知らない形式は拒否する。
- マスターパスワードなしの保管庫は公開の固定値で包む。誰でも開ける（README に明記）。
- **鍵世代**: `wrappedKey` の `iv.ct` が変われば別の鍵。書き込み前に照合する（S-3）。

## 復号したデータ（`lib/vault/schema.js`, `DATA_SCHEMA = 2`）

```jsonc
{
  "schema": 2,
  "vaults": [{ "id": "personal", "name": "個人", "hue": 55 }],
  "items":  [{ "id": "...", "type": "login" | "note" | "card" | "identity" | ..., "vault": "...", "updatedAt": 0, ... }],
  "trash":  [ /* 削除した項目（30 日後に消える） */ ],
  "defaultEmail": "...",   // 任意
  "updatedAt": 0
}
```

項目の種類と欄は `shared/item-types.js`、検証は `lib/vault/items.js` ほか。保存されている知らない欄は
保存し直しても消さない（前方互換、`vault-service.test.js`「saveItem keeps stored fields it does not know about」）。

項目の編集時は同じミリ秒内や時計が戻った場合にも `updatedAt` を進め、同時編集の検出に使う。
TOTP は `lib/totp.js` で検証する。旧版が受け付けた末尾に端数のある Base32 や長い URI は既存値を変えずに扱える。
新規・変更時には現在の規則を適用し、旧版でも無効な値を取り込まない。

## 移行

| 版 | 変更 | 関数 |
|---|---|---|
| 0 → 1 | 種類の無い項目を `login` に。ノートから空のログイン欄を除く | `typeUntypedItemsAndStripLegacyKeys` |
| 1 → 2 | `trash: []` を足す | `addTrash` |

- 移行は開くたびにメモリ上で行い、次の書き込みで保存される。
- **新しい版のデータ**（`schema > DATA_SCHEMA`）は既定で拒否し、`details.newer` を付けて知らせる。
  バックアップの読み込みは `newer: 'keep'` で読めるものだけ扱う。
- **テスト**: `tests/unit/vault-schema.test.js`、`audit-regressions.test.js`「schema: exactly one migration per version step」。

### 移行を足す手順

1. `MIGRATIONS` の末尾に関数を足し、`DATA_SCHEMA` を 1 上げる（二つは必ず一緒に）。
2. 移行は冪等にし、古い版のデータからのテストを `vault-schema.test.js` に足す。
3. 旧版の Akari が新しいデータを開くと「新しい版」と表示される（データは壊さない）。これはユーザーから見える
   変化なので、データ形式の変更は **承認が必要** です。Desktop の同梱版も同時に上げる計画を書く。

## バックアップ形式

`lib/vault/backup.js`。暗号化バックアップ（記録と同じ形）と、PGP 形式（`lib/pgp.js`）。最大長は `MAX_BACKUP_CHARS`。
