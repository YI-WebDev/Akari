# 0007 Desktop 向けの公開 API を明文化する

- 状態: 採用（2026-12）
- 根拠となるコード: `api/public-api.json`, `tests/unit/public-api.test.js`, `Akari-Desktop/tests/unit/akari-contract.test.mjs`

## 背景
Desktop は Akari の内部モジュールを直接 import し、content script のグローバルを呼んでいた。どれが約束なのか決まっておらず、Akari 側の改名で Desktop が壊れても Akari のテストは通っていた。

## 決定
- Desktop が使うものを `api/public-api.json` に列挙する（version 1）。モジュールと名前、副作用のある import、提供・利用するグローバル、menuView の引数、保存キー、ストレージ API、エラーの詳細。
- Akari 側で、列挙したものが存在することをテストする。Desktop 側で、列挙外を使っていないことをテストする（両側の契約テスト）。
- エラーの詳細は `details` に移し（`details.newer`）、Desktop が使っていた `e.newer` は互換のために残す。

## 変更の規則
追加は互換。削除・改名・意味の変更は破壊的で、`version` を上げ、Desktop を先に移す計画を書き、承認を得る（API-CONTRACTS.md）。

## 結果
- 公開 API の外は自由に変えられる。内部を変えたときに Desktop への影響が CI で分かる。
