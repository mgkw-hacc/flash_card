# フラッシュカード（VOICEVOX:ずんだもん）

七田式のフラッシュカードのように、カードを高速でめくりながら読み上げる Web アプリです。
音声はあらかじめ VOICEVOX（ずんだもん・あまあま）で生成して `audio/` に入れてあるので、
公開時に VOICEVOX は必要ありません。静的ファイルだけで動きます。

## ローカルで動かす

```bash
cd flashcard
python3 -m http.server 8765
```

ブラウザで http://127.0.0.1:8765/ を開きます（`index.html` を直接開くと、カードデータを読み込めません）。

## 公開

フォルダの中身（`tools/` 以外）を、GitHub Pages や Netlify などの静的ホスティングにそのまま置けば公開できます。

## カードを追加・変更する

1. `data/cards.json` を編集します。
   - `emoji`: 絵文字のカード
   - `color`: 色のカード
   - `shape` + `color`: 図形のカード
   - `reading` を書くと、表示名（`label`）とは別の読み方になります
2. VOICEVOX を起動した状態で、次を実行します。

```bash
python3 tools/generate_audio.py           # 増えた分だけ生成
python3 tools/generate_audio.py --force   # 全部作り直す（声やスピードを変えたとき）
```

オプション：`--speaker`（1 = ずんだもん・あまあま、3 = ノーマル）、`--speed`（既定 1.2）、`--pitch`

## 自作カード

アプリの「じぶんでつくる」から、画像や文字でカードを作れます。作ったカードはブラウザ（IndexedDB）に保存されます。
読み上げは、ずんだもんではなくブラウザの音声合成になります。「かきだし」で JSON に保存すれば、別の端末に移せます。

## クレジット

VOICEVOX の利用規約に従い、画面に「VOICEVOX:ずんだもん」と表示しています。消さないでください。
