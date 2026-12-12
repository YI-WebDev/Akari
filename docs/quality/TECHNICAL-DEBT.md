# 技術的負債の台帳

規則の例外・既知の不足はすべてここに載せます。各行に理由・範囲・解消条件を書きます。
`tests/unit/agents-doc.test.js` が、コードと文書に書かれた負債 ID がこの表にあることを確かめます。
機械可読な数値は `quality/*.json`（基準値）と品質レポート（`npm run quality -- --out quality-report.json`）にあります。

| ID | 内容 | 範囲 | 理由 | 解消条件 | 優先度 |
|---|---|---|---|---|---|
| D-ARCH-1 | ポップアップが `SESSION_KEY` の削除を `storage.onChanged` で監視している（`key-access` の例外） | `popup/popup.js` | 他の窓・自動ロックでのロックを知る手段がこれしかない。値は読まない | background がロックを port で通知し、popup はそれを待つ | 低 |
| D-FMT-1 | CRLF のファイルが 2 つ残っている（`format.mjs` の例外） | `background/passkey-service.js`, `content/webauthn-page.js` | 全行の差分になるため機能の変更と分ける | LF に変える単独のコミット（`.git-blame-ignore-revs` に載せる） | 低 |
| D-CI-1 | GitHub Actions を commit SHA ではなくメジャー版（`@v4`）で参照 | `.github/workflows/ci.yml`（両リポジトリ） | GitHub 自身の actions に限っている。SHA 固定には更新の仕組み（Dependabot 等）も要る | SHA に固定し、更新を自動化する | 中 |
| D-ESLINT-1 | `tests/ui/mock-chrome.js` だけ `no-var` を外している | テスト用の UI モック | 差し込み先のページに合わせた classic script | 実際の変更が必要になったときに書き直す | 低 |
| D-TYPE-1 | UI 層に checkJs のエラーが 147 件（22 ファイル） | `popup/`, `passkey/`, `content/autofill.js` | DOM の型（`HTMLElement` の絞り込み）が主。動作の不具合ではない | ファイルごとに 0 にする。基準値は増やせない（`quality/typecheck-baseline.json`） | 中 |
| D-METRIC-1 | 複雑度 15 超の関数が 69、入れ子 4 超が 16、80 行超が 8 | 本番コード全体（最大は `content/autofill.js`） | 既存のコード。振る舞いを変えずに分けるにはテストが要る | 変更のついでに分け、基準値を下げる（悪化は CI が落とす） | 中 |
| D-COV-1 | E2E のカバレッジを測っていない。単体テストは全体の 49.6%（popup 1.8%、content 18.5%、passkey・offscreen 0%） | UI 層 | UI 層は E2E（84 件）で確かめているが、数値が無い | E2E で V8 カバレッジを集め、単体と合算する | 中 |
| D-HIST-1 | 過去のコミットに、構造上は有効な（実在しない）暗号化なし OpenSSH 秘密鍵がテストのモックとして残っている | git 履歴（2c83862 より前の `tests/ui/mock-chrome.js`） | 2c83862 で置き換えた。どこの認証にも使われていないと考えられる（未確認）。履歴の書き換えは承認事項 | 所有者が判断する（履歴を書き換えるか、無害として記録を閉じるか） | 中 |
| D-DESK-1 | Desktop で `keep.bin` を消せなかったとき、アプリを再起動すると `revoked` が失われ再び開ける | `Akari-Desktop/crates/akari-store/src/keep.rs` | 失効の印を永続化すると、その印の削除失敗という同じ問題が起きる | 起動時に失効の印（別ファイル）を確かめる、または DPAPI の鍵を作り直す | 中 |
| D-DESK-2 | Desktop の Windows 専用テスト（DPAPI、ファイル削除の失敗）は Windows CI でしか動かない | `Akari-Desktop` | Linux では実行できない | Windows CI の結果を毎回確かめる（CI 済み） | 低 |
| D-DESK-3 | Desktop の `isNewer()` が `details.newer` → `e.newer` → メッセージの正規表現の順に見ている | `Akari-Desktop/desktop/views/restore-core.js` | 古い Akari を固定している間の互換のため | Akari の `details.newer` を含む版に固定した後、正規表現の判定を消す | 低 |
| D-DESK-4 | Desktop の `unsafe` のうち約 15 か所に `// SAFETY:` の説明が無い（監査の P3-10） | `Akari-Desktop/crates/akari-appfill/src/win/*` | 既存のコード | 説明を書き、clippy で強制する | 中 |
| D-DESK-5 | Desktop のコメントが、リポジトリに無い手元の設計文書を約 100 か所で参照している | Akari Desktop の Rust・JS | 所有者の手元にだけある文書 | 所有者が文書を入れるか、参照を差し替える | 中 |
| D-DESK-6 | Desktop の E2E が CI に無い | `Akari-Desktop/scripts/e2e.mjs` | Windows のデスクトップ操作が要る | windows-latest で動かして CI に入れる | 中 |
| D-DESK-7 | Desktop の CI（rust ジョブ）で `akari-appfill` の結合テストが、管理者で動く実行環境のため設計どおり失敗する | Akari Desktop の Windows CI | 範囲の変更は所有者の判断 | 管理者でない実行環境を用意するか、範囲を決める | 高 |
| D-DEP-1 | Desktop の `cargo audit` に、許可した警告が 6 件ある（保守されていない・取り下げられたクレート、脆弱性ではない） | `Akari-Desktop/Cargo.lock` | Tauri の依存の奥にあり、直接は替えられない | Tauri の更新で消えたら許可を外す | 低 |
| D-MIG-1 | `storage.local` の `setAccessLevel` が効く Chrome の版が未確認 | `vault-service.js`（S-9） | 公式文書で確かめられていない | 確かめて `minimum_chrome_version` と SECURITY-INVARIANTS.md を直す | 低 |
