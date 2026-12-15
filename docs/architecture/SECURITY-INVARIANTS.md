# セキュリティ不変条件（Security Invariants）

Akari と Akari Desktop が **どんな変更の後でも守らなければならない** 条件です。
それぞれに「守らせている仕組み（テスト・静的検査）」を書きます。ここに書いた条件を弱める変更は、
コードより先にこの文書と ADR を変更し、人間の承認を得てから行います（AGENTS.md「承認が必要な変更」）。

| ID | 条件 | 守らせている仕組み |
|---|---|---|
| S-1 | 鍵と平文はディスクに置かない・ログに出さない | 単体テスト ＋ `architecture.mjs`（`key-access`, `no-secret-in-logs`） |
| S-2 | メッセージは種類ごとに決めた送り手からしか受けない | 単体テスト（ルーターの送り手マトリクス） |
| S-3 | データは「今の記録の鍵」でしか封をしない | 障害注入テスト |
| S-4 | パスワード変更は途中で失敗しても旧/新どちらかで必ず開ける | 障害注入テスト |
| S-5 | ロックしたら鍵が残らない。消せなければ隠さず知らせる | 単体テスト（拡張・Desktop） |
| S-6 | 読めないデータ・失敗を黙って捨てない | 単体テスト ＋ ESLint `no-empty` ＋ metrics `emptyCatches` |
| S-7 | ページの HTML を文字列から組み立てない | ESLint `no-restricted-properties` |
| S-8 | ページ上の UI は、見えていない／人が押していない入力で確定しない | 単体テスト（keyjacking） |
| S-9 | 保存領域は content script から閉じる。閉じられなければ記録する | 単体テスト |

---

## S-1 鍵と平文はディスクに置かない・ログに出さない

- 保管庫（`akari.vault`）はマスターパスワード → PBKDF2-SHA256（600,000 回）→ KEK で包んだデータ鍵（DEK）と、
  DEK で AES-256-GCM 暗号化したデータだけを持つ（`extension/src/lib/vault/record.js`, `lib/crypto.js`）。
- 解除中の DEK は `chrome.storage.session`（`akari.session`）だけ。自動ロック「しない」のときに限り
  `chrome.storage.local`（`akari.keep`）にも置く。Desktop ではこれが DPAPI で保護した `keep.bin`。
- 鍵を読み書きするのは `background/vault-service.js` だけ。
- **仕組み**: `tests/unit/vault-service.test.js`「storage holds only ciphertext; session holds the DEK」、
  `scripts/quality/architecture.mjs` の `key-access`（鍵の保存キー名と `lib/crypto.js` 等は background 以外から触れない）、
  `keyless`（`vault-items.js` は鍵に触れない、ADR 0004）、`no-secret-in-logs`（`console.*` にパスワード・鍵らしい名前を渡さない）。
- 例外: `popup/popup.js` が `SESSION_KEY` の **削除だけ** を監視している（値は読まない）。D-ARCH-1 として記録。

## S-2 メッセージは種類ごとに決めた送り手からしか受けない

- `background/router.js` は各メッセージ種別を `{ from: 'extension' | 'content' }` 付きで登録し、
  許されない送り手には `ERR.FORBIDDEN` を返してハンドラーを呼ばない。知らない種別には答えない。
- **仕組み**: `tests/unit/audit-regressions.test.js`「router: sender matrix」（11 ケース）、「unknown or malformed messages are not answered」。

## S-3 データは「今の記録の鍵」でしか封をしない（鍵世代）

- `vault-service.js` はキャッシュした DEK の世代（`wrappedKey` の `iv.ct`）を覚え、書き込み直前に保存されている記録と比べる。
  パスワード変更・バックアップ復元・別ウィンドウでの変更で記録が入れ替わっていたら、古い鍵で封をせずに失敗させる。
- 保管庫の更新は `runWrite` で直列化する。鍵が同じでも古い版で書かないよう `data.iv` も照合する。認証・設定・セッション・バックアップ通知には別々のキューがある（ADR 0005）。
- **仕組み**: `tests/unit/fault-injection.test.js`「mutateData refuses to seal data with a key that does not open the stored record」。

## S-4 パスワード変更は途中で失敗しても開ける

- 新しい記録を書いてからセッションの鍵を入れ替える。セッションへの書き込みが失敗したらロックするか、
  旧/新どちらか一貫した状態に戻す。「新しい記録＋古いセッション鍵」の組み合わせを残さない。
- **仕組み**: `fault-injection.test.js`「changePassword: after a failed session write the service is locked or consistent, never mixed」、
  「setup: a vault record write that fails leaves no half-made vault behind」。

## S-5 ロックしたら鍵が残らない

- ロックは `akari.session` と `akari.keep` を消す。消せなかったら成功を装わずにエラーを返す。
- ロック時点で古い処理からの鍵の復元を拒む。削除できない値には `null` の書き込みも試み、失敗を画面に伝えて再試行を予約する。解除時は自動ロックの設定を先に済ませる。
- Chrome では後処理専用の繰り返しアラームを使う。予約がある間は保存済みの鍵で復帰せず、鍵の削除が済むか、認証に成功して鍵を更新するまで予約を保持する。
- ロック画面から一覧を開く直前にも状態を確かめる。確認に失敗し続けた場合はデータを表示せず、解除状態が続いている可能性を伝える。
- 対応する Desktop では `keep.bin` の削除に失敗すると、鍵を含まない `keep.revoked` を残す。印がある間は再起動後も鍵を返さず、削除を再試行する（`Akari-Desktop/crates/akari-store/src/keep.rs`）。
- **仕組み**: `fault-injection.test.js`「lock: a kept key that cannot be removed is reported, not hidden」、
  `vault-service.test.js`「SW restart resumes from the session DEK; lock clears it」、Desktop の `keep.rs` のテスト。
- **残るリスク**: 保存領域が削除と失効の書き込みを両方拒むと、再起動後まで失効を保証できない。旧版の Desktop も印を認識しない（D-DESK-1、復旧手順 C）。

## S-6 読めないデータ・失敗を黙って捨てない

- インポート／復元で読めなかった項目は数えて返す（`skippedItems`）。新しい版のデータは `details.newer` で知らせる。
- 失敗を無視する `catch` は理由をコメントで書く。後片付けの失敗は `console.warn` で残す。
- **仕組み**: `audit-regressions.test.js`「normalizeData counts the items it could not read」、
  「a backup from a newer Akari is reported as such」、ESLint `no-empty`（`allowEmptyCatch: false`）、metrics `emptyCatches = 0`。

## S-7 ページの HTML を文字列から組み立てない

- `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `document.write` は使わない。DOM は `createElement` と `textContent` で作る。
- 拡張機能ページの CSP は `script-src 'self' 'wasm-unsafe-eval'`。`eval` 系は ESLint でも禁止。
- **仕組み**: `eslint.config.js` の `safety` ルール。

## S-8 ページ上の UI は、見えていない／人が押していない入力で確定しない

- 閉じた Shadow DOM に作り、IntersectionObserver v2 で一定時間「覆われずに見えている」ときだけ入力を受ける。
- キーの押しっぱなし（`e.repeat`）では確定しない。見えていない間に押され始めたキーの後に来る、
  キー由来のクリック（`detail === 0`）も受けない（keyjacking 対策）。
- **仕組み**: `tests/unit/keyjacking.test.js`。カード外でキーを放した場合や、複数の可視性通知が一緒に届いた場合も検査する。

## S-9 保存領域は content script から閉じる

- 起動時に `storage.session` と `storage.local` に `setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })` を呼ぶ。
  API が無い・失敗した場合は状態（`ok` / `unsupported` / `failed`）を記録し `console.warn` で残す（`svc.storageProtection()`）。
- **仕組み**: `vault-service.test.js`「install restricts storage.session and storage.local to trusted contexts」、
  `audit-regressions.test.js`「storage access level: success, a failure and a browser without the API are each recorded」。
- **未確認**: `storage.local` に対する `setAccessLevel` がどの Chrome 版から効くか（`minimum_chrome_version` は 116）。
  `unsupported` / `failed` の場合も、content script は `ui-no-storage` ルールによりストレージを直接触らない。
