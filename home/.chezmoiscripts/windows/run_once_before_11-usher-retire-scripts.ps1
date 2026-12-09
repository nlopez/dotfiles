# One-time (2026-11-29): the usher Go daemon (logon task "usher") replaced the
# PowerShell daemon and relay. Stop their tasks and processes, and the Rex
# helper session holding their bridges, before chezmoi removes their files
# (.chezmoiremove), since Windows won't delete a file a process has open.
foreach ($t in 'usher daemon', 'usher agent') {
  Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'AppData\\Local\\usher\\(daemon\.ps1|daemon\.lua)|AppData\\Local\\usher-agent\\agent\.ps1' } |
  ForEach-Object {
    if ($_.CommandLine -match 'daemon\.lua') { taskkill.exe /T /F /PID $_.ParentProcessId 2>&1 | Out-Null }
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
if (Get-Command rex -ErrorAction SilentlyContinue) {
  ((rex --autostart=false ls --json | Out-String) | ConvertFrom-Json).sessions | Where-Object { $_.label -eq 'usher' } |
    ForEach-Object { rex kill $_.session_id 2>&1 | Out-Null }
}
'usher: stopped the PowerShell daemon and relay'
