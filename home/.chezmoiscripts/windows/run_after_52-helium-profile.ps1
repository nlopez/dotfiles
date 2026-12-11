# Scoop's Helium shortcut passes --user-data-dir to keep the profile in scoop's
# persist dir, but the taskbar pin and the default-browser handlers launch
# chrome.exe without it, so they open Helium's built-in, empty profile under
# %LOCALAPPDATA%\imput\Helium. Junction that location to the persisted profile
# so every launch path opens the same one.
$ErrorActionPreference = 'Stop'
$scoop = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }
$target = Join-Path $scoop 'persist\helium\User Data'
if (-not (Test-Path $target -PathType Container)) {
  return
}
$link = Join-Path $env:LOCALAPPDATA 'imput\Helium\User Data'

$item = Get-Item $link -Force -ErrorAction SilentlyContinue
if ($item -and $item.LinkType -eq 'Junction' -and
    ($item.Target | Select-Object -First 1).TrimEnd('\') -eq $target.TrimEnd('\')) {
  return
}

# Helium's processes are all chrome.exe; tell them apart by install path.
$helium = Get-Process chrome -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -like "$scoop\apps\helium\*" }
if ($helium) {
  [Console]::Error.WriteLine("$([char]27)[38;5;208m==> helium: quit Helium and re-run chezmoi apply to link $link to $target$([char]27)[0m")
  return
}

if ($item) {
  if ($item.LinkType) {
    # A link to somewhere else: drop the link only, never its target's contents.
    cmd /c rmdir "$link"
    if ($LASTEXITCODE) {
      throw "helium: could not remove $link"
    }
  } else {
    $backup = "$link.bak"
    if (Test-Path $backup) {
      $backup = "$link.bak-$(Get-Date -Format yyyyMMddHHmmss)"
    }
    Rename-Item $link (Split-Path $backup -Leaf)
    "helium: moved the stray profile to $backup"
  }
}
New-Item -ItemType Directory -Force (Split-Path $link) | Out-Null
New-Item -ItemType Junction -Path $link -Target $target | Out-Null
"helium: linked $link -> $target"
