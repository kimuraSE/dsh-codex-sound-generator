# dsh-codex-sound-generator

DeepSeek Harness（DSH）のチャットで、効果音・歌なしの音楽・読み上げを作るプラグインです。できた音はチャット内で再生でき、WAV ファイルとしても残ります。

自分の Codex CLI に入っている Sound プラグインを `codex app-server` 経由で直接呼び出します。API キーは不要で、ChatGPT の利用枠を使います。

*English: a DSH plugin that generates sound effects, instrumental music and speech through the Sound plugin of your own Codex CLI, plays them in chat and saves WAV files.*

## 必要なもの

- DeepSeek Harness `0.3.0-rc.4` 以降の 0.3 系
- Codex CLI（ChatGPT でログイン済み。`codex login`）
- Codex の Sound プラグイン（Codex の `/plugins` から導入）
- MP3 も作る場合だけ `ffmpeg`

## インストール

```sh
git clone https://github.com/kimuraSE/dsh-codex-sound-generator.git
dsh plugin --profile web add /absolute/path/to/dsh-codex-sound-generator
```

DSH の **Plugins** 画面から、ローカルフォルダとして追加することもできます。

## 使い方

チャットでそのまま頼みます。

- 「屋根に当たる雨の音を10秒作って」
- 「落ち着いたピアノの BGM を60秒。`assets/bgm.wav` に保存して」
- 「さっきの雨の音の続きを20秒作って」
- 「この文章を日本語で読み上げて」
- 「MP3 でも欲しい」

保存先を指定しなければ、作業フォルダの `generated/audio/` に保存します。同じ名前のファイルは上書きせず、末尾に番号を付けます。

### 読み上げの声

用意されている声の見本は英語だけです。日本語などでは、最初に声を1つ作ります。声の説明と見本文を確認し、了承したときだけ保存します。声は自分の ChatGPT ワークスペースに非公開で保存され、次回から使い回せます。あとで削除できる保証はありません。

### ツール

| ツール | 内容 |
|---|---|
| `codex_sound_generate` | 音声を1つ作る、または続きを作る |
| `codex_sound_clips` | 作った音声の再表示、生成中だった音声の受け取り、履歴の確認 |
| `codex_sound_voices` | 声を探す、試聴する、作る |

## 設定

| 項目 | 初期値 | 内容 |
|---|---|---|
| `codexPath` | 空欄 | `codex` の場所。空欄なら自動で探す |
| `ffmpegPath` | 空欄 | `ffmpeg` の場所。空欄なら自動で探す |
| `waitSeconds` | 180 | チャットで完成を待つ秒数。超えたら「生成中」と返し、あとから受け取れる |

## 制限と注意

- 1回の長さは最大180秒です。続きを作るときは、元の音との合計が180秒までです。
- 歌、実在の人の声の複製、特定アーティスト風の音は作れません。
- 生成するたびに ChatGPT の利用枠を使います。結果が不明なときも、自動では作り直しません。
- 音の説明とセリフは OpenAI に送信され、Sound の非公開の履歴に残ることがあります。
- 続きを作るためのデータと記録は `~/.dsh/codex-sound/` に置きます。`.dat` は公開しないでください。
- `codex app-server` は実験的な機能です。Codex の更新で動かなくなる可能性があります。
- 実際の生成を確認した環境は macOS（Apple Silicon）だけです。Linux と Windows は自動テストのみです。

## 開発

```sh
npm install
npm test
```

テストは偽の app-server を使うため、利用枠を消費しません。

## ライセンス

MIT。OpenAI の公式プラグインではありません。
