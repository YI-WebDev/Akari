# 貢献の手引き（CONTRIBUTING）

Akari への変更を歓迎します。人でも AI エージェントでも、手順は [AGENTS.md](AGENTS.md) の 12 ステップです。

## 始める前に

- 脆弱性は Issue に書かず、[SECURITY.md](SECURITY.md) の方法で報告してください。
- 大きな変更・保存形式・暗号・公開 API（`api/public-api.json`）に関わる変更は、先に Issue で相談してください（AGENTS.md §3）。

## 開発環境

[docs/development/SETUP.md](docs/development/SETUP.md) を見てください。要約:

```bash
npm ci
npm run check
```

## プルリクエストの条件

1. `npm run check` が通る（lint、単体テスト、品質レポート）。CI の全ジョブ（static, unit, e2e, audit）が通る。
2. 不具合の修正には、修正前に失敗する回帰テストが付いている。
3. 品質レポートの数値が悪化していない。基準値（`quality/*.json`）を変えた場合は理由がコミットに書いてある。
4. 規則の例外を足した場合は、理由・範囲・解消条件が書いてある（docs/quality/TECHNICAL-DEBT.md）。
5. 振る舞い・規則・公開 API が変わった場合は、同じプルリクエストで docs を直している。
6. Akari Desktop への影響を書いている（無ければ「なし」）。

## コミット

- 1 コミット 1 目的。整形だけの変更は機能の変更と分ける。
- メッセージの 1 行目は英語の命令形（既存の履歴に合わせる）。本文に「なぜ」を書く。

## 参照

- 設計: [docs/architecture/](docs/architecture/ARCHITECTURE.md)
- テスト: [docs/development/TESTING.md](docs/development/TESTING.md)
- 書き方: [docs/development/CODING-STANDARDS.md](docs/development/CODING-STANDARDS.md)
- 品質ゲート: [docs/quality/QUALITY-GATES.md](docs/quality/QUALITY-GATES.md)
