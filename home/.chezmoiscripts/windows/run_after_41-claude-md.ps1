# ~/.claude/CLAUDE.md imports the global agent rules (~/.agents/AGENTS.md). It is
# a symlink on macOS and Linux; Windows refuses those without Developer Mode or
# admin. A CLAUDE.md with other content is left alone.
$path = Join-Path $HOME '.claude\CLAUDE.md'
$import = '@~/.agents/AGENTS.md'
if (-not (Test-Path $path)) {
  New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
  [IO.File]::WriteAllText($path, "$import`n")
  "claude: $path imports ~/.agents/AGENTS.md"
} elseif (-not (Select-String -Path $path -SimpleMatch $import -Quiet)) {
  "claude: $path does not import ~/.agents/AGENTS.md; add the line $import"
}
