# claude-freehand [claude flags]: starts Claude Code the Freehand way; see
# ..\libexec\claude-freehand\launch.ts, which works out the flags. This starts
# claude itself, not under node: Rex can't resume a program it sees as wrapped.
# ASCII only: Windows PowerShell 5.1 reads a file without a BOM in the ANSI
# code page.
$launch = Join-Path $PSScriptRoot '..\libexec\claude-freehand\launch.ts'

# Windows PowerShell can't pass the JSON in the flags to a native program (it
# drops double quotes and splits at spaces), so there node starts claude.
if (-not (Get-Variable PSNativeCommandArgumentPassing -ErrorAction Ignore) -or
  $PSNativeCommandArgumentPassing -eq 'Legacy') {
  if ($MyInvocation.ExpectingInput) { $input | & node --no-warnings $launch @args } else { & node --no-warnings $launch @args }
  exit $LASTEXITCODE
}

$plan = & node --no-warnings $launch --plan @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$plan = $plan | ConvertFrom-Json
$flags = @($plan.flags)
foreach ($v in $plan.env.PSObject.Properties) { Set-Item "env:$($v.Name)" $v.Value }
$claude = (Get-Command claude -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if ($MyInvocation.ExpectingInput) { $input | & $claude @flags @args } else { & $claude @flags @args }
exit $LASTEXITCODE
