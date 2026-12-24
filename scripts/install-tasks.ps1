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
    [string]$DesktopCommanderDenyTools,
    [string]$EnableJobRunner,
    [string]$JobBackends,
    [string[]]$JobEnv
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

# Preserve and configure JobRunner environment variables (ENABLE_JOB_RUNNER,
# JOB_RUNNER_*, JOB_BACKENDS, JOB_BACKEND_*).
$jobKeyPattern = '^(ENABLE_JOB_RUNNER|JOB_RUNNER_[A-Z0-9_]+|JOB_BACKENDS|JOB_BACKEND_[A-Z0-9_]+)$'
$jobVars = @{}

function Assert-SafeCmdValue {
    param(
        [string]$Name,
        [string]$Value
    )
    if ($Value -match '[&|%"^<>\r\n!]') {
        throw "$Name contains unsafe cmd metacharacters: '$Value'"
    }
    if ($Value -match '[^\x20-\x7E]') {
        throw "$Name contains non-ASCII characters (start-remote-pc-mcp.cmd uses ASCII encoding): '$Value'"
    }
}

function Normalize-BoolString {
    param(
        [string]$Name,
        [string]$Value
    )
    switch ($Value.Trim().ToLowerInvariant()) {
        { $_ -in @("1", "true", "yes", "on") } { return "true" }
        { $_ -in @("0", "false", "no", "off") } { return "false" }
        default { throw "$Name must be a boolean (true/false): '$Value'" }
    }
}

function Normalize-JobBackends {
    param([string]$Value)
    $seen = @{}
    $list = New-Object System.Collections.Generic.List[string]
    foreach ($part in ($Value -split ",")) {
        $trimmed = $part.Trim()
        if ($trimmed -eq "") { continue }
        if ($trimmed -notmatch '^[A-Za-z0-9_-]+$') {
            throw "JobBackends contains invalid backend ID: '$trimmed'"
        }
        $lower = $trimmed.ToLowerInvariant()
        if (-not $seen.ContainsKey($lower)) {
            $seen[$lower] = $true
            $list.Add($trimmed)
        }
    }
    return ($list -join ",")
}

# 1. Load existing JobRunner variables from start-remote-pc-mcp.cmd.
if (Test-Path -LiteralPath $StartCmd) {
    $jobMatches = Select-String -LiteralPath $StartCmd -Pattern '^\s*set\s+"?(ENABLE_JOB_RUNNER|JOB_RUNNER_[A-Z0-9_]+|JOB_BACKENDS|JOB_BACKEND_[A-Z0-9_]+)=([^"\r\n]*)"?\s*$'
    foreach ($m in $jobMatches) {
        $k = $m.Matches[0].Groups[1].Value.ToUpperInvariant()
        $v = $m.Matches[0].Groups[2].Value
        if ($v -ne "") {
            $jobVars[$k] = $v
        }
    }
}

# 2. Import missing JobRunner variables from the current environment.
foreach ($envItem in (Get-ChildItem Env:)) {
    $k = $envItem.Name.ToUpperInvariant()
    if ($k -match $jobKeyPattern -and -not $jobVars.ContainsKey($k) -and -not [string]::IsNullOrWhiteSpace($envItem.Value)) {
        $jobVars[$k] = $envItem.Value
    }
}

# 3. Apply explicit parameter overrides (pass "" to clear).
if ($PSBoundParameters.ContainsKey("EnableJobRunner")) {
    if ([string]::IsNullOrWhiteSpace($EnableJobRunner)) {
        $jobVars.Remove("ENABLE_JOB_RUNNER")
    } else {
        $jobVars["ENABLE_JOB_RUNNER"] = (Normalize-BoolString -Name "EnableJobRunner" -Value $EnableJobRunner)
    }
}

if ($PSBoundParameters.ContainsKey("JobBackends")) {
    $normalizedBackends = Normalize-JobBackends -Value $JobBackends
    if ($normalizedBackends -eq "") {
        $jobVars.Remove("JOB_BACKENDS")
        foreach ($bk in @($jobVars.Keys | Where-Object { $_ -like "JOB_BACKEND_*" })) {
            $jobVars.Remove($bk)
        }
    } else {
        $jobVars["JOB_BACKENDS"] = $normalizedBackends
    }
}

if ($PSBoundParameters.ContainsKey("JobEnv")) {
    foreach ($entry in $JobEnv) {
        $eq = $entry.IndexOf("=")
        if ($eq -le 0) {
            throw "JobEnv entry must be KEY=VALUE (or KEY= to remove): '$entry'"
        }
        $k = $entry.Substring(0, $eq).Trim().ToUpperInvariant()
        $v = $entry.Substring($eq + 1)
        if ($k -notmatch $jobKeyPattern) {
            throw "JobEnv key is not a valid JobRunner variable: '$k'"
        }
        if ($v -eq "") {
            $jobVars.Remove($k)
        } elseif ($k -eq "ENABLE_JOB_RUNNER") {
            $jobVars[$k] = (Normalize-BoolString -Name $k -Value $v)
        } elseif ($k -eq "JOB_BACKENDS") {
            $nb = Normalize-JobBackends -Value $v
            if ($nb -eq "") {
                $jobVars.Remove($k)
            } else {
                $jobVars[$k] = $nb
            }
        } else {
            $jobVars[$k] = $v
        }
    }
}

# 4. Final normalization & safety validation.
if ($jobVars.ContainsKey("ENABLE_JOB_RUNNER")) {
    $jobVars["ENABLE_JOB_RUNNER"] = (Normalize-BoolString -Name "ENABLE_JOB_RUNNER" -Value $jobVars["ENABLE_JOB_RUNNER"])
}
if ($jobVars.ContainsKey("JOB_BACKENDS")) {
    $nb = Normalize-JobBackends -Value $jobVars["JOB_BACKENDS"]
    if ($nb -eq "") {
        $jobVars.Remove("JOB_BACKENDS")
    } else {
        $jobVars["JOB_BACKENDS"] = $nb
        foreach ($id in ($nb -split ",")) {
            $envId = ($id.ToUpperInvariant() -replace '[^A-Z0-9]+', '_')
            if (-not $jobVars.ContainsKey("JOB_BACKEND_${envId}_KIND")) {
                Write-Warning "JOB_BACKENDS includes '$id', but JOB_BACKEND_${envId}_KIND is not set."
            }
        }
    }
}
foreach ($k in @($jobVars.Keys)) {
    Assert-SafeCmdValue -Name $k -Value $jobVars[$k]
}

$jobOrderedKeys = New-Object System.Collections.Generic.List[string]
if ($jobVars.ContainsKey("ENABLE_JOB_RUNNER")) { $jobOrderedKeys.Add("ENABLE_JOB_RUNNER") }
foreach ($k in ($jobVars.Keys | Where-Object { $_ -like "JOB_RUNNER_*" } | Sort-Object)) { $jobOrderedKeys.Add($k) }
if ($jobVars.ContainsKey("JOB_BACKENDS")) { $jobOrderedKeys.Add("JOB_BACKENDS") }
foreach ($k in ($jobVars.Keys | Where-Object { $_ -like "JOB_BACKEND_*" } | Sort-Object)) { $jobOrderedKeys.Add($k) }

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
foreach ($k in $jobOrderedKeys) {
    $cmdLines += "set `"$k=$($jobVars[$k])`""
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

# Stop lingering node.exe / win-helper.exe processes from this repo so the new task
# does not hit EADDRINUSE and /healthz does not verify a stale process.
$repoPrefix = [System.IO.Path]::GetFullPath($RepoDir).TrimEnd('\') + '\'
$distEntryFull = [System.IO.Path]::GetFullPath($DistEntry)
$helperFull = [System.IO.Path]::GetFullPath((Join-Path $RepoDir "dist\computer\drivers\windows\win-helper.exe"))
$lingering = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessId -ne $PID -and (
        ($_.Name -ieq "node.exe" -and $_.CommandLine -and ($_.CommandLine -like "*$distEntryFull*" -or $_.CommandLine -like "*$repoPrefix*dist\index.js*")) -or
        ($_.Name -ieq "win-helper.exe" -and $_.ExecutablePath -and $_.ExecutablePath -ieq $helperFull)
    )
}
foreach ($proc in $lingering) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($lingering) {
    Start-Sleep -Milliseconds 500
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
    $backendSummary = if ($jobVars.ContainsKey("JOB_BACKENDS")) { $jobVars["JOB_BACKENDS"] } else { "(none)" }
    $jrFlagSummary = if ($jobVars.ContainsKey("ENABLE_JOB_RUNNER")) { $jobVars["ENABLE_JOB_RUNNER"] } else { "auto" }
    Write-Host "JobRunner: ENABLE_JOB_RUNNER=$jrFlagSummary, JOB_BACKENDS=$backendSummary"
    Write-Host "owner_code path: $(Join-Path $ConfDir 'owner_code')"
} catch {
    Write-Warning "Task started, but healthz check failed yet. Check log: $LogFile"
}
