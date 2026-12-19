# Stop and unregister remote-pc-mcp Task Scheduler job.
$ErrorActionPreference = "Stop"
$TaskName = "RemotePcMcp"

$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Unregistered task: $TaskName"
}

# Stop lingering remote-pc-mcp / win-helper.exe processes owned by current repo path.
Get-CimInstance Win32_Process | Where-Object {
    ($_.CommandLine -like "*remote-pc-mcp*dist\index.js*") -or
    ($_.CommandLine -like "*remote-pc-mcp*win-helper.exe*")
} | ForEach-Object {
    Write-Host "Stopping PID $($_.ProcessId): $($_.Name)"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
