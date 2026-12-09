# One-time (2026-11-30): usher is retired. Stop its logon task and daemon
# before .chezmoiremove deletes its files (Windows won't delete a file a
# process has open), and stop routing BROWSER through it.
Stop-ScheduledTask -TaskName 'usher' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'usher' -Confirm:$false -ErrorAction SilentlyContinue
Get-Process -Name usher, usherw -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if ([Environment]::GetEnvironmentVariable('BROWSER', 'User') -like '*\usher\browser.cmd') {
  [Environment]::SetEnvironmentVariable('BROWSER', $null, 'User')
}
'usher: stopped the daemon and cleared BROWSER'
