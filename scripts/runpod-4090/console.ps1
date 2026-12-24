# Run one `rel.cmd` stage in the desktop session of the signed-in user, wait for
# it, and show its output. Sent over ssh by scripts/runpod-finish.mjs with $Stage
# set. An ssh session can't open the Windows credential store, where Docker keeps
# its login; the desktop session can. The login itself is not copied or changed.
$ErrorActionPreference = 'Stop'
$task = 'comfyui-mcp-runpod-release'
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Where-Object State -eq 'Running') {
  Write-Output 'an earlier release step is still running on this PC; wait for it to end'; exit 1
}
if (-not (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -gt 0)) {
  Write-Output 'nobody is signed in to Windows on this PC; sign in at its desktop first'; exit 1
}
$run = Join-Path $PWD 'state\console'
Remove-Item "$run.*" -ErrorAction SilentlyContinue
[IO.File]::WriteAllLines("$run.cmd", @(
  '@echo off', "cd /d `"$PWD`"", "call rel.cmd $Stage > state\console.log 2>&1", '>state\console.tmp echo %ERRORLEVEL%', # not "echo 1> file": cmd reads that as a handle
  'move /y state\console.tmp state\console.exit > nul'))
# wscript keeps a console window from opening, which someone could close.
[IO.File]::WriteAllText("$run.vbs", "CreateObject(`"WScript.Shell`").Run `"cmd /c `"`"$run.cmd`"`"`", 0, True")
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$run.vbs`""
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
$code = 1
try {
  Start-ScheduledTask -TaskName $task
  $shown = 0; $started = Get-Date
  while ($true) {
    $ended = Test-Path "$run.exit"
    if (Test-Path "$run.log") {
      $stream = [IO.File]::Open("$run.log", 'Open', 'Read', 'ReadWrite')
      try {
        [void]$stream.Seek($shown, 'Begin')
        $text = (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)).ReadToEnd()
        $shown = $stream.Length
      } finally { $stream.Dispose() }
      if ($text) { [Console]::Out.Write($text); [Console]::Out.Flush() }
    } elseif (((Get-Date) - $started).TotalSeconds -gt 30) {
      Write-Output "nothing started: $env:USERNAME must be signed in to Windows on this PC"; break
    }
    if ($ended) {
      # An empty code must not pass: PowerShell would convert it to 0.
      $last = "$(Get-Content "$run.exit")".Trim()
      if ($last -match '^-?\d+$') { $code = [int]$last } else { Write-Output 'the step ended without an exit code' }
      break
    }
    if ((Get-ScheduledTask -TaskName $task).State -ne 'Running' -and (Test-Path "$run.log") -and -not (Test-Path "$run.exit")) {
      Start-Sleep 2
      if (-not (Test-Path "$run.exit")) { Write-Output 'the step ended without an exit code'; break }
    }
    Start-Sleep -Milliseconds 700
  }
} finally {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
  Remove-Item "$run.*" -ErrorAction SilentlyContinue
}
exit $code
