# コーディング規約

機械で検査するものは ESLint（`eslint.config.js`）、`architecture.mjs`、`metrics.mjs`、`format.mjs`、`typecheck.mjs` が正本です。
ここには、機械で検査しきれない方針を書きます。

## 全般

- 素の ES Modules。ビルド工程・トランスパイラーを足さない。content script は classic script。
- 依存を足さない。標準 API と既存の部品（`lib/vault/common.js` の検証、`shared/bytes.js` など）を使う。
- 関数は 80 行・循環的複雑度 15・入れ子 4 を目安にする（超えるとメトリクスに載り、悪化は CI が落とす）。
- 書式: 2 スペース、LF、行末空白なし。整形ツールは使わない（ADR 0006）。周りのコードに合わせる。

## エラー

- 呼び出し元が区別する失敗は `AkariError(ERR.X, message, details?)` で投げる。コードは `shared/messages.js` の `ERR` だけ。
- `catch` で無視するときは、ブロックの中に理由をコメントで書く。後片付けの失敗は `console.warn('[akari] ...', e?.message)` で残す。
- エラーメッセージ・ログに鍵・パスワード・項目の中身を入れない。

## 型

- `tsconfig.json` の checkJs で検査する。境界（メッセージ、保存データ、公開 API）の型は `shared/types.d.ts`。
- `any` や `/** @type {X} */ (value)` のキャストで型エラーを隠さない。値を検査する型ガード（`isObject`, `isInt` など）を使う。
- コア層（shared, lib, background）は 0 件を保つ。UI 層の既存のエラーはファイルごとに数を増やさない（D-TYPE-1）。

## DOM

- `innerHTML` 等は使わない。`popup/views/dom.js` の `h()` で組み立てる。
- `popup/state.js` は DOM と表示に触れない。表示は `views/`、操作は `controllers/`。

## コメント

- 「なぜ」を書く。セキュリティ上の理由がある箇所は不変条件の ID（`SECURITY-INVARIANTS.md S-3` など）を書く。
- 例外・負債には負債 ID（`D-ARCH-1` など）を書く。
