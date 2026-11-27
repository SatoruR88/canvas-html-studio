# Canvas HTML Studio

端末内のWebサイト（HTML・CSS・Markdown）を、画面上で直接編集して元のフォルダーへ保存する一人用のWindowsアプリです。

> **注意:** v0.2.0 は Rust（Tauri 2）＋素のHTML/CSS/JSで作り直した版で、ビルドは Windows 向けクロスコンパイルで警告なしに通っていますが、まだ実機で動作確認していません。

## 使い方

1. 左のメニューの「フォルダーを開く」（Ctrl+O）でサイトのフォルダーを選びます。
2. キャンバス上の要素をクリックで選択し、右側で文字・余白・レイアウト・外観・画像を調整します。ダブルクリック（または Enter / F2）で文字を直接編集できます。
3. 「参照チェック」でリンク・画像の参照切れを確認し、既存のファイルへ付け替えられます。
4. Ctrl+S で変更したファイルだけを元のフォルダーへ保存します。上書き前の内容は `.canvas-html-studio/backups` に残り、「バックアップ」から戻せます。

HTMLのないフォルダーで Markdown を見つけると、HTMLページへの変換を提案します（元の `.md` はそのまま残ります）。

## ビルド

必要なもの:

- Rust（stable）
- Microsoft Edge WebView2 ランタイム（Windows 10/11 には通常インストール済み）

```sh
cd src-tauri
cargo build --release
```

実行ファイルは `src-tauri/target/release/canvas-html-studio.exe` にできます。Node.js や npm は使いません（フロントエンドは `ui/` の静的ファイルをそのまま埋め込みます）。

インストーラー（NSIS）が必要な場合だけ、任意で `cargo install tauri-cli` を入れて `cargo tauri build` を実行してください。

## 構成

- `src-tauri/src/main.rs` — Tauriの起動、コマンド、`canvas://` プロトコル（開いたフォルダー内のファイルだけを配信）
- `src-tauri/src/files.rs` — フォルダーの読み込み、バックアップ付き保存、復元、素材の取り込み
- `ui/` — 画面（`index.html`、`app.css`、`js/*.js` のESモジュール、`icons/`）

## ライセンス

MIT License（`LICENSE.txt`）
