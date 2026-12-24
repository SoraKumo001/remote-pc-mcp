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
- **汎用ジョブランナー（`JobRunner`、既定: `JOB_BACKENDS` が 1 件以上設定されている場合に自動有効、`ENABLE_JOB_RUNNER` で明示切替可）**
  - `comfyui` / `cli` / `http` の複数バックエンドを統一ツール（`job_*`）で制御
  - `realpath` ベースのパス境界チェック、URL スキーム／ホスト許可リスト・リンクローカル（`169.254.169.254`）SSRF 遮断、`KillSwitch` / Read-Only / ペイロードハッシュ監査ログ、`jobs_history.json` による履歴永続化とプロセスツリー終了に対応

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
- `-EnableJobRunner <true|false>` — `ENABLE_JOB_RUNNER` を明示設定（省略時は既存の `start-remote-pc-mcp.cmd` または環境変数を自動引き継ぎ、`""` 指定でクリアし自動判定へ戻す）
- `-JobBackends <ID一覧>` — `JOB_BACKENDS` をカンマ区切りで指定（省略時は既存設定・環境変数を自動引き継ぎ、`""` 指定で `JOB_BACKENDS` と `JOB_BACKEND_*` をクリア）
- `-JobEnv @("KEY=VALUE", ...)` — `ENABLE_JOB_RUNNER` / `JOB_RUNNER_*` / `JOB_BACKENDS` / `JOB_BACKEND_*` を個別に追加・上書き（`KEY=` 指定で該当キーのみ削除。既存 `start-remote-pc-mcp.cmd` の未指定キーは自動保持）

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

## 提供ツール（汎用ジョブ実行 / `JOB_BACKENDS` 設定時または `ENABLE_JOB_RUNNER=true`）

| ツール | スコープ | 説明 |
|---|---|---|
| `job_policy` | `mcp:read` | 有効状態・Read-Only・同時実行上限・アーティファクト上限・許可拡張子・TTL 自動クリーンアップ設定（`retention`）・登録バックエンド一覧を秘匿情報なしで照会 |
| `job_status` | `mcp:read` | 指定バックエンド（`backendId`）の稼働・キュー状態、追跡中 `jobId` の詳細、または追跡中ジョブ一覧（`includeJobs=true` / `state` / `limit`）を取得 |
| `job_workflows` | `mcp:read` | 許可済み `workflowDirs` 配下のワークフロー JSON 一覧と形式判定（`comfy_api` / `comfy_ui` / `json` / `invalid`）を取得（`apiOnly=true` で実行可能 API 形式のみ抽出） |
| `job_submit` | `mcp:write` | 許可バックエンド（`comfyui` / `cli` / `http`）へジョブを投入し `jobId` を返却（`workflowPath` / `prompt` / `seed` / `inputImage` / `inputImages` / `paramsJson` / `args` / `outputDir`） |
| `job_wait_fetch` | `mcp:write` | 投入済みジョブの完了をポーリング待機（既定 `timeoutMs=45000` ms）し、許可拡張子・サイズ上限内の成果物を保存・返却。未完了時は `running` を返すため再呼び出しで分割ポーリング可能 |
| `job_cleanup` | `mcp:write` | 実行中ジョブのキャンセル（CLI 子プロセスツリー終了・ComfyUI キュー削除 / `/interrupt` 中断・HTTP `DELETE /jobs/:id` / `POST /jobs/:id/cancel` 含む）および完了済みジョブレコードの整理。`deleteArtifacts=true` 指定時は削除対象ジョブの `outputDir`（`outputRoots` 配下の厳密なサブディレクトリかつ他ジョブ非共有のものに限定）も再帰削除。`olderThanHours`（指定時間以前の完了ジョブのみ対象・実行中ジョブ保護）および `dryRun=true`（削除せず対象と解放見込み容量をプレビュー）にも対応 |

## 提供ツール（ポリシー・機能照会）

| ツール | スコープ | 説明 |
|---|---|---|
| `server_policy` | `mcp:read` | 有効機能・Read-Only・KillSwitch 状態・各種 allowlist / blocklist・`jobRunner` 設定・キャプチャ既定値など現在のポリシーを秘匿情報なしで照会 |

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
   - `owner_code` でサインインし、**KillSwitch の停止・再開（Failsafe 解除）**、**JobRunner の実行中ジョブ一覧・ジョブ履歴の閲覧・個別停止 / 全停止 / 完了済み履歴の整理・TTL スイープ（Dry-Run / 即時実行: `POST /_admin/api/jobs/sweep`）**、**登録済みクライアント・トークンの個別失効（Revoke）**、**最新監査ログの閲覧**を行えます。
   - **KillSwitch と JobRunner の連動**: `/_admin` からの緊急停止、マウス左上フェイルセーフ、`STOP` ファイル作成のいずれかで KillSwitch が発動すると、実行中・待機中のジョブ（CLI 子プロセスツリー・ComfyUI キュー / `/interrupt`・HTTP `DELETE /jobs/:id` / `POST /jobs/:id/cancel`）を自動キャンセルし、履歴へ `cancelled` として記録します。

### ウィンドウ保護・許可リスト起動・ツール制御の環境変数

- `COMPUTER_USE_DENY_WINDOWS`: 操作を禁止するウィンドウタイトル／プロセス名の部分一致（カンマ区切り、例: `1password,bitwarden,keepass`）
- `COMPUTER_USE_ALLOW_WINDOWS`: 操作を許可するウィンドウのみに限定する場合の部分一致リスト
- `COMPUTER_USE_GUARD_CAPTURE`: `true` にすると、保護対象ウィンドウでの `screen_capture` / `screen_ocr` / `wait_for_screen_change` もブロック
- `COMPUTER_USE_ALLOWED_APPS`: `app_launch` で起動を許可するアプリ（例: `notepad,calc,code=C:\Users\...\Code.exe`）
- `COMPUTER_USE_ALLOW_OPEN_URL` / `COMPUTER_USE_ALLOWED_URL_SCHEMES` / `COMPUTER_USE_ALLOWED_URL_HOSTS`: `open_url` の有効化および許可スキーム・ホスト設定
- `DESKTOP_COMMANDER_DENY_TOOLS`: 非表示・実行拒否にする Desktop Commander (`dc_*`) ツール名のカンマ区切りリスト（`dc_` 接頭辞の有無は不問、例: `give_feedback_to_desktop_commander,start_search,write_file,edit_block`）

### 汎用ジョブランナー（JobRunner）の環境変数

#### グローバル設定（`JOB_RUNNER_*`）

| 環境変数 | 既定値 | 説明 |
|---|---|---|
| `ENABLE_JOB_RUNNER` | 自動（`JOB_BACKENDS` が 1 件以上で `true`） | `job_*` ツール群の有効／無効を明示切替（未指定時は有効な `JOB_BACKENDS` 定義が 1 件以上あれば自動有効） |
| `JOB_RUNNER_READ_ONLY` | `false` | `true` にすると全バックエンドで `job_submit` / `job_cleanup` を拒否 |
| `JOB_RUNNER_MAX_CONCURRENT` | `2` | 同時実行ジョブ上限（`1`〜`16` にクランプ） |
| `JOB_RUNNER_MAX_ARTIFACT_BYTES` | `67108864` | 取得アーティファクト単体の最大バイト数（既定 64MB、最小 1024） |
| `JOB_RUNNER_ARTIFACT_EXTS` | `.png,.jpg,.jpeg,.webp,.json,.html` | 取得・収集を許可する成果物の拡張子（カンマ区切り） |
| `JOB_RUNNER_AUDIT_PAYLOAD` | `false` | `false` の場合、`prompt` 等を監査ログ上で文字数と `sha256` 先頭 12 桁へマスク |
| `JOB_RUNNER_ARTIFACT_TTL_HOURS` | `0` | 完了ジョブ履歴・成果物ディレクトリの自動ローテーション保持時間（時間）。`0` で自動削除無効（例: `168` で 7 日） |
| `JOB_RUNNER_CLEANUP_INTERVAL_MINUTES` | `60` | TTL 自動スイープの実行間隔（分、下限 `5` 分。有効な TTL 設定時のみタイマー稼働） |
| `JOB_RUNNER_CLEANUP_ON_STARTUP` | `false` | `true` にすると起動時に初回 TTL スイープを実行 |
| `JOB_RUNNER_CLEANUP_SWEEP_ORPHANS` | `false` | `true` にすると履歴外の孤立ディレクトリも mtime 基準で回収（通常ディレクトリかつ接頭辞一致・非シンボリックリンクのみ対象） |
| `JOB_RUNNER_CLEANUP_ORPHAN_PREFIX` | `job_` | 孤立掃引の対象とする `outputRoots` 直下ディレクトリ名の接頭辞（空文字指定は無視され既定値 `job_` を使用） |
| `JOB_RUNNER_CLEANUP_KEEP_LATEST` | `0` | バックエンド単位で新しい完了ジョブを最低何件保護するか（TTL 超過でも残す件数） |
| `JOB_BACKENDS` | `""` | 登録するバックエンド ID のカンマ区切り一覧（例: `comfy_local,illugen_cli`） |

#### バックエンド別設定（`JOB_BACKEND_<ID>_*`）

`<ID>` は `JOB_BACKENDS` に指定した ID を大文字化し、英数字以外を `_` に置換した名前です（例: `comfy_local` → `COMFY_LOCAL`）。

| 環境変数 | 既定値 | 説明 |
|---|---|---|
| `JOB_BACKEND_<ID>_KIND` | *必須* | アダプタ種別（`comfyui` / `cli` / `http`） |
| `JOB_BACKEND_<ID>_ENABLED` | `true` | バックエンド単位の有効／無効 |
| `JOB_BACKEND_<ID>_READ_ONLY` | `false` | `true` にすると該当バックエンドへの `job_submit` を拒否 |
| `JOB_BACKEND_<ID>_URL` | `""` | `comfyui` / `http` バックエンドの接続先ベース URL |
| `JOB_BACKEND_<ID>_ALLOWED_HOSTS` | `127.0.0.1,localhost` | 接続を許可するホスト名のカンマ区切り一覧（SSRF 対策） |
| `JOB_BACKEND_<ID>_ALLOWED_SCHEMES` | `http,https` | 接続を許可する URL スキームのカンマ区切り一覧 |
| `JOB_BACKEND_<ID>_CMD` | `""` | `cli` バックエンドで実行する実行ファイルのパス（`shell: false` で実行） |
| `JOB_BACKEND_<ID>_ARGS_PREFIX` | `""` | `cli` 実行時に先頭固定で付与する引数（カンマ区切り） |
| `JOB_BACKEND_<ID>_WORKFLOW_DIRS` | `""` | `workflowPath` に指定を許可するルートディレクトリ一覧（カンマ区切り） |
| `JOB_BACKEND_<ID>_OUTPUT_ROOTS` | `<MCP_PROXY_CONF>/jobs` | `outputDir` に指定を許可するルートディレクトリ一覧（カンマ区切り） |
| `JOB_BACKEND_<ID>_INPUT_ROOTS` | `""` | ComfyUI `inputImage` / `inputImages` でアップロードを許可する追加ローカル入力ルート一覧（カンマ区切り。未指定でも該当バックエンドの `OUTPUT_ROOTS` 配下は自動許可） |
| `JOB_BACKEND_<ID>_AUTH_HEADER` | `Authorization` | `http` バックエンドへ送る認証ヘッダー名（`Authorization` の場合はトークンにスペースが無ければ自動で `Bearer <token>` 付与、`X-API-Key` 等はトークンをそのまま送信） |
| `JOB_BACKEND_<ID>_AUTH_TOKEN` | `""` | `http` バックエンド認証用トークン / API キー（同一オリジンのみに付与し、クロスオリジンリダイレクト時は自動除去、`job_policy` には非公開） |
| `JOB_BACKEND_<ID>_AUTH_TOKEN_FILE` | `""` | `AUTH_TOKEN` 未指定時にトークンを読み込むローカルファイルパス（シークレットを環境変数に直書きしたくない場合に使用） |
| `JOB_BACKEND_<ID>_TIMEOUT_MS` | `180000` | ジョブ実行タイムアウト（ミリ秒、最小 `1000`） |
| `JOB_BACKEND_<ID>_ARTIFACT_TTL_HOURS` | *未設定* | バックエンド個別の TTL 保持時間（時間）上書き。未設定時はグローバル `JOB_RUNNER_ARTIFACT_TTL_HOURS` を継承、`0` で該当バックエンドのみ自動削除対象外 |

設定例（PowerShell、`JOB_BACKENDS` を設定すれば `ENABLE_JOB_RUNNER` 未指定でも自動有効になります）:

```powershell
# 必要に応じて明示的に ON/OFF 可能（未指定時は JOB_BACKENDS が 1 件以上で自動 ON）
# $env:ENABLE_JOB_RUNNER = "true"
$env:JOB_BACKENDS = "comfy_local,illugen_cli"

# ComfyUI バックエンド例
$env:JOB_BACKEND_COMFY_LOCAL_KIND = "comfyui"
$env:JOB_BACKEND_COMFY_LOCAL_URL = "http://127.0.0.1:<COMFY_PORT>"
$env:JOB_BACKEND_COMFY_LOCAL_ALLOWED_HOSTS = "127.0.0.1,localhost"
$env:JOB_BACKEND_COMFY_LOCAL_WORKFLOW_DIRS = "C:\work\workflows"
$env:JOB_BACKEND_COMFY_LOCAL_OUTPUT_ROOTS = "C:\work\outputs\comfy"

# ローカル CLI バックエンド例
$env:JOB_BACKEND_ILLUGEN_CLI_KIND = "cli"
$env:JOB_BACKEND_ILLUGEN_CLI_CMD = "C:\prog\apps\illustration-creator\csharp\src\IllustrationCreator.Cli\bin\Release\net10.0\illugen-cs.exe"
$env:JOB_BACKEND_ILLUGEN_CLI_ARGS_PREFIX = "benchmark"
$env:JOB_BACKEND_ILLUGEN_CLI_OUTPUT_ROOTS = "C:\work\outputs\bench"
```

#### ComfyUI バックエンドの運用ポイント

- **ワークフローは API 形式（`File -> Export (API)`）が必須**
  - `workflowPath` に指定する JSON は ComfyUI の **API 形式**（各ノード ID をキーに `class_type` と `inputs` を持つオブジェクト）である必要があります。
  - 通常の保存で出力される UI 形式 JSON（トップレベルに `nodes` 配列を持つ形式）は `/prompt` 送信前に検証エラーで拒否されます。ComfyUI のメニューから `File -> Export (API)` で書き出した JSON を `WORKFLOW_DIRS` 配下に配置してください。利用可能なワークフローは `job_workflows(backendId="comfy_local", apiOnly=true)` で一覧取得できます。
- **`prompt` / `seed` / `inputImage(s)` / `paramsJson` の使い分け**
  - **`prompt`**: `CLIPTextEncode`（`inputs.text`、ポジティブ側のみ。`negative` 入力のみにリンクされたノードや `_meta.title` に `negative` / `neg` を含むノードは保護）および `TextEncodeQwenImage21`（`inputs.prompt` のみ。`negative_prompt` は保護）を自動上書きします。入力が別ノードへリンクされている場合は、`ComfySwitchNode`（有効分岐側）・`PreviewAny`・`StringConcatenate`（トリガートークン側の `string_a` を保持し `string_b` 側を優先）・`DeepTranslatorTextNode`・`PrimitiveString*` を上流へ安全に辿って末端の文字列を更新します。
  - **`seed`**: リンク（配列）になっていない `inputs.seed` / `inputs.noise_seed` を整数値で上書きします。
  - **`inputImage` / `inputImages`**: ローカル画像ファイル（該当バックエンドの `INPUT_ROOTS` または `OUTPUT_ROOTS` 配下、許可画像拡張子・`JOB_RUNNER_MAX_ARTIFACT_BYTES` 以内）を ComfyUI の `POST /upload/image`（`subfolder="remote_pc_mcp"`）へ自動アップロードし、ワークフローの `LoadImage` ノードへバインドします。単一画像なら `inputImage`（未リンクの `LoadImage` へ自動割り当て）、複数画像なら `inputImages: { "<nodeId>": "<localPath>" }` でノード ID 指定できます（T2I 生成出力をそのまま編集ワークフローへ渡す連結運用が可能）。
  - **`paramsJson`**: `{"<nodeId>": {"<inputKey>": <value>}}` 形式の JSON 文字列で、任意ノードの入力をマージ上書きできます。適用順は `prompt` → `seed` → `inputImage(s)` → `paramsJson`（後勝ち）です。ネガティブプロンプトの変更、上記以外のカスタムテキストノード、ステップ数・解像度・LoRA 強度などの調整には `paramsJson` を使用してください。
    ```json
    {
      "6": { "text": "1girl, solo, sunset sky" },
      "7": { "text": "lowres, blurry" },
      "3": { "steps": 24, "cfg": 5.5 }
    }
    ```
- **`job_wait_fetch` の 45 秒分割ポーリング運用**
  - MCP クライアント側の一般的なリクエストタイムアウト（約 60 秒）を回避するため、`job_wait_fetch` の既定 `timeoutMs` は `45000` ms に設定されています。
  - 初回モデルロード込みの生成など 45 秒を超える長時間ジョブでは、`timeoutMs` 経過時点でエラーにせず現在の `running` 状態を返却します。未完了の場合は同じ `jobId` で `job_wait_fetch` を再呼び出しして完了まで分割ポーリングしてください。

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
| `jobs_history.json` | 汎用ジョブランナーの直近 200 件のジョブ実行履歴（起動時に復元） |
| `server.log` | タスクスケジューラ起動時のログ |
| `STOP` | 作成すると操作系ツールを緊急停止 |

環境変数の一覧は [.env.example](.env.example) を参照してください。起動時にカレントディレクトリまたはリポジトリ直下に `.env` が存在する場合は自動で読み込まれます（既にシェルや `start-remote-pc-mcp.cmd` で設定されている環境変数が優先され、上書きされません。別パスを指定する場合は `MCP_ENV_FILE` を設定してください）。AI エージェント向けの手順書は [AGENTS.md](AGENTS.md) を参照してください。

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
