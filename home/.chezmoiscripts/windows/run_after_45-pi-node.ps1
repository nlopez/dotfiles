# Pi's Windows installer drops a standalone Node (pi-node) in %LOCALAPPDATA%
# and writes ~/.pi/agent/bin/{pi,pi.cmd,pi.ps1} to prefer it over `node` on
# PATH. `pi update` doesn't update pi-node, so it drifts behind Scoop's
# nodejs-lts (breaking extensions like context-mode that need a newer Node).
# Rewrite those shims to prefer `node` on PATH (keeping pi-node as fallback),
# and remove pi-node once no running process holds it open.
$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
  Select-Object -First 1
if (-not $nodeCmd) {
  return
}

$piBin = Join-Path $env:USERPROFILE '.pi\agent\bin'
if (Test-Path $piBin -PathType Container) {
  $cmdPath = Join-Path $piBin 'pi.cmd'
  if (Test-Path $cmdPath -PathType Leaf) {
    $raw = [System.IO.File]::ReadAllText($cmdPath)
    $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
    $oldPattern = 'SET "node=node"\r?\nIF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node\.exe" SET "node=%LOCALAPPDATA%\\pi-node\\current\\node\.exe"'
    $replacement = @(
      'SET "node=node"'
      '"%SystemRoot%\System32\where.exe" /Q node'
      'IF ERRORLEVEL 1 ('
      '  IF EXIST "%LOCALAPPDATA%\pi-node\current\node.exe" SET "node=%LOCALAPPDATA%\pi-node\current\node.exe"'
      ')'
    ) -join $nl
    $updated = [regex]::Replace($raw, $oldPattern, { $replacement })
    if ($updated -ne $raw) {
      [System.IO.File]::WriteAllText($cmdPath, $updated, [System.Text.UTF8Encoding]::new($false))
      "pi-node: updated $cmdPath to prefer node on PATH"
    }
  }

  $ps1Path = Join-Path $piBin 'pi.ps1'
  if (Test-Path $ps1Path -PathType Leaf) {
    $raw = [System.IO.File]::ReadAllText($ps1Path)
    $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
    $oldPattern = '\$node="node"\r?\n\$standaloneNode=Join-Path \$env:LOCALAPPDATA "pi-node/current/node\.exe"\r?\nif \(Test-Path \$standaloneNode -PathType Leaf\) \{\r?\n  \$node=\$standaloneNode\r?\n\}'
    $replacement = @(
      '$nodeCmd=Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1'
      'if ($nodeCmd) {'
      '  $node=$nodeCmd.Source'
      '} else {'
      '  $node="node"'
      '  $standaloneNode=Join-Path $env:LOCALAPPDATA "pi-node/current/node.exe"'
      '  if (Test-Path $standaloneNode -PathType Leaf) {'
      '    $node=$standaloneNode'
      '  }'
      '}'
    ) -join $nl
    $updated = [regex]::Replace($raw, $oldPattern, { $replacement })
    if ($updated -ne $raw) {
      [System.IO.File]::WriteAllText($ps1Path, $updated, [System.Text.UTF8Encoding]::new($false))
      "pi-node: updated $ps1Path to prefer node on PATH"
    }
  }

  $shPath = Join-Path $piBin 'pi'
  if (Test-Path $shPath -PathType Leaf) {
    $raw = [System.IO.File]::ReadAllText($shPath)
    $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
    $piNodePosix = (Join-Path $env:LOCALAPPDATA 'pi-node/current/node.exe') -replace '\\', '/'
    $oldPattern = '(?m)^node=''[^'']*pi-node/current/node\.exe''\r?\nif \[ ! -f "\$node" \]; then\r?\n  node=node\r?\nfi'
    $replacement = @(
      'if command -v node >/dev/null 2>&1; then'
      '  node=node'
      'else'
      "  node='$piNodePosix'"
      '  if [ ! -f "$node" ]; then'
      '    node=node'
      '  fi'
      'fi'
    ) -join $nl
    $updated = [regex]::Replace($raw, $oldPattern, { $replacement })
    if ($updated -ne $raw) {
      [System.IO.File]::WriteAllText($shPath, $updated, [System.Text.UTF8Encoding]::new($false))
      "pi-node: updated $shPath to prefer node on PATH"
    }
  }
}

$piNodeDir = Join-Path $env:LOCALAPPDATA 'pi-node'
if (Test-Path $piNodeDir) {
  $inUse = Get-Process -Name node -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($piNodeDir, [System.StringComparison]::OrdinalIgnoreCase) }
  if ($inUse) {
    [Console]::Error.WriteLine("$([char]27)[38;5;208m==> pi-node: close running Pi/Node processes using $piNodeDir and re-run chezmoi apply to remove it$([char]27)[0m")
  } else {
    Remove-Item -Recurse -Force -LiteralPath $piNodeDir
    "pi-node: removed $piNodeDir"
  }
}
