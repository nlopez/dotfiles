# The app's bundled rex can trail the server it runs; use the newest server binary.
Remove-Item Env:REX_SERVER -ErrorAction SilentlyContinue
$rex = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Superlogical\Rex\servers\*\rex-server.exe') -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime | Select-Object -Last 1 -ExpandProperty FullName
if (-not $rex) { $rex = (Get-Command rex -ErrorAction SilentlyContinue).Source }
