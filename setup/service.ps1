<#
.SYNOPSIS
  Register the Matron bridge and file viewer as Scheduled Tasks that start at logon.

.DESCRIPTION
  The Windows counterpart of setup\service-linux.sh (systemd) and
  service-macos.sh (launchd). Two tasks in the \Matron\ folder run
  start-bridge.ps1 (bridge) and start-bridge.ps1 -Viewer (viewer) at logon
  of the current user, in that user's INTERACTIVE desktop session - a Windows
  service would run in Session 0 and could not drive desktop applications
  from a Claude session. A one-minute watchdog trigger restarts them, they have no
  execution time limit, and are started immediately.

  Consequence: the bridge runs only while this user is logged on. On an
  unattended box, configure auto-logon.

  Idempotent: re-running replaces the tasks. Not elevated on purpose (a
  per-user task); refuses to run from an elevated prompt so the tasks are not
  registered for the wrong principal.

.PARAMETER Uninstall
  Remove both tasks (stopping them first).
#>
[CmdletBinding()]
param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$TaskPath = '\Matron\'
$Start = Join-Path $RepoDir 'start-bridge.ps1'
$LogDir = Join-Path (Join-Path $env:LOCALAPPDATA 'matron-bridge') 'logs'

function Fail($msg) { Write-Host "ERROR: $msg"; exit 1 }

# The tasks are registered for $env:USERNAME and run in that user's desktop
# session, so this must be the console user (a `runas` shell would register
# them for someone who is not logged on at the desktop).
$consoleUser = (Get-CimInstance Win32_ComputerSystem).UserName
if ($consoleUser -and ($consoleUser -notmatch ('\\' + [regex]::Escape($env:USERNAME) + '$'))) {
  Write-Warning "This shell runs as $env:USERDOMAIN\$env:USERNAME but the desktop is logged on as $consoleUser; the bridge will only run while $env:USERNAME is logged on at the desktop."
}

# Refuse an elevated prompt (see the description above): tasks registered from
# one would run with the elevated token, not as the desktop user. Uninstall
# works from either.
if (-not $Uninstall) {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail 'run setup\service.ps1 from a normal (not elevated) PowerShell, as the user who will run the bridge'
  }
}

$tasks = @(
  @{ Name = 'matron-bridge';        Args = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Start`"";         Desc = 'Matron Bridge (Claude Code sessions for Matron)' },
  @{ Name = 'matron-bridge-viewer'; Args = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Start`" -Viewer"; Desc = 'Matron Bridge file viewer (signed URL file server)' }
)

if ($Uninstall) {
  foreach ($t in $tasks) {
    if (Get-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -ErrorAction SilentlyContinue) {
      Stop-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -Confirm:$false
      Write-Host "Removed $TaskPath$($t.Name)"
    }
  }
  exit 0
}

if (-not (Test-Path (Join-Path $RepoDir '.env'))) { Fail "$RepoDir\.env not found. Run setup\install.ps1 first." }
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { Fail 'node.exe not found on PATH.' }

$user = "$env:USERDOMAIN\$env:USERNAME"
Write-Host '=== Installing Scheduled Tasks (at logon, interactive) ==='
Write-Host "Repo: $RepoDir"
Write-Host "User: $user"
Write-Host "Logs: $LogDir"
Write-Host ''

$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
# Watchdog: with MultipleInstances=IgnoreNew this is a no-op while the bridge
# runs and relaunches it within a minute otherwise. It is the restart path:
# the action runs under conhost.exe --headless (below), which reports exit
# code 0 whatever the script returned, so RestartCount (restart on failure)
# never fires. `restart.ps1 -StopOnly` disables the task, which also silences
# the watchdog.
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd -StartWhenAvailable

foreach ($t in $tasks) {
  # conhost.exe --headless hosts powershell's console with no window at all.
  # Started directly, powershell.exe gets a console window that
  # -WindowStyle Hidden hides only after it shows; where Windows Terminal is
  # the default terminal (Windows 11), the console is handed to Terminal,
  # which ignores -WindowStyle Hidden and keeps an empty window open. Closing
  # that window ends the bridge and the viewer.
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe $($t.Args)" -WorkingDirectory $RepoDir
  if (Get-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -Confirm:$false
  }
  Register-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name -Action $action -Trigger @($logon, $watchdog) -Principal $principal -Settings $settings -Description $t.Desc | Out-Null
  Start-ScheduledTask -TaskPath $TaskPath -TaskName $t.Name
  Write-Host "Registered and started $TaskPath$($t.Name)"
}

Start-Sleep -Seconds 3
Write-Host ''
Write-Host 'Status:'
Get-ScheduledTask -TaskPath $TaskPath | Select-Object TaskName, State | Format-Table -AutoSize | Out-String | Write-Host

Write-Host 'Manage:'
Write-Host "  Status    Get-ScheduledTask -TaskPath '$TaskPath' | Select TaskName, State"
Write-Host '  Restart   .\restart.ps1'
Write-Host "  Logs      Get-Content -Wait '$LogDir\matron-bridge.log'"
Write-Host '  Stop      .\restart.ps1 -StopOnly   (graceful; disables the task until the next .\restart.ps1)'
Write-Host '  Uninstall setup\service.ps1 -Uninstall'
Write-Host ''
Write-Host 'The tasks run in your desktop session and only while you are logged on; for an unattended box, configure auto-logon.'
