# 開発環境

## 必要なもの

| もの | 版 | 用途 |
|---|---|---|
| Node.js | 22（CI と同じ） | テスト、lint、品質スクリプト |
| Chrome / Chromium | 116 以上 | 拡張機能の実行、E2E |
| Git | 任意 | |

拡張機能そのものはビルド不要です。`extension/` を Chrome の「パッケージ化されていない拡張機能を読み込む」で読み込めます。

## 手順

```bash
npm ci                 # devDependencies だけ。拡張本体は npm パッケージを使わない
npm run check          # lint → 単体テスト → 品質レポート
```

## E2E

`npm run e2e` は Chrome の実行ファイルを `CHROME_PATH` で受け取ります（未指定なら Windows の標準の場所）。

```bash
# Linux / CI と同じ Chromium を使う例
npx playwright install chromium
CHROME_PATH="$(node -e "import('playwright').then(p => console.log(p.chromium.executablePath()))")" npm run e2e
```

E2E は言語 `ja`、タイムゾーン `Asia/Tokyo` に固定して起動します（`tests/e2e/helpers.js`）。手元の言語設定に左右されません。

## 同梱ライブラリの更新

`extension/src/third_party/` は `scripts/build-openpgp.mjs`、`build-jsqr.mjs`、`build-psl.mjs` で作ります。
版を上げたら `THIRD_PARTY_NOTICES.md` を直し、`node --test tests/unit/third-party.test.js` で一致を確かめます。
