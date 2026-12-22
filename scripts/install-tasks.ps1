# Register remote-pc-mcp as an Interactive logon task (Task Scheduler).
# IMPORTANT: Must run as Interactive logon (NOT Session 0) so Win32 screen capture
# and SendInput work on the user's desktop.
param(
    [Parameter(Mandatory = $true)]
    [string]$PublicHost,
    [int]$Port = 8020,
    [string]$ConfDir = (Join-Path $env:USERPROFILE ".config\remote-pc-mcp"),
    [switch]$DisableDesktopCommander,
    [switch]$ReadOnly,
    [string]$DesktopCommanderDenyTools
)

$ErrorActionPreference = "Stop"
$PublicHost = $PublicHost.Trim()
if ($PublicHost -notmatch '^[A-Za-z0-9.-]+(:\d+)?$') {
    throw "Pass bare public host name without scheme or path (e.g. my-pc.tailnet.ts.net): '$PublicHost'"
}
if ($ConfDir -match '[&|%""^<>]') {
    throw "ConfDir contains unsafe cmd metacharacters: '$ConfDir'"
}

$RepoDir = Split-Path -Parent $PSScriptRoot
$DistEntry = Join-Path $RepoDir "dist\index.js"
if (-not (Test-Path -LiteralPath $DistEntry)) {
    throw "dist\index.js not found. Run 'npm run build' first."
}

$Node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$Wscript = Join-Path $env:SystemRoot "System32\wscript.exe"
$Vbs = Join-Path $PSScriptRoot "run-hidden.vbs"
$StartCmd = Join-Path $ConfDir "start-remote-pc-mcp.cmd"
$LogFile = Join-Path $ConfDir "server.log"

New-Item -ItemType Directory -Force -Path $ConfDir | Out-Null
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $ConfDir /inheritance:r /grant:r "${CurrentUser}:(OI)(CI)F" | Out-Null

$dcFlag = if ($DisableDesktopCommander) { "false" } else { "true" }
$roFlag = if ($ReadOnly) { "true" } else { "false" }

# Preserve existing DESKTOP_COMMANDER_DENY_TOOLS on reinstall unless explicitly overridden
# (pass -DesktopCommanderDenyTools "" to clear it).
$dcDenyTools = ""
if ($PSBoundParameters.ContainsKey("DesktopCommanderDenyTools")) {
    $dcDenyTools = $DesktopCommanderDenyTools
} elseif (Test-Path -LiteralPath $StartCmd) {
    $denyMatch = Select-String -LiteralPath $StartCmd -Pattern '^\s*set\s+"?DESKTOP_COMMANDER_DENY_TOOLS=([^"\r\n]*)"?\s*$' | Select-Object -First 1
    if ($denyMatch) {
        $dcDenyTools = $denyMatch.Matches[0].Groups[1].Value
    }
} elseif (-not [string]::IsNullOrWhiteSpace($env:DESKTOP_COMMANDER_DENY_TOOLS)) {
    $dcDenyTools = $env:DESKTOP_COMMANDER_DENY_TOOLS
}

$dcDenyTools = (($dcDenyTools -split ",") | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" }) -join ","
if ($dcDenyTools -ne "" -and $dcDenyTools -notmatch '^[A-Za-z0-9_,-]+$') {
    throw "DesktopCommanderDenyTools contains invalid characters (expected comma-separated tool names): '$dcDenyTools'"
}

$cmdLines = @(
    "@echo off",
    "set `"MCP_PROXY_HOST=127.0.0.1`"",
    "set `"MCP_PROXY_PORT=$Port`"",
    "set `"MCP_PUBLIC_HOST=$PublicHost`"",
    "set `"MCP_PROXY_CONF=$ConfDir`"",
    "set `"ENABLE_COMPUTER_USE=true`"",
    "set `"COMPUTER_USE_READ_ONLY=$roFlag`"",
    "set `"ENABLE_DESKTOP_COMMANDER=$dcFlag`""
)
if ($dcDenyTools -ne "") {
    $cmdLines += "set `"DESKTOP_COMMANDER_DENY_TOOLS=$dcDenyTools`""
}
$cmdLines += @(
    "cd /d `"$RepoDir`"",
    "`"$Node`" `"$DistEntry`" >> `"$LogFile`" 2>&1"
)
Set-Content -LiteralPath $StartCmd -Value ($cmdLines -join "`r`n") -Encoding ASCII

$TaskName = "RemotePcMcp"
$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

$Action = New-ScheduledTaskAction -Execute $Wscript -Argument "`"$Vbs`" `"$StartCmd`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings | Out-Null
Start-ScheduledTask -TaskName $TaskName

Start-Sleep -Seconds 2
try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 5
    Write-Host "OK: remote-pc-mcp is running ($($resp.Content)) on http://127.0.0.1:$Port"
    Write-Host "Next: tailscale funnel --bg $Port"
    Write-Host "owner_code path: $(Join-Path $ConfDir 'owner_code')"
} catch {
    Write-Warning "Task started, but healthz check failed yet. Check log: $LogFile"
}
