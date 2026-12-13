# Setup

This repo covers home machines only.

The repo is private, so every new machine needs GitHub credentials before chezmoi can clone it.
Every machine is one kind from `home/.chezmoidata/kinds.yaml`: `home-mac`, `home-server`
(headless Linux), `home-pc` (Windows), `agent-linux` (a Linux account only coding agents use), or
`outpost-admin` (the administrator account on a NixOS outpost, whose agents run as `agent-linux`,
so it gets no agent identity). `chezmoi init` picks the kind from the OS and stores it in
`~/.config/chezmoi/chezmoi.toml`. The last two are never picked: whatever provisions the account
writes `kind = "agent-linux"` or `kind = "outpost-admin"` under `[data]` first.

## macOS

Prerequisites:

- An admin account (Homebrew and Nix both ask for `sudo`).
- Not headless: the 1Password app installed and signed in, with **Settings → Developer →
  Integrate with 1Password CLI** on. The first run reads the age key through it.

1. Install Homebrew (this also installs the Xcode Command Line Tools, which provide `git`):

   ```sh
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
   eval "$(/opt/homebrew/bin/brew shellenv)"
   ```

2. Sign in to GitHub and let `git` use that login:

   ```sh
   brew install gh age
   gh auth login --git-protocol https --web
   gh auth setup-git
   ```

3. Install chezmoi and apply:

   ```sh
   sh -c "$(curl -fsLS get.chezmoi.io)" -d -b ~/.local/bin -- init --apply nlopez
   ```

The first apply installs Nix, the Homebrew bundle, and the Nix profile. It decrypts secrets with
Homebrew's `age`, as it does so before the Nix profile exists. Homebrew's `gh` and `age` are not
declared, so `brew cleanup` removes them; the Nix profile's take over, and its `gh` reads the
same Keychain login.

## Linux (Debian/Ubuntu)

Only apt-based distributions are supported: the 1Password CLI installer needs `apt-get`.

Prerequisites:

- A user with `sudo` (the Nix installer needs it).
- Linux machines are headless (`home-server`): they skip 1Password and encryption entirely.

1. Install `git`, `curl`, and `gh` (`gh` is in Ubuntu 22.04+ and Debian 12+; on older releases
   use <https://github.com/cli/cli/blob/trunk/docs/install_linux.md>):

   ```sh
   sudo apt-get update && sudo apt-get install -y git curl gh
   ```

2. Sign in to GitHub (open the printed URL on any other device):

   ```sh
   gh auth login --git-protocol https --web
   gh auth setup-git
   ```

3. Install chezmoi and apply:

   ```sh
   sh -c "$(curl -fsLS get.chezmoi.io)" -d -b ~/.local/bin -- init --apply nlopez
   ```

The first apply installs Nix (Determinate installer). Open a new shell afterwards so Nix is on
`PATH`.

## Windows

Windows takes only the `AppData` allowlist in `home/.chezmoiignore` and the scripts in
`home/.chezmoiscripts/windows/`: Scoop apps and git's SSH and
commit signing through 1Password. chezmoi reads no secrets and decrypts nothing there, so the first run needs
no 1Password sign-in.

Run these in a normal (non-admin) PowerShell:

1. Install Scoop:

   ```powershell
   Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
   Invoke-RestMethod -Uri https://get.scoop.sh | Invoke-Expression
   ```

2. Install `git`, `gh`, and chezmoi, then sign in to GitHub:

   ```powershell
   scoop install git gh chezmoi
   gh auth login --git-protocol https --web
   gh auth setup-git
   ```

3. Apply:

   ```powershell
   chezmoi init --apply nlopez
   ```

The first apply adds the buckets and apps in `home/.chezmoidata/windows/scoop.yaml`. Apps from
the `nonportable` bucket run installers and show UAC prompts.

## Updating

`chezmoi update --init` pulls, regenerates `~/.config/chezmoi/chezmoi.toml` from
`home/.chezmoi.toml.tmpl` (asking nothing already answered), and applies. On macOS and Linux the deployed git config sends GitHub
credentials through `gh auth git-credential`; on Windows `gh auth setup-git` set that up. If a
pull fails with a 403 or a credential prompt, run `gh auth status` and `gh auth login` again.

## 1Password

All secrets are read via the 1Password CLI (`onepassword.mode = "account"`).

`chezmoi apply` reads 1Password through the 1Password app, which asks for approval. Agents apply
with `chezmoi-fast`, which skips every 1Password read.

Secrets chezmoi reads live in `homelab-cluster`.

## Secrets

Machines with encryption share one post-quantum age keypair. The private key lives only in
1Password (item `age-key`, field `private-key`, read from `AGE_KEY_OP_URI` in
`home/.chezmoi.toml.tmpl`); `scripts/fetch-age-key.sh` fetches it before chezmoi decrypts anything.
The public key is committed in `home/dot_local/share/chezmoi-age/home-recipient.txt`.

New keypair (once, not per machine):

```sh
age-keygen -pq -o /tmp/age-key.txt   # store the AGE-SECRET-KEY line in 1Password as above
age-keygen -y /tmp/age-key.txt       # paste this age1pq1... line into the recipient file, commit
trash /tmp/age-key.txt
```

Day to day:

- Encrypt a whole file already at its target, deployed where a selector (an OS or kind) holds:
  `scripts/private add home-mac ~/.config/secrets/my.env`.
- Private values (hostnames, org names, MCP servers): edit `home/.private/home.yaml.age` with
  `chezmoi decrypt` / `chezmoi encrypt` on a home machine, and read them in templates with
  `{{ $p := includeTemplate "private-data" . | fromYaml }}`.
- A secret value in a plain file: a `private_*.tmpl` that calls `onepasswordRead` and always
  names the account.
- Check a ciphertext is post-quantum: `age-inspect "$(chezmoi source-path <target>)"`.

Rotate a key: generate and store a new keypair as above, update the recipient file, re-encrypt each
file with `chezmoi add --encrypt <target>` and the `.age` data with `chezmoi encrypt`, then drop the
cached identity (`security delete-generic-password -s chezmoi-age-identity` on macOS,
`trash ~/.local/share/chezmoi-age/identity.txt` elsewhere) and run `chezmoi apply --dry-run`.
