# AI Setup Guide - remote-pc-mcp

This document is for coding agents and AI assistants (Gemini, Claude Code, Codex, Copilot, etc.) to install, configure, build, verify, and operate **remote-pc-mcp** on Windows.

## 1. Ground Rules & Constraints

- **Platform**: Windows 10 / 11 (`csc.exe` is used by `npm run build:helper`).
- **Node.js**: `>= 22.12.0`.
- **Interactive Logon Required**: Scheduled task `RemotePcMcp` MUST run in an Interactive logon session (NOT Session 0) so Win32 capture and `SendInput` work.
- **Stop Existing Server Before `npm run build`**: Running `node dist/index.js` or `win-helper.exe` can lock `dist\computer\drivers\windows\win-helper.exe` (`CS0016`).
- **Never Commit Secrets**: `.env` and `%USERPROFILE%\.config\remote-pc-mcp\*` (`owner_code`, `master_bearer`, `cookie_secret`, `store.json`) must never be committed or printed into logs.
- **Fail-Closed Policy**: `KillSwitch` (`STOP` file or admin engage), read-only flags, `realpath` root checks (`workflowDirs`, `outputRoots`), URL scheme/host allowlists, link-local metadata blocking, and `shell: false` CLI execution.

## 2. Step-by-Step AI Installation

### Step 1: Clone, Install, Typecheck, Test, Build

```powershell
git clone https://github.com/SoraKumo001/remote-pc-mcp.git C:\work\apps\remote-pc-mcp
Set-Location C:\work\apps\remote-pc-mcp

npm install
npx tsc -p tsconfig.json --noEmit
npm test
npm run build
```

### Step 2: Optional `.env` (Auto-Loaded Without Overriding Existing Env)

```powershell
Copy-Item .env.example .env -ErrorAction SilentlyContinue
```

Confirm with the user if not already known:
- `MCP_PUBLIC_HOST`: Tailscale Funnel / MagicDNS hostname (`<machine>.<tailnet>.ts.net`, no `https://` or path).
- `MCP_PROXY_PORT`: Default `8020`.
- `JOB_BACKENDS`: Comma-separated backend IDs (e.g. `comfy_local,illugen_cli`).

### Step 3: Register Scheduled Task

```powershell
$PublicHost = "<machine>.<tailnet>.ts.net"
powershell -ExecutionPolicy Bypass -File .\scripts\install-tasks.ps1 -PublicHost $PublicHost
```

### Step 4: Expose & Verify

```powershell
tailscale funnel --bg 8020
Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:8020/healthz"
Get-Content "$env:USERPROFILE\.config\remote-pc-mcp\server.log" -Tail 30
```

## 5. Safe Update / Restart

1. Stop `RemotePcMcp` and any lingering `dist\index.js` / `win-helper.exe` processes.
2. Run `npx tsc -p tsconfig.json --noEmit`, `npm test`, and `npm run build`.
3. Run `powershell -ExecutionPolicy Bypass -File .\scripts\restart-task.ps1 -WaitSeconds 15`.
