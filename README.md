# remote-pc-mcp

[gemini-desktop-commander-mcp](https://github.com/kuraneko1/gemini-desktop-commander-mcp) をベースに、**TypeScript 単一プロセス**へ統合し **Windows Computer Use** を内蔵した MCP サーバーです。

- **OAuth 2.0 認可サーバー内蔵**（`supergateway` / Python プロキシ不要）
  - RFC 9728 (`/.well-known/oauth-protected-resource`) / RFC 8414 (`/.well-known/oauth-authorization-server`)
  - RFC 7591 Dynamic Client Registration (`/oauth/register`)
  - PKCE S256 必須、認可コード単回使用（10分）、`client_credentials` 無効
  - 長寿命アクセストークン（30日）・非ローテーションリフレッシュトークン（環境変数で変更可）
  - 信頼ホスト限定ワンクリック承認 Cookie + Cookie バインド CSRF トークン + CSP
- **Windows Computer Use 内蔵（ネイティブ C# / Win32 ヘルパー `win-helper.exe`）**
  - PowerShell `Add-Type` を使わないため AMSI / Defender 誤検知を回避し高速起動
  - Per-Monitor DPI Aware v2 + マルチモニタ負座標 (`MOUSEEVENTF_VIRTUALDESK`) 対応
  - `SendInput` + `KEYEVENTF_UNICODE` で日本語テキスト入力対応
  - ホットキー押下キーを `try/finally` で確実に解放（修飾キー押しっぱなし防止）
  - 画面ロック / 非対話セッション（Session 0）検出
  - Failsafe（カーソル左上 `(0,0)`）・`STOP` ファイルによる Kill Switch・危険ホットキーブロック・監査ログ（テキスト本文マスク）
- **Desktop Commander 任意統合**（既定 OFF: `ENABLE_DESKTOP_COMMANDER=true` で `dc_*` ツールとして合成）

## クイックスタート (Windows)

前提: Node.js 22.12+（`csc.exe` は Windows 標準同梱）

```powershell
# 1. 依存インストール & ビルド（TypeScript + win-helper.exe）
npm install
npm run build

# 2. テスト実行
npm test

# 3. 起動（ローカル確認）
$env:MCP_PUBLIC_HOST="<マシン名>.<tailnet名>.ts.net"
npm start
```

### 常駐登録（Task Scheduler / Interactive ログオン限定）

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-tasks.ps1 -PublicHost <マシン名>.<tailnet名>.ts.net
tailscale funnel --bg 8020
```

> **重要**: 画面キャプチャと `SendInput` を動作させるため、タスクは必ず対話ログオン（`Interactive`）で登録されます。Session 0 では動作しません。

解除:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-tasks.ps1
```

## 提供ツール（Computer Use）

| ツール | 説明 |
|---|---|
| `screen_info` | モニタ一覧・解像度・DPI・仮想スクリーン座標・カーソル位置 |
| `screen_capture` | 全画面 / モニタ / 領域キャプチャ（JPEG/PNG、リサイズ、`captureId` 返却） |
| `mouse_move` / `mouse_click` | 移動・クリック（`image` / `normalized` / `physical` 座標変換対応） |
| `mouse_drag` | ドラッグ＆ドロップ |
| `mouse_scroll` | 垂直 / 水平スクロール |
| `keyboard_type` | Unicode / 日本語テキスト入力（監査ログでは本文マスク） |
| `keyboard_hotkey` | 単キー・複合キー（既定で `ctrl+alt+delete`, `win+r` をブロック） |
| `window_list` / `window_focus` | ウィンドウ一覧取得・前面化 |
| `clipboard_read` / `clipboard_write` | クリップボード読み書き |
| `wait` | UI 安定待ち（0〜30000ms） |

## 緊急停止（Kill Switch）

以下のいずれかで Computer Use の操作系ツールを即座に停止できます：
1. マウスカーソルを画面左上 `(0, 0)` に移動（`COMPUTER_USE_FAILSAFE=true`）
2. 設定ディレクトリ（既定 `~/.config/remote-pc-mcp/STOP`）に空ファイルを作成
3. `COMPUTER_USE_READ_ONLY=true` で起動（画面確認のみ許可）

## 設定

[.env.example](.env.example) を参照してください。
