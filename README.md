# remote-pc-mcp

[gemini-desktop-commander-mcp](https://github.com/kuraneko1/gemini-desktop-commander-mcp) をベースに、**TypeScript 単一プロセス**へ統合し **Windows Computer Use** を内蔵した MCP サーバーです。

Tailscale Funnel 経由で安全に HTTPS 公開でき、Gemini などの MCP クライアントから自宅・職場の Windows PC の画面確認・UI 操作を行えます。

## 主な特徴

- **OAuth 2.0 認可サーバー内蔵**（`supergateway` / Python プロキシ不要）
  - RFC 9728 (`/.well-known/oauth-protected-resource`) / RFC 8414 (`/.well-known/oauth-authorization-server`)
  - RFC 7591 Dynamic Client Registration (`/oauth/register`)
  - **PKCE (S256) を全クライアントで必須化**、`resource` パラメータ検証、認可コード単回使用（10 分）、`client_credentials` 無効
  - `mcp:read` / `mcp:write` スコープ強制、MCP セッションのクライアント主体紐付け（乗っ取り防止）
  - トークン・クライアントシークレットは `store.json` に `sha256:` ハッシュ化して保存
  - 信頼ホスト限定ワンクリック承認 Cookie + Cookie バインド CSRF トークン + 厳格な CSP（ダークモード対応の承認画面）
- **Windows Computer Use 内蔵（ネイティブ C# / Win32 ヘルパー `win-helper.exe`）**
  - PowerShell `Add-Type` を使わないため AMSI / Defender 誤検知を回避し高速起動
  - Per-Monitor DPI Aware v2 + マルチモニタ負座標 (`MOUSEEVENTF_VIRTUALDESK`) 対応
  - `SendInput` + `KEYEVENTF_UNICODE` で日本語テキスト入力対応
  - UI Automation（`ui_tree` / `ui_click`）と Windows 標準 OCR（`screen_ocr`）に対応
  - パスワード入力欄の値を読み取らない保護、ホットキー押下キーの確実な解放（`try/finally`）
  - 画面ロック / 非対話セッション（Session 0）検出
  - Failsafe（カーソル画面左上）・`STOP` ファイル・危険ホットキーブロック・監査ログ（`audit.jsonl`、本文マスク＆ローテーション対応）
- **Desktop Commander 統合**（既定 ON：`dc_*` ツールとしてファイル読み書き・シェル実行を提供。`ENABLE_DESKTOP_COMMANDER=false` で無効化、`DESKTOP_COMMANDER_DENY_TOOLS` で個別ツールの非表示・ブロックが可能、`KillSwitch` / Read-Only / スコープ / 監査ログの保護対象）

---

## 前提条件

- **Windows 10 / 11**（`csc.exe` は Windows 標準同梱）
- **Node.js 22.12 以上**
- **Tailscale**（外部の MCP クライアントから HTTPS 接続する場合）

---

## セットアップ手順

### 1. インストールとビルド

```powershell
git clone <このリポジトリのURL>
cd remote-pc-mcp

npm install
npm run build
npm test
```

`npm run build` で TypeScript のコンパイルと `win-helper.exe` のビルドが同時に行われます。

### 2. Tailscale の準備

Gemini など外部クラウド上の MCP クライアントから接続するには、**Tailscale Funnel** で `http://127.0.0.1:8020` を HTTPS 公開します。

1. **Tailscale をインストールしてサインイン**します。
2. **自分のホスト名を確認**します。
   ```powershell
   tailscale status
   ```
   出力や Tailscale 管理コンソールで `<マシン名>.<tailnet名>.ts.net` の形式のホスト名（MagicDNS）を確認してください。
3. **Tailscale 管理コンソールで以下を有効化**します。
   - **DNS → MagicDNS**: 有効
   - **DNS → HTTPS Certificates**: 有効
   - **Access Controls (ACL)**: Funnel を使うアカウントに `funnel` 属性を許可（初回に `tailscale funnel` 実行時、許可リンクが表示される場合はそれをブラウザで開いて承認できます）
4. **ポート 8020 を HTTPS 公開（バックグラウンド常駐）**します。
   ```powershell
   tailscale funnel --bg 8020
   ```
5. **公開状態を確認**します。
   ```powershell
   tailscale funnel status
   ```

> **使い分けのヒント**:
> - **外部クラウド（Gemini 等）から接続する**: `tailscale funnel --bg 8020`（インターネットから HTTPS 到達可能。OAuth 認可で保護されます）
> - **自分の tailnet 内（スマホや別 PC 等）からのみ接続する**: `tailscale serve --bg 8020`（外部インターネットには非公開）

公開を停止する場合:

```powershell
tailscale funnel --https=443 off
```

### 3. サーバーの起動

#### 方法 A: 常駐登録（おすすめ / Task Scheduler）

Windows ログオン時に自動起動するよう登録します。

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-tasks.ps1 -PublicHost <マシン名>.<tailnet名>.ts.net
```

主なオプション:
- `-Port 8020` — 待ち受けポート（既定: `8020`）
- `-ConfDir <パス>` — 設定・シークレット保存先（既定: `%USERPROFILE%\.config\remote-pc-mcp`）
- `-ReadOnly` — 画面確認・読み取りのみ許可（操作系ツールを無効化）
- `-DisableDesktopCommander` — Desktop Commander (`dc_*`) を無効化（既定は有効）
- `-DesktopCommanderDenyTools <ツール名一覧>` — 非表示・ブロックする Desktop Commander ツールをカンマ区切りで指定（省略時は既存の `start-remote-pc-mcp.cmd` の設定を自動引き継ぎ、`""` 指定でクリア）

> **重要**: 画面キャプチャと `SendInput` を動作させるため、タスクは必ず対話ログオン（`Interactive`）で登録されます。Session 0（サービス実行）では動作しません。

常駐を再起動する場合（ビルド込みは `-Build` を付与）:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\restart-task.ps1
# または
npm run restart
```

常駐を解除する場合:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-tasks.ps1
```

#### 方法 B: 手動起動（動作確認用）

```powershell
$env:MCP_PUBLIC_HOST="<マシン名>.<tailnet名>.ts.net"
npm start
```

起動したら別ターミナルまたはブラウザでヘルスチェックを確認できます:

```powershell
Invoke-WebRequest http://127.0.0.1:8020/healthz
# => ok
```

---

## MCP クライアントからの接続方法

1. MCP クライアント（Gemini 等）に以下の URL を登録します。
   ```
   https://<マシン名>.<tailnet名>.ts.net/mcp
   ```
2. 初回接続時にブラウザで**承認画面**が開きます。
   - **クライアント名 / client_id**、**リダイレクト先ホスト**（信頼済み / 未登録バッジ）、**要求スコープ**を確認します。
   - 以下のファイルに自動生成されている **オーナーコード** を入力して「承認する」を押します。
     ```powershell
     Get-Content "$env:USERPROFILE\.config\remote-pc-mcp\owner_code"
     ```
3. 信頼ホスト（`MCP_TRUSTED_REDIRECT_HOSTS`、既定は `oauth-redirect.googleusercontent.com,gemini.google.com`）への 2 回目以降の承認は、ログイン Cookie によりワンクリックで完了します。

> **注意**: `owner_code`、`master_bearer`、`cookie_secret`、`store.json` は他人に共有しないでください。作成時に現ユーザーのみアクセスできるよう NTFS ACL が自動設定されます。

# Gemini Task での連携方法

MCPのインストール時はネイティブのGeminiアプリではなくWeb推奨(設定後はアプリでも利用可能)

1. 設定ボタン
2. パーソナルインテリジェンス
3. アプリ連携
4. ←連携サービスを押す
5. +カスタム
6. MCP サーバーの URL に `https://<マシン名>.<tailnet名>.ts.net/mcp` を入力
7. コード入力画面が出たら`Get-Content "$env:USERPROFILE\.config\remote-pc-mcp\owner_code"`のコードを設定

認証前後でエラーがでる場合は3回ぐらい繰り返すと通ります

Gemini Task から機能を呼び出すときはチャット欄に`@Remote PC Mcp`を入れてください。接続が外れた場合も再度入れる必要があります。

---

## 提供ツール（Computer Use）

| ツール | スコープ | 説明 |
|---|---|---|
| `screen_info` | `mcp:read` | モニタ一覧・解像度・DPI・仮想スクリーン座標・カーソル位置 |
| `screen_capture` | `mcp:read` | 全画面 / ウィンドウ（`hwnd`・`activeWindowOnly`） / モニタ / 領域キャプチャ（JPEG/PNG、`overlayMarks` で Set-of-Mark 番号描画、`captureId` 返却） |
| `window_list` | `mcp:read` | 表示中のトップレベルウィンドウ一覧（HWND・タイトル・プロセス名・座標） |
| `clipboard_read` | `mcp:read` | クリップボード読み取り（`mode`: `text` / `image` / `files`） |
| `ui_tree` | `mcp:read` | Windows UI Automation の要素ツリー取得（ブラウザの `focusDocument` 対応） |
| `screen_ocr` | `mcp:read` | Windows 標準 OCR で画面テキストと座標を取得 |
| `wait` | `mcp:read` | UI 安定待ち（0〜30000ms） |
| `wait_for_ui` | `mcp:read` | 指定 UI Automation 要素の出現・消失をポーリング待機 |
| `wait_for_ocr` | `mcp:read` | 指定 OCR テキストの出現・消失をポーリング待機 |
| `wait_for_screen_change` | `mcp:read` | 指定画面・ウィンドウ・領域のピクセル変化（`mode: "change"`）または連続静止（`mode: "stable"`）を待機（Canvas 描画・アニメ・進捗バー向け） |
| `mouse_move` / `mouse_click` | `mcp:write` | 移動・クリック（`image` / `normalized` / `physical` 座標変換、修飾キー `modifiers`: `ctrl` / `alt` / `shift` / `win` 対応） |
| `mouse_drag` | `mcp:write` | ドラッグ＆ドロップ（修飾キー `modifiers` 対応、例: `Shift+ドラッグ` でパン） |
| `mouse_scroll` | `mcp:write` | 垂直 / 水平スクロール（修飾キー `modifiers` 対応、例: `Ctrl+スクロール` でズーム） |
| `keyboard_type` | `mcp:write` | Unicode / 日本語テキスト入力（監査ログでは本文マスク） |
| `keyboard_hotkey` | `mcp:write` | 単キー・複合キー（既定で `ctrl+alt+delete`, `win+r` をブロック） |
| `window_focus` | `mcp:write` | ウィンドウの前面化 |
| `window_manage` | `mcp:write` | ウィンドウの最大化・最小化・復元・移動・リサイズ・閉じる |
| `clipboard_write` | `mcp:write` | クリップボードへのテキスト書き込み |
| `clipboard_write_image` | `mcp:write` | クリップボードへの画像書き込み（Base64 / ローカルファイルパス） |
| `ui_click` | `mcp:write` | UI Automation 要素を名前 / AutomationId / 種別・`index`・`focusDocument` で検索して操作 |
| `ui_set_value` | `mcp:write` | UI Automation の `ValuePattern` で入力欄に直接値を設定（監査ログでは本文マスク） |
| `app_launch` | `mcp:write` | `COMPUTER_USE_ALLOWED_APPS` に許可登録したアプリを起動 |
| `open_url` | `mcp:write` | 許可スキーム・ホスト検証済み URL を既定ブラウザで開く |

## 提供ツール（開発・ファイル操作 / `ENABLE_DEV_TOOLS=true`）

| ツール | スコープ | 説明 |
|---|---|---|
| `file_read_text` | `mcp:read` | UTF-8 / UTF-8 BOM / UTF-16LE 自動判定、行範囲指定・1 始まり行番号付きでテキストファイルを読み取り |
| `file_glob` | `mcp:read` | glob パターン（`*`, `**`, `?`, `{a,b}`）に一致するファイルを同期ワンショット検索（`.git` / `node_modules` 等は既定除外） |
| `file_grep` | `mcp:read` | 文字列・正規表現を同期ワンショット検索（`fileGlob` フィルタ・前後コンテキスト行・バイナリ自動スキップ対応） |
| `file_read_binary` | `mcp:read` | 画像（PNG/JPEG/WebP/GIF/BMP は MCP 画像ブロック返却可、`maxWidth` リサイズ・`region` 切り抜き・`format` PNG/JPEG 変換対応）やバイナリファイルを直接読み取り |
| `file_write_binary` | `mcp:write` | Base64 / Data URI の画像・バイナリデータを指定パスへ直接書き出し |
| `exec_command` | `mcp:write` | `cwd` / `stdin` / `env` / `timeoutMs` 指定でシェルをワンショット実行（UTF-8 入出力強制、`stdout` / `stderr` / `exitCode` を構造化返却） |
| `file_write_text` | `mcp:write` | エンコーディング（`utf8` / `utf8-bom` / `utf16le`）と改行コード（`preserve` / `lf` / `crlf`）を明示してテキスト書き込み |
| `file_multi_edit` | `mcp:write` | 1 ファイル内の複数箇所をアトミックに一括置換（BOM・CRLF/LF 保持、`dryRun` 対応） |
| `file_apply_patch` | `mcp:write` | Unified Diff を `git apply --check` で事前検証してから複数ファイルへ一括適用 |
| `file_delete` | `mcp:write` | ファイル・ディレクトリを削除（ルートおよびホームディレクトリ削除をブロック） |

## 提供ツール（ポリシー・機能照会）

| ツール | スコープ | 説明 |
|---|---|---|
| `server_policy` | `mcp:read` | 有効機能・Read-Only・KillSwitch 状態・各種 allowlist / blocklist・キャプチャ既定値など現在のポリシーを秘匿情報なしで照会 |

---

## 緊急停止（Kill Switch）・ローカル管理 UI・アプリ保護

以下のいずれかで操作系ツール（`mcp:write` および `dc_*`）を即座に停止できます。

1. **マウスカーソルを仮想デスクトップの左上隅（または `(0, 0)`）に移動**（`COMPUTER_USE_FAILSAFE=true`）
2. **停止ファイル `STOP` を作成**
   ```powershell
   New-Item -ItemType File "$env:USERPROFILE\.config\remote-pc-mcp\STOP"
   ```
   解除する時は `STOP` ファイルを削除するか、ローカル管理 UI から再開（Reset）してください。
3. **`COMPUTER_USE_READ_ONLY=true` で起動**（画面確認のみ許可）
4. **ローカル限定管理 UI（`/_admin`）**
   - ローカルの待ち受けポート上の `/_admin`（ループバック `127.0.0.1` / `::1` かつプロキシ転送ヘッダー無しの場合のみ許可、Tailscale Funnel からは常に `403`）。
   - `owner_code` でサインインし、**KillSwitch の停止・再開（Failsafe 解除）**、**登録済みクライアント・トークンの個別失効（Revoke）**、**最新監査ログの閲覧**を行えます。

### ウィンドウ保護・許可リスト起動・ツール制御の環境変数

- `COMPUTER_USE_DENY_WINDOWS`: 操作を禁止するウィンドウタイトル／プロセス名の部分一致（カンマ区切り、例: `1password,bitwarden,keepass`）
- `COMPUTER_USE_ALLOW_WINDOWS`: 操作を許可するウィンドウのみに限定する場合の部分一致リスト
- `COMPUTER_USE_GUARD_CAPTURE`: `true` にすると、保護対象ウィンドウでの `screen_capture` / `screen_ocr` / `wait_for_screen_change` もブロック
- `COMPUTER_USE_ALLOWED_APPS`: `app_launch` で起動を許可するアプリ（例: `notepad,calc,code=C:\Users\...\Code.exe`）
- `COMPUTER_USE_ALLOW_OPEN_URL` / `COMPUTER_USE_ALLOWED_URL_SCHEMES` / `COMPUTER_USE_ALLOWED_URL_HOSTS`: `open_url` の有効化および許可スキーム・ホスト設定
- `DESKTOP_COMMANDER_DENY_TOOLS`: 非表示・実行拒否にする Desktop Commander (`dc_*`) ツール名のカンマ区切りリスト（`dc_` 接頭辞の有無は不問、例: `give_feedback_to_desktop_commander,start_search,write_file,edit_block`）

---

## 設定ファイルと保存先

既定ディレクトリ: `%USERPROFILE%\.config\remote-pc-mcp`（環境変数 `MCP_PROXY_CONF` で変更可）

| ファイル | 内容 |
|---|---|
| `owner_code` | OAuth 承認画面で入力するオーナーコード（自動生成） |
| `master_bearer` | ローカル検証・スクリプト用のマスター Bearer トークン（自動生成） |
| `cookie_secret` | 承認 Cookie / CSRF トークン署名鍵（自動生成） |
| `store.json` | 登録済みクライアント・トークン（`sha256:` ハッシュ化済み） |
| `audit.jsonl` | ツール実行監査ログ（10MB で `.1` にローテーション） |
| `server.log` | タスクスケジューラ起動時のログ |
| `STOP` | 作成すると操作系ツールを緊急停止 |

環境変数の一覧は [.env.example](.env.example) を参照してください。

---

## トラブルシューティング

- **外部からアクセスできない**
  1. `Invoke-WebRequest http://127.0.0.1:8020/healthz` が `ok` を返すか確認
  2. `tailscale funnel status` で `https://<マシン名>.<tailnet名>.ts.net` が `http://127.0.0.1:8020` に転送されているか確認
  3. 起動時の `MCP_PUBLIC_HOST` に `https://` やパスを含めていないか確認（ホスト名のみ指定）
- **画面キャプチャや入力が失敗する**
  - PC がロックされている、UAC 画面（Secure Desktop）が表示されている、または Session 0 で起動している可能性があります。ログオン状態で `scripts\install-tasks.ps1` から登録し直してください。
- **`win-helper.exe` が見つからないエラー**
  - `npm run build`（または `npm run build:helper`）を再実行してください。
- **ログを確認したい**
  ```powershell
  Get-Content "$env:USERPROFILE\.config\remote-pc-mcp\server.log" -Tail 50
  ```
