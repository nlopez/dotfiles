# Managed by chezmoi - source: home/Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1
# Windows PowerShell 5.1's profile. ASCII only: 5.1 reads a file without a BOM
# in the ANSI code page.

# atuin (scoop) records each command in its synced history and binds Ctrl+R
# and Up to its search. Config: ~/.config/atuin/config.toml. Only where the
# console host loaded PSReadLine, which atuin's integration hooks: hosts that
# run scripts (powershell -Command, chezmoi's scripts) load the profile
# without it.
if ((Get-Module PSReadLine) -and (Get-Command atuin -ErrorAction Ignore)) {
    atuin init powershell | Out-String | Invoke-Expression
}

# zabrze-style abbreviations, the ones zsh expands, on Space and Enter.
if (Get-Module PSReadLine) {
    & "$PSScriptRoot\zabrze.ps1"
}
