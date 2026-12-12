# 改善の計画

負債 ID は TECHNICAL-DEBT.md を参照。上から順に、安全で効果の大きいものです。

| 順 | 内容 | 負債 | 承認 |
|---|---|---|---|
| 1 | GitHub のブランチ保護（Rulesets）を適用する（QUALITY-GATES.md の手順） | — | 所有者の操作 |
| 2 | 2c83862 より前の履歴に残るテスト用鍵の扱いを決める | D-HIST-1 | 必要（履歴の書き換え） |
| 3 | Desktop の `vendor/akari` を、この作業が main に入った後のコミットに固定し直す | D-DESK-3 | 不要 |
| 4 | Actions を SHA に固定し、Dependabot で更新する | D-CI-1 | 不要 |
| 5 | E2E のカバレッジを集める | D-COV-1 | 不要 |
| 6 | Desktop の `keep.bin` 失効を再起動後も保つ | D-DESK-1 | 必要（セキュリティモデルの変更） |
| 7 | ロックの通知を port にし、popup の例外を消す | D-ARCH-1 | 不要 |
| 8 | UI 層の型エラーを画面ごとに 0 にする | D-TYPE-1 | 不要 |
| 9 | `content/autofill.js` など複雑な関数を、テストを足しながら分ける | D-METRIC-1 | 不要 |
| 10 | CRLF の 2 ファイルを LF にする | D-FMT-1 | 不要 |
