# Restart the remote-pc-mcp Interactive logon task (Task Scheduler).
# Stops lingering node.exe / win-helper.exe processes before starting the task again
# so port binding succeeds cleanly.
param(
    [string]$TaskName = "RemotePcMcp",
    [int]$Port = 0,
    [string]$ConfDir = (Join-Path $env:USERPROFILE ".config\remote-pc-mcp"),
    [switch]$Build,
    [int]$WaitSeconds = 10
)

$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $PSScriptRoot
$DistEntry = Join-Path $RepoDir "dist\index.js"
$StartCmd = Join-Path $ConfDir "start-remote-pc-mcp.cmd"
$LogFile = Join-Path $ConfDir "server.log"

if ($Build) {
    Write-Host "Building remote-pc-mcp..."
    Push-Location $RepoDir
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $DistEntry)) {
    throw "dist\index.js not found. Run 'npm run build' (or pass -Build) first."
}

if ($Port -le 0) {
    $Port = 8020
    if (Test-Path -LiteralPath $StartCmd) {
        $match = Select-String -LiteralPath $StartCmd -Pattern 'MCP_PROXY_PORT=(\d+)' | Select-Object -First 1
        if ($match) {
            $Port = [int]$match.Matches[0].Groups[1].Value
        }
    }
}

$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $Existing) {
    throw "Scheduled task '$TaskName' is not registered. Run '.\scripts\install-tasks.ps1 -PublicHost <host>' first."
}

Write-Host "Stopping task: $TaskName"
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

# Stop lingering remote-pc-mcp / win-helper.exe processes spawned via wscript.exe.
$targets = Get-CimInstance Win32_Process | Where-Object {
    ($_.CommandLine -like "*remote-pc-mcp*dist\index.js*") -or
    ($_.CommandLine -like "*remote-pc-mcp*win-helper.exe*")
}
foreach ($proc in $targets) {
    Write-Host "Stopping PID $($proc.ProcessId): $($proc.Name)"
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}

# Wait briefly for processes to release the listening port.
$deadlineStop = (Get-Date).AddSeconds(3)
while ((Get-Date) -lt $deadlineStop) {
    $stillRunning = Get-CimInstance Win32_Process | Where-Object {
        ($_.CommandLine -like "*remote-pc-mcp*dist\index.js*") -or
        ($_.CommandLine -like "*remote-pc-mcp*win-helper.exe*")
    }
    if (-not $stillRunning) { break }
    Start-Sleep -Milliseconds 200
}

Write-Host "Starting task: $TaskName"
Start-ScheduledTask -TaskName $TaskName

$healthUrl = "http:" + "//127.0.0.1:$Port/healthz"
$deadlineStart = (Get-Date).AddSeconds([Math]::Max(1, $WaitSeconds))
$ok = $false
$body = ""
while ((Get-Date) -lt $deadlineStart) {
    Start-Sleep -Milliseconds 500
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $healthUrl -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
            $ok = $true
            $body = $resp.Content
            break
        }
    } catch {
        # Wait until the server finishes binding.
    }
}

if ($ok) {
    Write-Host "OK: remote-pc-mcp restarted ($body) on $healthUrl"
} else {
    Write-Warning "Task started, but healthz check did not respond within ${WaitSeconds}s. Check log: $LogFile"
}
