# アーキテクチャ規則（機械で検査するもの）

`npm run arch`（`scripts/quality/architecture.mjs`）が `extension/src/` の全ファイルを espree で解析し、
次の規則を検査します。違反が 1 件でもあれば終了コード 1 で CI（`static` ジョブ）が落ちます。
規則そのものの単体テストは `tests/unit/quality-architecture.test.js` にあり、各規則について
「わざと違反したコードが検出される」ことを確かめています。

| 規則 | 内容 | 守るもの |
|---|---|---|
| `layer-unknown` | `LAYERS` に無いフォルダーを作らない | 新しい層は規則を決めてから |
| `import-missing` | 相対 import の先のファイルが存在する | 単体テストで読み込まれない UI 層の打ち間違い |
| `layer-imports` | 層ごとに import してよい層だけ（DEPENDENCY-RULES.md）。content は何も import しない | 依存の向き |
| `domain-pure` | `lib/` は `chrome`/`document`/`window`/`navigator`/Web Storage を使わず、副作用のある `shared/` も import しない | lib の純粋さ・テスト容易性 |
| `key-access` | `lib/crypto.js`・`lib/vault/record.js`・`lib/vault/schema.js` は background と lib だけ。秘密の保存キー名（`VAULT_KEY`, `SESSION_KEY`, `KEEP_KEY`）は `vault-service.js` だけ。キー文字列の直書き禁止 | S-1 |
| `keyless` | `background/vault-items.js` は鍵・記録に触れる名前（`dek`, `cache`, `loadRecord`, `sealData` など）を使わない | S-1、ADR 0004 |
| `ui-no-storage` | ページと content script は `chrome.storage.*` を直接使わない（`onChanged` の監視だけ可） | S-1、S-9 |
| `crypto-in-lib` | `crypto.subtle.*` は `lib/` と `shared/bytes.js` だけ | 暗号の一元化 |
| `single-source` | Base32 の TOTP 秘密鍵の正規表現は `lib/totp.js` だけ | 正本は一つ |
| `state-no-ui` | `popup/state.js` は DOM と toast に触れない | 状態と表示の分離 |
| `no-secret-in-logs` | `console.*` にパスワード・鍵らしい名前の値を渡さない | S-1 |
| `globals` | `globalThis.X =` で作ってよいのは `KNOWN_GLOBALS` だけ | 公開 API（API-CONTRACTS.md） |
| `no-cycles` | import の循環を作らない | 変更の局所性 |

## 例外

`scripts/quality/architecture-exceptions.json` に、規則・ファイル・一致する文字列・理由（`reason`）・
解消条件（`exit`）・負債 ID（`debt`）を書いた場合だけ許します。理由か解消条件が無い例外、
もう違反と一致しない古い例外は、それ自体がエラーになります。

現在の例外は 1 件です。

| 規則 | ファイル | 理由 | 解消条件 |
|---|---|---|---|
| `key-access` | `popup/popup.js`（`SESSION_KEY`） | 他の窓・自動ロックでロックされたときにポップアップを閉じるため、キーの **削除** だけを監視する | background がロックをポートで知らせるようにする（D-ARCH-1） |

## 他のゲートで守っている規則

- HTML 文字列の挿入禁止、`eval` 系の禁止、`console.log` の禁止、空の `catch` の禁止: ESLint（`eslint.config.js`）。
- 関数の長さ・複雑さ・入れ子・空の catch・重複: `npm run metrics`（QUALITY-METRICS.md）。
- 型: `npm run typecheck`（コア層は 0 件、UI 層はファイルごとに増やさない）。
- 公開 API: `tests/unit/public-api.test.js`（API-CONTRACTS.md）。
- 同梱ライブラリの改変禁止: `tests/unit/third-party.test.js`。

## 規則を変えるとき

1. 規則を足す・緩める理由を ADR か TECHNICAL-DEBT.md に書く。
2. `architecture.mjs` と `tests/unit/quality-architecture.test.js` を同じコミットで変える（違反例のテストを必ず足す）。
3. この表を直す。セキュリティに関わる規則（`key-access`, `keyless`, `ui-no-storage`, `no-secret-in-logs`）を緩めるのは承認が必要です。
