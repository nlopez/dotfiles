# Git includes the git-ssh config (git's SSH and commit signing through
# 1Password), in place of the retired usher-agent one.
$dir = Join-Path $env:LOCALAPPDATA 'git-ssh'
$include = (Join-Path $dir 'gitconfig') -replace '\\', '/'
git config --global --unset-all include.path 'usher-agent/gitconfig' 2>&1 | Out-Null
if (@(git config --global --get-all include.path) -notcontains $include) {
  git config --global --add include.path $include
  "git: ~/.gitconfig includes $include"
}
