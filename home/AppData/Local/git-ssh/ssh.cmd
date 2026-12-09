@echo off
rem git's ssh on Windows (core.sshCommand): Windows OpenSSH with the nlopez
rem key, which 1Password's SSH agent answers. No labels: this file has LF line
rem endings, which break cmd's goto.
setlocal
set "HERE=%~dp0"
set "HERE=%HERE:\=/%"
C:\Windows\System32\OpenSSH\ssh.exe -o IdentitiesOnly=yes -o IdentityFile=%HERE%id_nlopez.pub %*
