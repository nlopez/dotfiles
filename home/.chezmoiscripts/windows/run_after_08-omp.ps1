# Install omp (oh-my-pi) with its own installer, as the prebuilt binary in
# %LOCALAPPDATA%\omp, the install omp updates itself (update.auto in
# ~/.omp/agent/config.yml, private_dot_omp). The installer checks the binary
# against the release's signed manifest and adds the directory to the user
# PATH. Runs before 10-scoop, which uninstalls scoop's oh-my-pi, so omp stays
# installed throughout.
$ErrorActionPreference = 'Stop'
if (Test-Path (Join-Path $env:LOCALAPPDATA 'omp\omp.exe')) {
  return
}

# The installer writes shellPath to ~/.omp/agent/settings.json, which omp reads
# only when config.yml is missing, and chezmoi has written config.yml by now.
$settings = Join-Path $env:USERPROFILE '.omp\agent\settings.json'
$hadSettings = Test-Path $settings

& ([scriptblock]::Create((Invoke-RestMethod 'https://omp.sh/install.ps1'))) -Binary

if (-not $hadSettings) {
  Remove-Item -Force -LiteralPath $settings -ErrorAction SilentlyContinue
}
