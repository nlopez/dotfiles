{{- /* PowerShell line that warns in orange, while Firefox is running, that a
   change waits for its restart. Firefox reads policies and user.js only at
   startup. Usage: {{ template "firefox-restart-notice.ps1" "<what changed>" }} */ -}}
if (Get-Process firefox -ErrorAction SilentlyContinue) { [Console]::Error.WriteLine("$([char]27)[38;5;208m==> firefox: restart Firefox to apply {{ . }}$([char]27)[0m") }
{{- /* trims the file's final newline */ -}}
