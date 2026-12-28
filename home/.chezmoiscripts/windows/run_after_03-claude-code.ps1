# Claude Code from Anthropic's native installer, which keeps it on the latest
# release by updating itself in the background (autoUpdatesChannel in
# dot_claude/modify_settings.json.py.tmpl) in ~/.local/bin, which .chezmoidata/windows/path.yaml
# puts on PATH. Scoop's claude-code doesn't update itself. This installs it
# only when it is missing.
$ErrorActionPreference = 'Stop'

if (Test-Path (Join-Path $env:USERPROFILE '.local\bin\claude.exe')) {
  return
}
& ([scriptblock]::Create((Invoke-RestMethod https://claude.ai/install.ps1))) latest
