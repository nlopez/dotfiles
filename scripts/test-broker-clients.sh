#!/usr/bin/env bash
# Tests agent-broker's clients (home/dot_local/bin: bao-tailnet-token,
# gh-broker-token, git-credential-agent-broker, git-ssh-sign-openbao): which
# kinds get them, and, rendered, their behavior against a fake broker and a
# fake bao on localhost. git-ssh-sign-openbao's signatures go through the real
# ssh-keygen and git, and through a real OpenBao dev server when bao is on PATH.
# Also tests which login the gh shim picks for a coding agent.
# shellcheck disable=SC2016,SC2001 # literal $ and {{ in templates and expected output; sed prefixes lines
set -uo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
src="${repo}/$(cat "${repo}/.chezmoiroot")"
work="$(mktemp -d)"
broker_pid=
bao_pid=
cleanup() {
  [ -z "${broker_pid}" ] || kill "${broker_pid}" 2>/dev/null
  [ -z "${bao_pid}" ] || kill "${bao_pid}" 2>/dev/null
  rm -rf "${work}"
}
trap cleanup EXIT
failures=0
export CHEZMOI_SKIP_SECRETS=1
# As a pre-commit hook it runs inside git, whose GIT_DIR and the like would
# point the test's own git at this repository.
# shellcheck disable=SC2046 # one name per word
unset $(git rev-parse --local-env-vars)

finish() { # prints the summary; fails when a check did
  echo
  if [ "${failures}" -gt 0 ]; then
    echo "${failures} failed"
    return 1
  fi
  echo "all passed"
}
pass() { echo "ok   $1"; }
fail() {
  echo "FAIL $1"
  failures=$((failures + 1))
}
expect() {
  if [ "$2" = "$3" ]; then pass "$1"; else
    fail "$1"
    diff <(echo "$2") <(echo "$3") | sed 's/^/     /'
  fi
}
contains() {
  if grep -qF -- "$2" <<<"$3"; then pass "$1"; else
    fail "$1: missing '$2'"
    sed 's/^/     /' <<<"$3"
  fi
}
mode() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null ||
    python3 -c 'import os, sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$1" 2>&1
}

# ~ and the dotfiles' Nix profile as chezmoi renders them: .chezmoi.homeDir is
# C:/Users/... on Windows, where Git Bash's $HOME is /c/Users/..., and joinPath
# joins with backslashes there.
case ${OSTYPE} in
msys | cygwin)
  home="$(cygpath -m "${HOME}")"
  profile="$(cygpath -w "${HOME}")\\.local\\state\\nix\\profiles\\dotfiles"
  ;;
*)
  home="${HOME}"
  profile="${HOME}/.local/state/nix/profiles/dotfiles"
  ;;
esac

render() { # render <kind> <source file>
  chezmoi -S "${src}" execute-template --no-tty --override-data "{\"kind\":\"$1\"}" <"$2"
}

clients=(
  dot_local/bin/executable_bao-tailnet-token.tmpl
  dot_local/bin/executable_gh-broker-token.tmpl
  dot_local/bin/executable_git-credential-agent-broker.tmpl
  dot_local/bin/executable_git-ssh-sign-openbao.tmpl
  dot_config/git/nlopez-agent-transit.pub.tmpl
)
wiring=(
  dot_local/bin/shims/executable_gh.tmpl
  dot_config/git/executable_ssh-sign.tmpl
  dot_config/git/config_nlopez_agent.tmpl
)
agent_kinds=(home-mac home-server agent-linux)
other_kinds=(outpost-admin home-pc)

# Each kind's templates render in one chezmoi call, the kinds in parallel. A
# sentinel file rendered after each template marks where its output ends.
renders="${work}/renders"
mkdir -p "${renders}"
sentinel="${work}/render.sentinel"
printf '@@test-broker-clients %s@@' "${work}" >"${sentinel}"
render_kind() { # render_kind <kind> <source file>...: each to ${renders}/<kind>/
  local kind=$1 sep out rest f
  local -a args=()
  shift
  mkdir -p "${renders}/${kind}"
  for f in "$@"; do args+=("${src}/${f}" "${sentinel}"); done
  sep="$(cat "${sentinel}")"
  if out="$(chezmoi -S "${src}" execute-template --no-tty --file --override-data "{\"kind\":\"${kind}\"}" "${args[@]}" 2>/dev/null)"; then
    rest="${out}"
    for f in "$@"; do
      [[ ${rest} == *"${sep}"* ]] || break
      printf '%s' "${rest%%"${sep}"*}" >"${renders}/${kind}/${f//\//%}"
      rest="${rest#*"${sep}"}"
      shift
    done
    [ $# -eq 0 ] && [ -z "${rest}" ] && return 0
  fi
  # The batch failed: render each remaining template alone, so its error shows.
  for f in "$@"; do render "${kind}" "${src}/${f}" >"${renders}/${kind}/${f//\//%}" 2>&1; done
}
rendered() { cat "${renders}/$1/${2//\//%}"; } # rendered <kind> <source file>
max_jobs="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)"
for kind in "${agent_kinds[@]}" "${other_kinds[@]}"; do
  while (($(jobs -pr | wc -l) >= max_jobs)); do wait -n 2>/dev/null || wait; done
  case " ${agent_kinds[*]} " in
  *" ${kind} "*) render_kind "${kind}" "${clients[@]}" "${wiring[@]}" & ;;
  *) render_kind "${kind}" "${clients[@]}" & ;;
  esac
done
wait

# Every home kind that runs coding agents gets the clients and the transit key's
# public half; the outpost administrator, and Windows get none.
for kind in "${agent_kinds[@]}"; do
  for f in "${clients[@]}"; do
    out="$(rendered "${kind}" "${f}" 2>&1)"
    if [ -n "${out}" ]; then pass "${kind} renders ${f}"; else fail "${kind} renders ${f}: empty"; fi
  done
done
for kind in "${other_kinds[@]}"; do
  for f in "${clients[@]}"; do
    expect "${kind} renders nothing for ${f}" "" "$(rendered "${kind}" "${f}" 2>&1)"
  done
done
# Every machine uses the clients in ~/.local/bin and the public half in
# ~/.config/git, agent-linux accounts included.
for kind in "${agent_kinds[@]}"; do
  gh="$(rendered "${kind}" dot_local/bin/shims/executable_gh.tmpl 2>&1)"
  contains "${kind}'s gh shim runs ~/.local/bin/gh-broker-token" '"$HOME/.local/bin/gh-broker-token" --repo' "${gh}"
  sign="$(rendered "${kind}" dot_config/git/executable_ssh-sign.tmpl 2>&1)"
  contains "${kind}'s ssh-sign matches ~/.config/git's transit key" 'transit="$HOME/.config/git/nlopez-agent-transit.pub"' "${sign}"
  contains "${kind}'s ssh-sign sends it to ~/.local/bin/git-ssh-sign-openbao" 'signer="$HOME/.local/bin/git-ssh-sign-openbao"' "${sign}"
  [ "${kind}" = home-mac ] ||
    contains "${kind}'s agent git config signs with ~/.config/git's transit key" \
    "signingkey = ${home}/.config/git/nlopez-agent-transit.pub" \
    "$(rendered "${kind}" dot_config/git/config_nlopez_agent.tmpl 2>&1)"
done
expect "home-mac's agent git config leaves the key to config_nlopez" "0" \
  "$(rendered home-mac dot_config/git/config_nlopez_agent.tmpl 2>&1 | grep -c signingkey)"
contains "the clients run the dotfiles profile's python3" "#!${profile}/bin/python3 -I" \
  "$(rendered home-mac dot_local/bin/executable_gh-broker-token.tmpl 2>&1 | head -1)"

# The clients run on macOS and Linux only, and the rest checks their behavior
# with POSIX file modes and tools that Windows lacks; Windows checks the renders.
case ${OSTYPE} in
msys | cygwin)
  echo "skip the clients' behavior on Windows: they run on macOS and Linux"
  finish
  exit
  ;;
esac

# The rendered clients, in one directory as in ~/.local/bin, run by the
# python3 on PATH in place of the profile's.
bin="${work}/clients"
mkdir -p "${bin}"
for n in bao-tailnet-token gh-broker-token git-credential-agent-broker git-ssh-sign-openbao; do
  rendered home-mac "dot_local/bin/executable_${n}.tmpl" |
    sed "1s|^#!.*/python3 -I\$|#!$(command -v python3) -I|" >"${bin}/${n}"
  chmod +x "${bin}/${n}"
done
rendered home-mac dot_config/git/nlopez-agent-transit.pub.tmpl >"${work}/nlopez-agent-transit.pub"

# A fake broker on localhost. It logs each request as "METHOD path body" and
# answers per the files in its state dir.
ab="${work}/agent-broker"
mkdir -p "${ab}/bin" "${ab}/state" "${ab}/run"
cat >"${ab}/broker.py" <<'EOF'
import datetime, http.server, json, pathlib, sys
state = pathlib.Path(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def handle_any(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n).decode() if n else ""
        with open(state / "log", "a") as f:
            f.write(f"{self.command} {self.path} {body}\n".replace(" \n", "\n"))
        fail = state / "fail"
        if fail.exists():
            return self.reply(403, {"error": fail.read_text().strip()})
        expires_in = int((state / "expires_in").read_text()) if (state / "expires_in").exists() else 3600
        expires = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=expires_in)).isoformat()
        count = state / "count"
        n = int(count.read_text()) + 1 if count.exists() else 1
        count.write_text(str(n))
        if self.path == "/v1/token/openbao" and self.command == "POST":
            return self.reply(200, {"token": f"jwt-{n}", "expires_at": expires})
        if self.path == "/v1/github/token" and self.command == "POST":
            repos = json.loads(body or "{}").get("repos") or []
            if "x/outside" in repos:
                return self.reply(403, {"error": "x/outside isn't in this node's grant"})
            return self.reply(200, {"token": f"ghs_{n}", "expires_at": expires})
        self.reply(404, {"error": "no such route"})
    do_GET = do_POST = handle_any
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
(state / "port").write_text(str(srv.server_port))
srv.serve_forever()
EOF
python3 "${ab}/broker.py" "${ab}/state" &
broker_pid=$!
for _ in $(seq 50); do
  [ -s "${ab}/state/port" ] && break
  sleep 0.1
done
broker_url="http://127.0.0.1:$(cat "${ab}/state/port")"
broker_reset() {
  rm -f "${ab}/state/log" "${ab}/state/fail" "${ab}/state/expires_in" "${ab}/state/count"
  rm -rf "${ab:?}/run"
  mkdir -p "${ab}/run"
}
broker_log() { cat "${ab}/state/log" 2>/dev/null; }

# A fake bao: auth/tailnet/login logs the role and the JWT it reads on stdin;
# transit/sign signs with a fixed Ed25519 key (RFC 8032, in pure Python) the
# way OpenBao's transit does; `bao pubkey` prints that key's OpenSSH public
# half. FAKE_BAO_FAIL makes every call fail.
cat >"${ab}/bin/bao" <<'EOF'
#!/usr/bin/env python3
import base64, hashlib, json, os, struct, sys
args = sys.argv[1:]
with open(os.environ["FAKE_BAO_LOG"], "a") as f:
    f.write(f"bao {' '.join(a if not a.startswith('input=') else 'input=...' for a in args)} BAO_TOKEN={os.environ.get('BAO_TOKEN', '')}\n")
if os.environ.get("FAKE_BAO_FAIL"):
    sys.exit("fake bao: permission denied")
p = 2**255 - 19
q = 2**252 + 27742317777372353535851937790883648493
d = -121665 * pow(121666, p - 2, p) % p
def add(P, Q):
    A, B = (P[1] - P[0]) * (Q[1] - Q[0]) % p, (P[1] + P[0]) * (Q[1] + Q[0]) % p
    C, D = 2 * P[3] * Q[3] * d % p, 2 * P[2] * Q[2] % p
    E, F, G, H = B - A, D - C, D + C, B + A
    return (E * F, G * H, F * G, E * H)
def mul(s, P):
    Q = (0, 1, 1, 0)
    while s:
        if s & 1:
            Q = add(Q, P)
        P, s = add(P, P), s >> 1
    return Q
gy = 4 * pow(5, p - 2, p) % p
x2 = (gy * gy - 1) * pow(d * gy * gy + 1, p - 2, p)
gx = pow(x2, (p + 3) // 8, p)
if (gx * gx - x2) % p:
    gx = gx * pow(2, (p - 1) // 4, p) % p
if gx & 1:
    gx = p - gx
G = (gx, gy, 1, gx * gy % p)
def enc(P):
    zi = pow(P[2], p - 2, p)
    x, y = P[0] * zi % p, P[1] * zi % p
    return (y | ((x & 1) << 255)).to_bytes(32, "little")
h = hashlib.sha512(os.environ.get("FAKE_BAO_SEED", "seed").encode().ljust(32, b"\0")).digest()
a = (int.from_bytes(h[:32], "little") & ((1 << 254) - 8)) | (1 << 254)
def public_key():
    # The scalar multiplication is slow; only pubkey and signing need the key.
    return enc(mul(a, G))
def s(b):
    return struct.pack(">I", len(b)) + b
if args == ["pubkey"]:
    print("ssh-ed25519 " + base64.b64encode(s(b"ssh-ed25519") + s(public_key())).decode())
elif args[:3] == ["write", "-format=json", "auth/tailnet/login"]:
    with open(os.environ["FAKE_BAO_LOG"], "a") as f:
        f.write(f"stdin {sys.stdin.read()}\n")
    print(json.dumps({"auth": {"client_token": "hvs.tail", "lease_duration": int(os.environ.get("FAKE_BAO_TTL", "900"))}}))
elif args[:2] == ["write", "-format=json"] and args[2].startswith("transit/sign/"):
    msg = base64.b64decode(next(x for x in args if x.startswith("input="))[6:])
    r = int.from_bytes(hashlib.sha512(h[32:] + msg).digest(), "little") % q
    R = enc(mul(r, G))
    k = int.from_bytes(hashlib.sha512(R + public_key() + msg).digest(), "little") % q
    sig = R + ((r + k * a) % q).to_bytes(32, "little")
    print(json.dumps({"data": {"signature": "vault:v1:" + base64.b64encode(sig).decode(), "key_version": 1}}))
else:
    sys.exit(f"fake bao: unexpected {args}")
EOF
chmod +x "${ab}/bin/bao"
# Only these tools on PATH, so nothing here finds a real op, bao, or gh.
mkdir -p "${ab}/tools"
for t in env python3 ssh-keygen git sh; do ln -sf "$(command -v "${t}")" "${ab}/tools/${t}"; done
abenv() {
  env -i HOME="${work}" PATH="${ab}/bin:${ab}/tools" XDG_RUNTIME_DIR="${ab}/run" \
    AGENT_BROKER_URL="${broker_url}" FAKE_BAO_LOG="${ab}/bao.log" "$@"
}

# bao-tailnet-token
btt="${bin}/bao-tailnet-token"
broker_reset
: >"${ab}/bao.log"
expect "bao-tailnet-token prints OpenBao's token" "hvs.tail" "$(abenv "${btt}" 2>&1)"
expect "bao-tailnet-token asks agent-broker for a JWT" "POST /v1/token/openbao" "$(broker_log)"
contains "bao-tailnet-token logs in to auth/tailnet as agent-outpost" \
  "bao write -format=json auth/tailnet/login role=agent-outpost jwt=- BAO_TOKEN=" "$(cat "${ab}/bao.log")"
contains "bao-tailnet-token hands bao the JWT on stdin" "stdin jwt-1" "$(cat "${ab}/bao.log")"
expect "bao-tailnet-token keeps the JWT out of bao's arguments" "" "$(grep '^bao .*jwt-1' "${ab}/bao.log")"
abenv "${btt}" >/dev/null
expect "bao-tailnet-token reuses its cached token" "1" "$(broker_log | grep -c openbao)"
expect "bao-tailnet-token's cache is private" "600" "$(mode "${ab}/run/agent-broker/openbao-token.json")"
broker_reset
: >"${ab}/bao.log"
abenv env BAO_TAILNET_ROLE=other "${btt}" >/dev/null
contains "BAO_TAILNET_ROLE picks the role" "auth/tailnet/login role=other" "$(cat "${ab}/bao.log")"
broker_reset
abenv env FAKE_BAO_TTL=200 "${btt}" >/dev/null
abenv env FAKE_BAO_TTL=200 "${btt}" >/dev/null
expect "bao-tailnet-token doesn't cache a token about to expire" "2" "$(broker_log | grep -c openbao)"
broker_reset
echo "no openbao capability" >"${ab}/state/fail"
out="$(
  abenv "${btt}" 2>&1
  echo "exit=$?"
)"
contains "bao-tailnet-token reports the broker's refusal" 'agent-broker: HTTP 403: no openbao capability' "${out}"
contains "bao-tailnet-token fails when the broker refuses" "exit=1" "${out}"
broker_reset
out="$(
  abenv env FAKE_BAO_FAIL=1 "${btt}" 2>&1
  echo "exit=$?"
)"
contains "bao-tailnet-token reports a failed login" "OpenBao login (auth/tailnet, role agent-outpost) failed: fake bao: permission denied" "${out}"
expect "bao-tailnet-token caches nothing when the login fails" "no" "$([ -e "${ab}/run/agent-broker/openbao-token.json" ] && echo yes || echo no)"
broker_reset
abenv env -u XDG_RUNTIME_DIR TMPDIR="${ab}/run" "${btt}" >/dev/null
expect "bao-tailnet-token caches in TMPDIR without XDG_RUNTIME_DIR" "600" "$(mode "${ab}/run/agent-broker/openbao-token.json")"
broker_reset
contains "bao-tailnet-token says where bao comes from" "no bao: the dotfiles' Nix profile installs it" \
  "$(abenv PATH="${ab}/tools" "${btt}" 2>&1)"

# gh-broker-token
ght="${bin}/gh-broker-token"
broker_reset
expect "gh-broker-token prints the installation token" "ghs_1" "$(abenv "${ght}" 2>&1)"
expect "gh-broker-token asks for every granted repository" "POST /v1/github/token {}" "$(broker_log)"
expect "gh-broker-token reuses its cached token" "ghs_1" "$(abenv "${ght}" 2>&1)"
expect "gh-broker-token's cache is private" "600" "$(mode "${ab}/run/agent-broker/github-token.json")"
expect "gh-broker-token --repo asks for that repository alone" "ghs_2" "$(abenv "${ght}" --repo nlopez/homelab 2>&1)"
contains "gh-broker-token --repo sends the repository" 'POST /v1/github/token {"repos": ["nlopez/homelab"]}' "$(broker_log)"
expect "gh-broker-token caches a --repo token apart" "ghs_1" "$(abenv "${ght}" 2>&1)"
out="$(
  abenv "${ght}" --repo x/outside 2>&1
  echo "exit=$?"
)"
contains "gh-broker-token reports a repository outside the grant" "agent-broker: HTTP 403: x/outside isn't in this node's grant" "${out}"
contains "gh-broker-token fails for a repository outside the grant" "exit=1" "${out}"
contains "gh-broker-token rejects a malformed --repo" "exit=2" "$(
  abenv "${ght}" --repo homelab 2>&1
  echo "exit=$?"
)"
broker_reset
echo 240 >"${ab}/state/expires_in"
abenv "${ght}" >/dev/null
abenv "${ght}" >/dev/null
expect "gh-broker-token doesn't cache a token about to expire" "2" "$(broker_log | grep -c github)"
broker_reset
expect "gh-broker-token works without XDG_RUNTIME_DIR or TMPDIR" "ghs_1" "$(abenv env -u XDG_RUNTIME_DIR "${ght}" 2>&1)"
broker_reset
abenv env -u XDG_RUNTIME_DIR TMPDIR="${ab}/run" "${ght}" >/dev/null
expect "gh-broker-token caches in TMPDIR without XDG_RUNTIME_DIR" "600" "$(mode "${ab}/run/agent-broker/github-token.json")"

# git-credential-agent-broker is gh-broker-token's credential helper, from
# ~/.local/bin.
gcab() { abenv HOME="${work}/credhome" "${work}/credhome/.local/bin/git-credential-agent-broker" "$@" 2>&1; }
mkdir -p "${work}/credhome/.local/bin"
cp "${ght}" "${bin}/git-credential-agent-broker" "${work}/credhome/.local/bin/"
broker_reset
expect "git-credential-agent-broker answers for github.com" "username=x-access-token
password=ghs_1" "$(printf 'protocol=https\nhost=github.com\n\n' | gcab get)"
expect "git-credential-agent-broker leaves other hosts alone" "" \
  "$(printf 'protocol=https\nhost=example.com\n\n' | gcab get)"
printf 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_1\n\n' | gcab erase
expect "git-credential-agent-broker drops a token GitHub refused" "password=ghs_2" \
  "$(printf 'protocol=https\nhost=github.com\n\n' | gcab get | tail -1)"
printf 'protocol=https\nhost=github.com\nusername=x\npassword=other\n\n' | gcab erase
expect "git-credential-agent-broker keeps the cache when git erases another token" "password=ghs_2" \
  "$(printf 'protocol=https\nhost=github.com\n\n' | gcab get | tail -1)"
expect "git-credential-agent-broker's store does nothing" "" \
  "$(printf 'protocol=https\nhost=github.com\nusername=x\npassword=y\n\n' | gcab store)"

# The gh shim gives coding agents agent-broker's tokens, and never the login gh
# has stored: this gh prints the token it was given.
mkdir -p "${work}/realgh" "${work}/credhome/.local/bin/shims"
printf '#!/bin/sh\necho "token=${GH_TOKEN:-stored login}"\n' >"${work}/realgh/gh"
chmod +x "${work}/realgh/gh"
rendered home-mac dot_local/bin/shims/executable_gh.tmpl >"${work}/credhome/.local/bin/shims/gh"
chmod +x "${work}/credhome/.local/bin/shims/gh"
agent_gh() {
  (cd "${work}" && abenv HOME="${work}/credhome" GH_CONFIG_DIR="${work}/credhome/.local/state/gh/nlopez-agent" \
    PATH="${work}/credhome/.local/bin/shims:${work}/realgh:${ab}/tools:/usr/bin:/bin" \
    "${work}/credhome/.local/bin/shims/gh" "$@" 2>&1)
}
broker_reset
expect "an agent's gh gets a token for the target repository" "token=ghs_1" "$(agent_gh pr list -R nlopez/homelab)"
contains "an agent's gh asks for that repository alone" '{"repos": ["nlopez/homelab"]}' "$(broker_log)"
expect "an agent's gh gets the all-repository token for other repositories" "token=ghs_3" "$(agent_gh pr list -R x/outside)"
contains "an agent's gh without SilentShout42's token uses agent-broker's" "token=ghs_4" "$(agent_gh pr list -R SilentShout42/x 2>&1 | tail -1)"
broker_reset
echo "no github capability" >"${ab}/state/fail"
contains "an agent's gh without a broker token doesn't use the stored login" "token=no-agent-broker-token" "$(agent_gh pr list -R nlopez/homelab)"
out="$(
  agent_gh auth token
  echo "exit=$?"
)"
contains "an agent's gh auth token fails without a broker token" "exit=1" "${out}"
broker_reset

# git-ssh-sign-openbao builds signatures that the real ssh-keygen and git verify.
sign="${bin}/git-ssh-sign-openbao"
pub="$(FAKE_BAO_LOG=/dev/null "${ab}/bin/bao" pubkey)"
echo "${pub}" >"${ab}/key.pub"
echo "agent@example.com namespaces=\"git\" ${pub}" >"${ab}/allowed"
printf 'tree 0\n\nhello\n' >"${ab}/msg"
broker_reset
: >"${ab}/bao.log"
out="$(
  abenv BAO_TOKEN=hvs.given "${sign}" -Y sign -n git -f "${ab}/key.pub" -U "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao signs a file" "exit=0" "${out}"
contains "git-ssh-sign-openbao signs through transit/sign/nlopez-agent-git with BAO_TOKEN" \
  "bao write -format=json transit/sign/nlopez-agent-git input=... BAO_TOKEN=hvs.given" "$(cat "${ab}/bao.log")"
contains "ssh-keygen -Y verify accepts git-ssh-sign-openbao's signature" 'Good "git" signature for agent@example.com' \
  "$(ssh-keygen -Y verify -f "${ab}/allowed" -I agent@example.com -n git -s "${ab}/msg.sig" <"${ab}/msg" 2>&1)"
contains "ssh-keygen -Y verify rejects it for other content" "incorrect signature" \
  "$(echo tampered | ssh-keygen -Y verify -f "${ab}/allowed" -I agent@example.com -n git -s "${ab}/msg.sig" 2>&1)"
contains "ssh-keygen -Y verify rejects it in another namespace" "namespace does not match" \
  "$(ssh-keygen -Y verify -f "${ab}/allowed" -I agent@example.com -n file -s "${ab}/msg.sig" <"${ab}/msg" 2>&1)"
contains "git-ssh-sign-openbao signs stdin to stdout with sha256" 'Good "file" signature' \
  "$(
    abenv BAO_TOKEN=t "${sign}" -Y sign -n file -f "${ab}/key.pub" -O hashalg=sha256 <"${ab}/msg" >"${ab}/stdin.sig" 2>&1
    echo "agent@example.com ${pub}" >"${ab}/allowed-any"
    ssh-keygen -Y verify -f "${ab}/allowed-any" -I agent@example.com -n file -s "${ab}/stdin.sig" <"${ab}/msg" 2>&1
  )"
contains "git-ssh-sign-openbao passes other operations to ssh-keygen" 'Good "git" signature with ED25519 key' \
  "$(abenv "${sign}" -Y check-novalidate -n git -s "${ab}/msg.sig" <"${ab}/msg" 2>&1)"
broker_reset
: >"${ab}/bao.log"
abenv "${sign}" -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" >/dev/null 2>&1
contains "git-ssh-sign-openbao signs with bao-tailnet-token's token without BAO_TOKEN" \
  "transit/sign/nlopez-agent-git input=... BAO_TOKEN=hvs.tail" "$(cat "${ab}/bao.log")"
# The homelab dev shell's bao-tailnet-token can come first on PATH and fails
# outside a homelab checkout; another bao-tailnet-token comes later on PATH.
mkdir -p "${ab}/shadow" "${ab}/system" "${ab}/lone"
cat >"${ab}/shadow/bao-tailnet-token" <<EOF
#!/bin/sh
echo shadow >>"${ab}/shadow/log"
echo "bao-tailnet-token: run it inside the homelab repo" >&2
exit 2
EOF
cat >"${ab}/system/bao-tailnet-token" <<EOF
#!/bin/sh
exec python3 -I "${btt}" "\$@"
EOF
chmod +x "${ab}/shadow/bao-tailnet-token" "${ab}/system/bao-tailnet-token"
cp "${sign}" "${ab}/lone/git-ssh-sign-openbao"
shadowenv() { abenv PATH="${ab}/shadow:${ab}/system:${ab}/bin:${ab}/tools" "$@"; }
broker_reset
: >"${ab}/bao.log"
: >"${ab}/shadow/log"
out="$(
  shadowenv "${sign}" -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao signs with the bao-tailnet-token beside it" "exit=0" "${out}"
expect "git-ssh-sign-openbao with a sibling never runs a bao-tailnet-token on PATH" "" "$(cat "${ab}/shadow/log")"
broker_reset
: >"${ab}/bao.log"
out="$(
  shadowenv "${ab}/lone/git-ssh-sign-openbao" -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao without a sibling signs past a failing bao-tailnet-token on PATH" "exit=0" "${out}"
contains "git-ssh-sign-openbao without a sibling signs with the later bao-tailnet-token's token" \
  "transit/sign/nlopez-agent-git input=... BAO_TOKEN=hvs.tail" "$(cat "${ab}/bao.log")"
expect "git-ssh-sign-openbao without a sibling tried the failing bao-tailnet-token first" "shadow" "$(cat "${ab}/shadow/log")"
out="$(
  abenv PATH="${ab}/shadow:${ab}/bin:${ab}/tools" "${ab}/lone/git-ssh-sign-openbao" \
    -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao reports each bao-tailnet-token that failed" \
  "${ab}/shadow/bao-tailnet-token: bao-tailnet-token: run it inside the homelab repo" "${out}"
contains "git-ssh-sign-openbao fails when every bao-tailnet-token fails" "exit=1" "${out}"
out="$(
  abenv "${ab}/lone/git-ssh-sign-openbao" -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao says when there's no bao-tailnet-token" "there's no bao-tailnet-token" "${out}"
ssh-keygen -q -t ed25519 -N '' -C '' -f "${ab}/other"
rm -f "${ab}/msg.sig"
out="$(
  abenv BAO_TOKEN=t "${sign}" -Y sign -n git -f "${ab}/other.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao refuses a signingKey that isn't the transit key" "signature doesn't verify with ${ab}/other.pub" "${out}"
expect "git-ssh-sign-openbao writes no signature for the wrong key" "exit=1 no" "$(tail -1 <<<"${out}") $([ -e "${ab}/msg.sig" ] && echo yes || echo no)"
out="$(
  abenv BAO_TOKEN=t FAKE_BAO_FAIL=1 "${sign}" -Y sign -n git -f "${ab}/key.pub" "${ab}/msg" 2>&1
  echo "exit=$?"
)"
contains "git-ssh-sign-openbao reports a failed transit call" "transit/sign/nlopez-agent-git failed: fake bao: permission denied" "${out}"
expect "git-ssh-sign-openbao writes no signature when transit fails" "no" "$([ -e "${ab}/msg.sig" ] && echo yes || echo no)"
contains "git-ssh-sign-openbao wants an ed25519 public key" "isn't an ssh-ed25519 public key" \
  "$(abenv BAO_TOKEN=t "${sign}" -Y sign -n git -f "${ab}/msg" "${ab}/msg" 2>&1)"
contains "git-ssh-sign-openbao reads the rendered nlopez-agent-transit.pub as an ed25519 key" \
  "signature doesn't verify with ${work}/nlopez-agent-transit.pub" \
  "$(abenv BAO_TOKEN=t "${sign}" -Y sign -n git -f "${work}/nlopez-agent-transit.pub" "${ab}/msg" 2>&1)"
# git itself signs a commit and a tag with it and verifies both.
gs="${ab}/git"
git init -q "${gs}"
gsgit() {
  abenv BAO_TOKEN=t GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -C "${gs}" -c user.name=agent -c user.email=agent@example.com \
    -c gpg.format=ssh -c gpg.ssh.program="${sign}" -c user.signingKey="key::${pub}" \
    -c gpg.ssh.allowedSignersFile="${ab}/allowed" "$@" 2>&1
}
gsgit commit -q -S --allow-empty -m signed >/dev/null
contains "git verifies a commit git-ssh-sign-openbao signed" 'Good "git" signature for agent@example.com' "$(gsgit verify-commit HEAD)"
gsgit tag -s -m signed v1 >/dev/null
contains "git verifies a tag git-ssh-sign-openbao signed" 'Good "git" signature for agent@example.com' "$(gsgit verify-tag v1)"

# The gh shim for a coding agent, in front of a fake gh that knows one personal
# login (made-up account "hobby") and SilentShout42's agent login, and prints the
# token it would use. A fake gh-broker-token names the repository it was asked for.
gs="${work}/gh-shim"
mkdir -p "${gs}/shims" "${gs}/bin" "${gs}/home/.config/gh" "${gs}/home/.local/state/gh/silentshout42-agent" "${gs}/home/.local/bin"
rendered home-mac dot_local/bin/shims/executable_gh.tmpl >"${gs}/shims/gh"
cat >"${gs}/bin/gh" <<'EOF'
#!/bin/sh
if [ -n "${BASH_ENV:-}" ] && [ -r "$BASH_ENV" ]; then
  # Simulate a Nix bash-wrapped gh sourcing BASH_ENV on startup.
  . "$BASH_ENV"
fi
if [ "$1 $2" = "auth token" ]; then
  for u in "$@"; do :; done
  case "${GH_CONFIG_DIR:-personal}:$u" in
    personal:hobby|personal:nlopez|*/silentshout42-agent:SilentShout42)
      [ "$u" = nlopez ] && [ -n "${FAKE_NO_NLOPEZ:-}" ] && exit 1
      echo "token-$u" ;;
    *) exit 1 ;;
  esac
  exit
fi
echo "${GH_TOKEN:-none}"
EOF
printf '#!/bin/sh\necho "broker-${2:-all}"\n' >"${gs}/home/.local/bin/gh-broker-token"
cat >"${gs}/fake-bash-env.sh" <<EOF
: "\${GH_CONFIG_DIR:=${gs}/home/.local/state/gh/nlopez-agent}"
export GH_CONFIG_DIR
EOF
chmod +x "${gs}/shims/gh" "${gs}/bin/gh" "${gs}/home/.local/bin/gh-broker-token"
touch "${gs}/home/.local/state/gh/silentshout42-agent/hosts.yml"
printf '%s\n' "hobbyorg hobby" "nologin missing" "kamotimestamps SilentShout42" >"${gs}/home/.config/gh/owner-accounts"
agentgh() { # agentgh <arg>...: the shim as a coding agent runs it, outside any repo
  (cd "${gs}" && env -i HOME="${gs}/home" PATH="${gs}/shims:${gs}/bin:/usr/bin:/bin" GIT_CEILING_DIRECTORIES="${work}" \
    BASH_ENV="${gs}/fake-bash-env.sh" GH_CONFIG_DIR="${gs}/home/.local/state/gh/nlopez-agent" "${gs}/shims/gh" "$@" 2>&1)
}
expect "an agent's gh uses the routed account's login for its owner" "token-hobby" "$(agentgh pr list -R HobbyOrg/repo)"
expect "an agent's gh api uses the routed account's login for its owner" "token-hobby" "$(agentgh api repos/hobbyorg/repo/pulls)"
expect "an agent's gh uses nlopez's stored login for nlopez/dotfiles" "token-nlopez" "$(agentgh pr list -R NLopez/Dotfiles)"
expect "an agent's gh api uses nlopez's stored login for nlopez/dotfiles" "token-nlopez" "$(agentgh api repos/nlopez/dotfiles/commits)"
expect "an agent's gh still uses agent-broker for other nlopez repos" "broker-nlopez/homelab" "$(agentgh pr list -R nlopez/homelab)"
expect "an agent's gh uses agent-broker's token for other owners" "broker-someone/repo" "$(agentgh pr list -R someone/repo)"
expect "an agent's gh uses agent-broker's token for owners routed to SilentShout42" "broker-kamotimestamps/repo" "$(agentgh pr list -R kamotimestamps/repo)"
expect "an agent's gh uses SilentShout42's agent token in its repos" "token-SilentShout42" "$(agentgh pr list -R silentshout42/repo)"
out="$(agentgh pr list -R nologin/repo)"
contains "an agent's gh warns when the routed account has no login" "which has no stored gh token" "${out}"
contains "and falls back to agent-broker's token" "broker-nologin/repo" "${out}"
out="$(cd "${gs}" && env -i HOME="${gs}/home" PATH="${gs}/shims:${gs}/bin:/usr/bin:/bin" GIT_CEILING_DIRECTORIES="${work}" \
  FAKE_NO_NLOPEZ=1 GH_CONFIG_DIR="${gs}/home/.local/state/gh/nlopez-agent" "${gs}/shims/gh" pr list -R nlopez/dotfiles 2>&1)"
contains "an agent's gh warns when nlopez has no login for direct_repos" "which has no stored gh token" "${out}"
contains "and falls back to agent-broker's token for direct_repos" "broker-nlopez/dotfiles" "${out}"

# Inside an nlopez/dotfiles clone, git's credential helper gets nlopez's token
# on home-mac, and agent-broker's on agent-linux (which holds no personal login).
git init -q "${gs}/dotfiles"
git -C "${gs}/dotfiles" remote add origin https://github.com/nlopez/dotfiles.git
expect "an agent's git credential lookup in nlopez/dotfiles uses nlopez's login" "token-nlopez" \
  "$(cd "${gs}/dotfiles" && env -i HOME="${gs}/home" PATH="${gs}/shims:${gs}/bin:/usr/bin:/bin" GIT_CONFIG_NOSYSTEM=1 \
    BASH_ENV="${gs}/fake-bash-env.sh" GH_CONFIG_DIR="${gs}/home/.local/state/gh/nlopez-agent" "${gs}/shims/gh" auth git-credential get 2>&1)"
rendered agent-linux dot_local/bin/shims/executable_gh.tmpl >"${gs}/shims/gh-agent-linux"
chmod +x "${gs}/shims/gh-agent-linux"
expect "an agent-linux gh still uses agent-broker for nlopez/dotfiles" "broker-nlopez/dotfiles" \
  "$(cd "${gs}/dotfiles" && env -i HOME="${gs}/home" PATH="${gs}/shims:${gs}/bin:/usr/bin:/bin" GIT_CONFIG_NOSYSTEM=1 \
    "${gs}/shims/gh-agent-linux" auth git-credential get 2>&1)"

# In a clone of someone else's repo, gh uses the account of the repo's git identity.
idgh() { # idgh <username> <GH_CONFIG_DIR or ""> <arg>...
  local user=$1 dir=$2
  shift 2
  git -C "${gs}/clone" config credential.https://github.com.username "${user}"
  (cd "${gs}/clone" && env -i HOME="${gs}/home" PATH="${gs}/shims:${gs}/bin:/usr/bin:/bin" GIT_CONFIG_NOSYSTEM=1 \
    ${dir:+GH_CONFIG_DIR="${dir}"} "${gs}/shims/gh" "$@" 2>&1)
}
git init -q "${gs}/clone"
git -C "${gs}/clone" remote add origin https://github.com/upstream/repo
agentdir="${gs}/home/.local/state/gh/nlopez-agent"
expect "an agent's gh follows the clone's git identity" "token-hobby" "$(idgh hobby "${agentdir}" pr create)"
expect "a person's gh follows the clone's git identity" "token-hobby" "$(idgh hobby "" pr create)"
expect "and for -R of an unlisted owner" "token-hobby" "$(idgh hobby "" pr list -R someone/repo)"
expect "but not for nlopez's repos" "broker-nlopez/repo" "$(idgh hobby "${agentdir}" pr list -R nlopez/repo)"
expect "nor for an identity owner-accounts doesn't list" "broker-upstream/repo" "$(idgh stranger "${agentdir}" pr create)"
expect "nor for SilentShout42's" "broker-upstream/repo" "$(idgh SilentShout42 "${agentdir}" pr create)"
contains "gh warns when the identity's account has no login" "which has no stored gh token" "$(idgh missing "" pr create)"

# With a real bao on PATH, sign through a dev server's transit engine, so the
# reply format is OpenBao's own.
if real_bao="$(command -v bao)"; then
  # A dev server hands its root token to the CLI token helper, which the
  # caller's BAO_CONFIG_PATH or VAULT_CONFIG_PATH can point at a real keyring,
  # and which otherwise writes ~/.vault-token. So it runs with its own HOME and
  # none of the caller's BAO_ or VAULT_ variables, -dev-no-store-token, and a
  # helper that records any call.
  realhome="${ab}/realhome"
  mkdir -p "${realhome}"
  printf '#!/bin/sh\necho "$1" >>"%s"\ncat >/dev/null\n' "${realhome}/helper-calls" >"${realhome}/token-helper"
  chmod +x "${realhome}/token-helper"
  echo "token_helper = \"${realhome}/token-helper\"" >"${realhome}/config.hcl"
  realenv=(env -i HOME="${realhome}" PATH="${PATH}" BAO_CONFIG_PATH="${realhome}/config.hcl")
  port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
  "${realenv[@]}" "${real_bao}" server -dev -dev-no-store-token -dev-root-token-id=root -dev-listen-address="127.0.0.1:${port}" >"${ab}/bao-server.log" 2>&1 &
  bao_pid=$!
  realbao() { "${realenv[@]}" BAO_ADDR="http://127.0.0.1:${port}" BAO_TOKEN=root "$@"; }
  for _ in $(seq 100); do
    realbao "${real_bao}" status >/dev/null 2>&1 && break
    sleep 0.1
  done
  realbao "${real_bao}" secrets enable transit >/dev/null
  realbao "${real_bao}" write -f transit/keys/nlopez-agent-git type=ed25519 >/dev/null
  raw="$(realbao "${real_bao}" read -field=keys transit/keys/nlopez-agent-git -format=json | python3 -c 'import json,sys; print(json.load(sys.stdin)["1"]["public_key"])')"
  real_pub="ssh-ed25519 $(python3 -c 'import base64,struct,sys; r=base64.b64decode(sys.argv[1]); s=lambda b: struct.pack(">I",len(b))+b; print(base64.b64encode(s(b"ssh-ed25519")+s(r)).decode())' "${raw}")"
  echo "${real_pub}" >"${ab}/real.pub"
  echo "agent@example.com namespaces=\"git\" ${real_pub}" >"${ab}/real-allowed"
  rm -f "${ab}/msg.sig"
  realbao env PATH="$(dirname "${real_bao}"):${PATH}" "${sign}" -Y sign -n git -f "${ab}/real.pub" "${ab}/msg" >/dev/null 2>&1
  contains "ssh-keygen -Y verify accepts a signature from OpenBao's own transit engine" 'Good "git" signature for agent@example.com' \
    "$(ssh-keygen -Y verify -f "${ab}/real-allowed" -I agent@example.com -n git -s "${ab}/msg.sig" <"${ab}/msg" 2>&1)"
  expect "the OpenBao dev server never calls the token helper" "" "$(cat "${realhome}/helper-calls" 2>/dev/null)"
  expect "the OpenBao dev server writes no .vault-token" "" "$([ ! -e "${realhome}/.vault-token" ] || echo exists)"
else
  echo "skip git-ssh-sign-openbao against a real OpenBao: no bao on PATH"
fi

finish
