# Print the scoop and uv changes the next `chezmoi apply` would make, in the
# order run_onchange_after_10-scoop runs them:
#
#   + bucket <name>
#   + app <name>
#   - app <name> [--global]
#   + shim bash
#   + uv <tool>
#   - uv <tool>
#   # last run <time>
#
# Empty output means the host matches .chezmoidata/windows/scoop.yaml, and the
# script renders empty. An undeclared app stays while a declared app depends on
# it. The last line, printed only with a plan, holds the time the scoop script
# last ran: each run changes it, so the script's contents differ from the last
# run's and the run_onchange_ script runs again even when a plan repeats.
#
# Reads scoop's and uv's directories rather than running `scoop list` (2 s):
# every chezmoi command that renders the script runs this.
#
#   scoop-plan.ps1 -Buckets a,b -Apps a,b -UvTools a,b [-Ran]
#
# -Ran records a run of the scoop script first.
param(
  [string]$Buckets = '',
  [string]$Apps = '',
  [string]$UvTools = '',
  [switch]$Ran
)

function Split-List([string]$List) { @($List -split ',' | Where-Object { $_ }) }
$wantBuckets = Split-List $Buckets
$wantApps = Split-List $Apps
$wantTools = Split-List $UvTools

$cacheRoot = if ($env:XDG_CACHE_HOME) { $env:XDG_CACHE_HOME } else { Join-Path $env:USERPROFILE '.cache' }
$stamp = Join-Path $cacheRoot 'dotfiles\scoop-last-run'
if ($Ran) {
  New-Item -ItemType Directory -Force (Split-Path $stamp) | Out-Null
  Set-Content -Path $stamp -Value (Get-Date).ToUniversalTime().ToString('o') -Encoding ascii
}

$userRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }
$globalRoot = if ($env:SCOOP_GLOBAL) { $env:SCOOP_GLOBAL } else { Join-Path $env:ProgramData 'scoop' }

function Get-Subdirs([string]$Dir) {
  if (Test-Path $Dir) { @(Get-ChildItem $Dir -Directory | ForEach-Object Name) } else { @() }
}

$plan = [System.Collections.Generic.List[string]]::new()

$haveBuckets = Get-Subdirs (Join-Path $userRoot 'buckets')
foreach ($b in $wantBuckets | Where-Object { $haveBuckets -notcontains $_ }) { $plan.Add("+ bucket $b") }

# scoop's own directory sits among the apps; `scoop list` leaves it out.
$userApps = @(Get-Subdirs (Join-Path $userRoot 'apps') | Where-Object { $_ -ne 'scoop' })
$globalApps = @(Get-Subdirs (Join-Path $globalRoot 'apps') | Where-Object { $_ -ne 'scoop' })
foreach ($a in $wantApps | Where-Object { $userApps -notcontains $_ -and $globalApps -notcontains $_ }) {
  $plan.Add("+ app $a")
}

# Keep declared apps and everything they depend on: an installed app's
# manifest, or for one apply will install, its manifest in a bucket.
function Get-Manifest([string]$Name) {
  # scoop writes scoop-manifest.json; releases before 2025 wrote manifest.json.
  $paths = foreach ($root in $userRoot, $globalRoot) {
    Join-Path $root "apps\$Name\current\scoop-manifest.json"
    Join-Path $root "apps\$Name\current\manifest.json"
  }
  $paths += foreach ($b in $haveBuckets) {
    Join-Path $userRoot "buckets\$b\bucket\$Name.json"
    Join-Path $userRoot "buckets\$b\$Name.json"
  }
  foreach ($p in $paths) {
    if (Test-Path $p) { return Get-Content $p -Raw | ConvertFrom-Json }
  }
}
$keep = @{}
$queue = [System.Collections.Generic.Queue[string]]::new()
foreach ($a in $wantApps) { $queue.Enqueue($a) }
while ($queue.Count) {
  $name = $queue.Dequeue()
  if ($keep.ContainsKey($name)) { continue }
  $keep[$name] = $true
  $manifest = Get-Manifest $name
  # A dependency may be written as <bucket>/<app>.
  foreach ($dep in @(if ($manifest) { $manifest.depends })) {
    if ($dep) { $queue.Enqueue(($dep -split '/')[-1]) }
  }
}
foreach ($a in $userApps | Where-Object { -not $keep.ContainsKey($_) }) { $plan.Add("- app $a") }
foreach ($a in $globalApps | Where-Object { -not $keep.ContainsKey($_) }) { $plan.Add("- app $a --global") }

# scoop's git shims sh but not bash; pre-commit's script hooks run `#!/usr/bin/env bash`.
$gitBash = foreach ($root in $userRoot, $globalRoot) { Join-Path $root 'apps\git\current\bin\bash.exe' }
$hasGit = ($wantApps -contains 'git') -or @($gitBash | Where-Object { Test-Path $_ }).Count
if ($hasGit -and -not (Test-Path (Join-Path $userRoot 'shims\bash.*'))) { $plan.Add('+ shim bash') }

# uv keeps each tool in a directory named for it, beside its own dotfiles.
$haveTools = @()
if (Get-Command uv -ErrorAction SilentlyContinue) {
  $toolDir = uv tool dir 2>$null
  if ($toolDir) { $haveTools = @(Get-Subdirs $toolDir | Where-Object { $_ -notlike '.*' }) }
}
foreach ($t in $wantTools | Where-Object { $haveTools -notcontains $_ }) { $plan.Add("+ uv $t") }
foreach ($t in $haveTools | Where-Object { $wantTools -notcontains $_ }) { $plan.Add("- uv $t") }

if ($plan.Count) {
  $last = if (Test-Path $stamp) { (Get-Content $stamp -TotalCount 1).Trim() } else { 'never' }
  $plan.Add("# last run $last")
}
$plan
