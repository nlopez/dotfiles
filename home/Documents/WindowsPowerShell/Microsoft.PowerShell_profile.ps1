# Managed by chezmoi - source: home/Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1
# The profile of Windows PowerShell 5.1 and, dot-sourced from
# Documents\PowerShell\Microsoft.PowerShell_profile.ps1, of PowerShell 7.
# ASCII only: 5.1 reads a file without a BOM in the ANSI code page.

# In 5.1, drop PowerShell 7 module paths inherited from a parent pwsh process
# so 5.1 resolves its own built-in modules (e.g. Utility 3.1's
# New-TemporaryFile, which atuin's key handler calls).
if ($PSVersionTable.PSEdition -eq 'Desktop' -and $env:PSModulePath) {
    $env:PSModulePath = (
        $env:PSModulePath -split ';' |
        Where-Object { $_ -and $_ -notmatch '[\\/]PowerShell[\\/](?:\d+[\\/])?Modules$|[\\/]WindowsApps[\\/]Microsoft\.PowerShell_' }
    ) -join ';'
}

# Emacs keybindings (Ctrl+U, Ctrl+A/E, Ctrl+K, Ctrl+W, etc.) to match zsh's
# bindkey -e. Set before atuin and zabrze so their bindings layer on top.
if (Get-Module PSReadLine) {
    Set-PSReadLineOption -EditMode Emacs
}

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

# `chezmoi cd` opens a subshell (cmd.exe by default on Windows, and Scoop's
# shim can exit on Ctrl+C leaving the subshell attached to this console);
# cd in this shell instead, matching zsh's wrapper.
function chezmoi {
    $exe = (Get-Command -Name chezmoi -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if ($args.Count -ge 1 -and $args[0] -eq 'cd' -and $args.Count -le 2 -and ($args.Count -eq 1 -or -not ($args[1] -like '-*'))) {
        if ($args.Count -eq 1) {
            $data = & $exe data --format json
            if ($LASTEXITCODE -ne 0) { return }
            $dir = ($data | Out-String | ConvertFrom-Json).chezmoi.workingTree
        } else {
            $dir = & $exe source-path $args[1]
            if ($LASTEXITCODE -ne 0) { return }
            if (Test-Path -LiteralPath $dir -PathType Leaf) {
                $dir = Split-Path -Parent $dir
            }
        }
        if ($dir) { Set-Location -LiteralPath $dir }
    } else {
        & $exe @args
    }
}

# agy without Scoop's shim: the shim is a 32-bit process, whose command line
# Rex can't read, and Rex counts a program under it as wrapped, so neither
# could be resumed after a Rex restart (Program Resume:
# .chezmoitemplates/rex-resume-agy.lua). Run the 64-bit binary instead.
function agy {
    $scoop = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }
    $exe = Join-Path $scoop 'apps\antigravity-cli\current\antigravity-cli.exe'
    if (-not (Test-Path -LiteralPath $exe)) {
        $exe = (Get-Command -Name agy -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
    & $exe @args
}
