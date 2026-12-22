# trash <path>...: moves files and directories to the Recycle Bin. Flags are
# ignored, as rm's -rf is by the trash commands on macOS and Linux.
[void][Reflection.Assembly]::LoadWithPartialName('Microsoft.VisualBasic')
$fs = [Microsoft.VisualBasic.FileIO.FileSystem]
$failed = $false
foreach ($arg in $args) {
  if ("$arg" -like '-*') { continue }
  $items = @(Get-Item -LiteralPath $arg -Force -ErrorAction SilentlyContinue)
  if (-not $items) { $items = @(Get-Item -Path $arg -Force -ErrorAction SilentlyContinue) }
  if (-not $items) {
    [Console]::Error.WriteLine("trash: ${arg}: no such file or directory")
    $failed = $true
  }
  foreach ($item in $items) {
    try {
      if ($item.PSIsContainer) {
        $fs::DeleteDirectory($item.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin')
      } else {
        $fs::DeleteFile($item.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin')
      }
    } catch {
      [Console]::Error.WriteLine("trash: $($item.FullName): $($_.Exception.Message)")
      $failed = $true
    }
  }
}
if ($failed) { exit 1 }
