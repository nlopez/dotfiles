# Explorer shows thumbnails: turns off "Always show icons, never thumbnails"
# (IconsOnly), and tells open Explorer windows the setting changed.
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced'
if ((Get-ItemProperty $key -Name IconsOnly -ErrorAction SilentlyContinue).IconsOnly -ne 0) {
  Set-ItemProperty $key -Name IconsOnly -Value 0 -Type DWord
  Add-Type -Namespace Dotfiles -Name Shell -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'
  $r = [UIntPtr]::Zero
  [void][Dotfiles.Shell]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'ShellState', 2, 3000, [ref]$r)
  'explorer: thumbnails on (IconsOnly=0)'
}
