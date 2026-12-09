# One-time (2026-11-29): remote-open and remote-ssh-agent became usher and
# usher-agent. Stop everything running from their folders before chezmoi
# removes them (.chezmoiremove), since Windows won't delete a file a process
# has open: the scheduled tasks, the daemon's listeners, the relay, the
# ssh-from-* bridges, and their Rex helper session.
foreach ($t in 'remote-open operator', 'remote-ssh-agent relay') {
  Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'AppData\\Local\\(remote-open|remote-ssh-agent)\\' -or $_.ExecutablePath -match 'AppData\\Local\\remote-ssh-agent\\' } |
  ForEach-Object {
    if ($_.CommandLine -match 'operator\.lua') { taskkill.exe /T /F /PID $_.ParentProcessId 2>&1 | Out-Null }
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
((rex ls --json | Out-String) | ConvertFrom-Json).sessions | Where-Object { $_.label -eq 'remote-open' } |
  ForEach-Object { rex kill $_.session_id 2>&1 | Out-Null }
git config --global --unset include.path 'remote-ssh-agent/gitconfig' 2>&1 | Out-Null
'usher: stopped the remote-open and remote-ssh-agent tasks and processes'
