# 依存の規則

## 層の間の依存

```
content（何も import しない）

popup ─┐
passkey ├─▶ lib ─▶ shared（副作用のないもの）
offscreen┘    │
background ───┘─▶ shared
lib ─▶ third_party（openpgp, jsQR の同梱物）
```

| 層 | import してよい | 理由 |
|---|---|---|
| shared | shared | 全員が使う土台。上の層を知らない |
| lib | lib, shared（`api.js`, `platform.js`, `theme.js`, `locale.js`, `ports.js` を除く）, third_party | 純粋な処理。Node で直接テストできる |
| background | background, lib, shared | 鍵と状態を持つ唯一の層 |
| popup / passkey / offscreen | 自分, lib, shared | ページは background に頼む。鍵の層（`crypto.js`, `record.js`, `schema.js`）は使わない |
| content | なし | manifest で並べて読む classic script。共有はグローバル（`__akari*`）だけ |

検査: `scripts/quality/architecture.mjs`（`layer-imports`, `domain-pure`, `key-access`, `no-cycles`）。

## 外部の依存

- **拡張本体の実行時依存は 0**。必要なものは `extension/src/third_party/` に同梱し、出どころと版を
  `THIRD_PARTY_NOTICES.md` に書く。同梱物は `scripts/build-*.mjs` で作り、`tests/unit/third-party.test.js` が
  `node_modules` の同じ版から作ったものとバイト単位で一致することを確かめる。
- **開発用の依存**（`devDependencies`）は テスト・lint・型検査のためだけ。ESLint・espree・globals・`@types/chrome` は
  版を固定している（自動更新で規則が変わらないように）。
- 新しい依存を足すときは、(1) 標準 API や既存コードでできない理由、(2) 保守状況とライセンス、(3) 供給網のリスクを
  コミットか ADR に書く。実行時依存を足すのは承認が必要です。
- `npm audit`（CI の `audit` ジョブ）で既知の脆弱性を検査する。

## Akari Desktop からの依存

Desktop → Akari の依存は `api/public-api.json` に列挙したものだけ（API-CONTRACTS.md）。
Akari → Desktop の依存はありません（Akari は Desktop を知らない。違いは `shared/platform.js` の注入で吸収する）。
