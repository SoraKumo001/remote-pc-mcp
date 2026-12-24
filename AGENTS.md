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

## 3. JobRunner & ComfyUI Operational Rules

- **Discovery (`job_workflows` & `job_status`)**:
  - Use `job_workflows(backendId="comfy_local", apiOnly=true)` to list ready-to-run ComfyUI API workflows inside `JOB_BACKEND_<ID>_WORKFLOW_DIRS`.
  - Use `job_status(includeJobs=true)` (optionally filtered by `backendId`, `state`, `limit`) to inspect active and recent job history.
- **ComfyUI API Format Required (`File -> Export (API)`)**: `ComfyUiJobAdapter` validates `workflowPath` before calling `/prompt`. Standard ComfyUI UI workflow JSONs (with top-level `nodes` arrays) or JSONs without `class_type` nodes are rejected immediately. Always export workflows via `File -> Export (API)` into a directory listed in `JOB_BACKEND_<ID>_WORKFLOW_DIRS`.
- **`prompt` / `seed` / `inputImage(s)` / `paramsJson` Behavior**:
  - `prompt` updates positive-side `CLIPTextEncode` (`inputs.text`, preserving nodes linked only to `negative` or titled `negative` / `neg`) and `TextEncodeQwenImage21` (`inputs.prompt`, preserving `negative_prompt`). When the encoder input is linked to an upstream node, it safely traverses `ComfySwitchNode` (active branch), `PreviewAny`, `StringConcatenate` (preferring linked input or `string_b` to keep trigger prefixes in `string_a`), `DeepTranslatorTextNode`, and `PrimitiveString*` with cycle protection.
  - `seed` updates non-linked (non-array) `inputs.seed` / `inputs.noise_seed` values as integers.
  - `inputImage` / `inputImages` upload local image files (strictly inside `JOB_BACKEND_<ID>_INPUT_ROOTS` or `OUTPUT_ROOTS`) via ComfyUI `POST /upload/image` (`subfolder="remote_pc_mcp"`) and bind the uploaded reference to `LoadImage` nodes (`inputImage` auto-binds the first unlinked `LoadImage`; `inputImages` maps `nodeId -> localPath`).
  - `paramsJson` patches arbitrary node inputs as `{"<nodeId>": {"<inputKey>": <value>}}` and is applied last (`prompt` -> `seed` -> `inputImage(s)` -> `paramsJson`). Use `paramsJson` for negative prompts, other custom text nodes, steps, CFG, LoRA weights, or dimensions.
- **Async Execution, Cancellation & 45s Chunked Polling (`job_wait_fetch` / `job_cleanup`)**:
  - Both `comfyui` and `cli` jobs launch asynchronously on `job_submit` and are monitored with `job_wait_fetch` (default `timeoutMs=45000`, below common ~60s MCP client request timeouts).
  - If a long-running job is still active after `timeoutMs`, `job_wait_fetch` returns the current `running` record instead of failing. Call `job_wait_fetch` again with the same `jobId` until it reaches a terminal state (`succeeded` / `failed` / `cancelled`).
  - `job_cleanup` cancels active jobs across single, bulk, and shutdown flows (CLI process-tree termination via `taskkill /T /F`, ComfyUI pending queue deletion via `POST /queue` and running interruption via `POST /interrupt`, and HTTP `DELETE /jobs/:id` with `POST /jobs/:id/cancel` fallback). Pass `deleteArtifacts=true` to also recursively remove each deleted job's `outputDir` (strictly inside allowed `outputRoots`, never deleting an `outputRoot` itself or a directory shared with remaining tracked jobs). Optional `olderThanHours` filters to finished jobs at or older than that age while leaving active jobs untouched, and `dryRun=true` previews matching jobs/directories and `freedBytes` without deleting anything.
  - **Artifact TTL Automatic Rotation**: Opt-in via `JOB_RUNNER_ARTIFACT_TTL_HOURS` (default `0` = off; per-backend override `JOB_BACKEND_<ID>_ARTIFACT_TTL_HOURS`), `JOB_RUNNER_CLEANUP_INTERVAL_MINUTES` (min `5`, default `60`), `JOB_RUNNER_CLEANUP_ON_STARTUP`, `JOB_RUNNER_CLEANUP_KEEP_LATEST`, and optional `JOB_RUNNER_CLEANUP_SWEEP_ORPHANS` (prefix-scoped via `JOB_RUNNER_CLEANUP_ORPHAN_PREFIX`, default `job_`, symlink-safe). Automatic sweeps respect `KillSwitch`, `JOB_RUNNER_READ_ONLY`, and per-backend `readOnly`, and can also be previewed or triggered on demand via `/_admin` (`POST /_admin/api/jobs/sweep` / `POST /_admin/jobs/sweep`).
  - HTTP backends support `JOB_BACKEND_<ID>_AUTH_TOKEN` (or `_AUTH_TOKEN_FILE`) + optional `_AUTH_HEADER` (default `Authorization` with auto `Bearer`), base URL path prefixes, single (`artifactUrl`) and multi-artifact (`artifacts[]`) responses with relative URLs, and SSRF-validated redirect handling (stripping auth headers on cross-origin redirects).

## 4. Safe Update / Restart

1. Run `npx tsc -p tsconfig.json --noEmit` and `npm test`.
2. Run `powershell -ExecutionPolicy Bypass -File .\scripts\restart-task.ps1 -Build -WaitSeconds 15` (stops `RemotePcMcp` and lingering `dist\index.js` / `win-helper.exe` processes before running `npm run build` to avoid `CS0016`, then restarts the task and verifies `/healthz`).
   - If building manually instead, stop `RemotePcMcp` and lingering `dist\index.js` / `win-helper.exe` processes first, run `npm run build`, and then run `.\scripts\restart-task.ps1 -WaitSeconds 15`.
