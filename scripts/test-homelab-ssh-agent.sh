#!/usr/bin/env bash
# Tests home/dot_local/libexec/executable_homelab-ssh-agent against a fake
# OpenBao on localhost whose ssh-nas CA is a real ssh-keygen CA: which tokens it
# tries, in what order, and what it says when none works. Then the rendered
# ~/.ssh/config's homelab hosts, through ssh -G, against the homelab repo's pins.
# shellcheck disable=SC2001,SC2016 # sed prefixes lines; literal $ in sed and jq
set -uo pipefail

# homelab-ssh-agent and ~/.ssh/config are deployed to macOS and Linux only
# (Windows gets AppData alone), and the rendered config is the host's.
case ${OSTYPE} in
msys | cygwin)
  echo "skip on Windows: homelab-ssh-agent and ~/.ssh/config are for macOS and Linux"
  exit 0
  ;;
esac

repo="${BASH_SOURCE[0]%/*}/.."
repo="$(cd "${repo}" && pwd)"
src="${repo}/$(cat "${repo}/.chezmoiroot")"
work="$(mktemp -d)"
server_pid=
cleanup() {
  [ -z "${server_pid}" ] || kill "${server_pid}" 2>/dev/null
  rm -rf "${work}"
}
trap cleanup EXIT
failures=0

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

# The script in ~/.local/libexec, its bao-tailnet-token in ~/.local/bin, and a
# PATH of only the tools it needs, so the machine's own bao-tailnet-token and
# keyring stay out of it.
home="${work}/home"
agent="${home}/.local/libexec/homelab-ssh-agent"
mkdir -p "${home}/.local/libexec" "${home}/.local/bin" "${work}/tools" "${work}/fake" "${work}/shadow" "${work}/later"
cp "${src}/dot_local/libexec/executable_homelab-ssh-agent" "${agent}"
chmod +x "${agent}"
for t in bash env jq curl ssh-keygen realpath dirname mkdir chmod mktemp mv rm find sed cut tr uname cat; do
  ln -s "$(command -v "${t}")" "${work}/tools/${t}"
done
# Fake keyring and Keychain: they hold FAKE_STORED when it's set.
cat >"${work}/fake/keyctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
get_persistent) echo 100 ;;
search) [ -n "${FAKE_STORED:-}" ] && echo 200 ;;
pipe) printf '%s' "${FAKE_STORED}" ;;
*) exit 1 ;;
esac
EOF
cat >"${work}/fake/security" <<'EOF'
#!/usr/bin/env bash
[ -n "${FAKE_STORED:-}" ] && echo "${FAKE_STORED}"
EOF
chmod +x "${work}/fake/keyctl" "${work}/fake/security"
# tailnet_token <path> <token or "fail">: a bao-tailnet-token that logs its runs.
tailnet_token() {
  if [ "$2" = fail ]; then
    printf '#!/usr/bin/env bash\necho %s >>"%s"\necho "bao-tailnet-token: run it inside the homelab repo" >&2\nexit 2\n' "$1" "${work}/runs" >"$1"
  else
    printf '#!/usr/bin/env bash\necho %s >>"%s"\necho %s\n' "$1" "${work}/runs" "$2" >"$1"
  fi
  chmod +x "$1"
}

# The fake OpenBao signs for the token "good" and logs every token it sees.
ssh-keygen -q -t ed25519 -N '' -C '' -f "${work}/ca"
cat >"${work}/bao.py" <<'EOF'
import http.server, json, os, subprocess, sys, tempfile
work = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        token = self.headers.get("X-Vault-Token", "")
        with open(os.path.join(work, "bao.log"), "a") as f:
            f.write(f"{self.path} {token} {body.get('valid_principals')}\n")
        if token != "good":
            code, reply = 403, {"errors": ["permission denied"]}
        else:
            with tempfile.TemporaryDirectory() as d:
                with open(os.path.join(d, "k.pub"), "w") as f:
                    f.write(body["public_key"])
                subprocess.run(["ssh-keygen", "-q", "-s", os.path.join(work, "ca"), "-I", "id", "-n",
                                body["valid_principals"], "-V", "+30m", os.path.join(d, "k.pub")], check=True)
                code, reply = 200, {"data": {"signed_key": open(os.path.join(d, "k-cert.pub")).read()}}
        out = json.dumps(reply).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(os.path.join(work, "port"), "w").write(str(s.server_address[1]))
s.serve_forever()
EOF
python3 -I "${work}/bao.py" "${work}" &
server_pid=$!
for _ in $(seq 100); do
  [ -s "${work}/port" ] && break
  sleep 0.1
done
addr="http://127.0.0.1:$(cat "${work}/port")"

key="${work}/cache/agent-ro"
# run [VAR=value...]: signs with no certificate yet, under a minimal
# environment; prints its stderr and "exit=N".
run() {
  rm -rf "${work}/cache"
  : >"${work}/bao.log"
  : >"${work}/runs"
  env -i HOME="${home}" USER=agent BAO_ADDR="${addr}" \
    PATH="${work}/fake:${work}/shadow:${work}/later:${work}/tools" "$@" "${agent}" cert "${key}" 2>&1
  echo "exit=$?"
}
tokens() { cut -d' ' -f2 "${work}/bao.log" | tr '\n' ' '; }
signed() { ssh-keygen -Lf "${key}-cert.pub" 2>/dev/null | grep -A1 Principals | tail -1 | tr -d ' '; }

tailnet_token "${home}/.local/bin/bao-tailnet-token" good
out="$(run BAO_TOKEN=good)"
expect "BAO_TOKEN signs quietly" "exit=0" "${out}"
expect "BAO_TOKEN's certificate is agent-ro's" "agent-ro" "$(signed)"
expect "the request goes to ssh-nas/sign/nas-readonly for agent-ro" "/v1/ssh-nas/sign/nas-readonly good agent-ro" "$(cat "${work}/bao.log")"
expect "a working BAO_TOKEN runs no bao-tailnet-token" "" "$(cat "${work}/runs")"
: >"${work}/bao.log"
out="$(env -i HOME="${home}" BAO_ADDR="${addr}" PATH="${work}/fake:${work}/tools" BAO_TOKEN=bad "${agent}" cert "${key}" 2>&1; echo "exit=$?")"
expect "a fresh certificate asks OpenBao nothing" "exit=0" "${out}"
expect "a fresh certificate sends no token" "" "$(cat "${work}/bao.log")"

out="$(run FAKE_STORED=good)"
expect "the stored token signs" "exit=0 agent-ro" "${out} $(signed)"
expect "a working stored token runs no bao-tailnet-token" "" "$(cat "${work}/runs")"

out="$(run FAKE_STORED=bogus)"
expect "a refused stored token falls to bao-tailnet-token, quietly" "exit=0 agent-ro" "${out} $(signed)"
expect "it tried the stored token, then bao-tailnet-token's" "bogus good " "$(tokens)"
expect "it ran the bao-tailnet-token in ~/.local/bin" "${home}/.local/bin/bao-tailnet-token" "$(cat "${work}/runs")"

out="$(run BAO_TOKEN=bad FAKE_STORED=bogus)"
expect "a refused BAO_TOKEN falls to the stored token, then bao-tailnet-token" "exit=0 bad bogus good " "${out} $(tokens)"

# Without the copy in ~/.local/bin: the homelab dev shell's copy on PATH fails,
# a later one works; the same script reached through a symlinked PATH entry
# runs once.
rm "${home}/.local/bin/bao-tailnet-token"
tailnet_token "${work}/shadow/bao-tailnet-token" fail
tailnet_token "${work}/later/bao-tailnet-token" good
ln -s "${work}/later" "${work}/later-link"
out="$(run PATH="${work}/fake:${work}/shadow:${work}/later:${work}/later-link:${work}/tools")"
expect "a failing bao-tailnet-token on PATH falls to a later one" "exit=0 agent-ro" "${out} $(signed)"
expect "each bao-tailnet-token runs once, in PATH order" "${work}/shadow/bao-tailnet-token ${work}/later/bao-tailnet-token" "$(tr '\n' ' ' <"${work}/runs" | sed 's/ $//')"

tailnet_token "${work}/later/bao-tailnet-token" bad
out="$(run FAKE_STORED=bogus)"
contains "every token failing says so" "ssh: OpenBao didn't sign an agent-ro certificate with any token" "${out}"
contains "it names agent-broker for outposts" "bao-tailnet-token gets one from agent-broker" "${out}"
contains "it reports the stored token's refusal" "  bao-login's stored token: permission denied" "${out}"
contains "it reports the failed bao-tailnet-token" "  ${work}/shadow/bao-tailnet-token: bao-tailnet-token: run it inside the homelab repo" "${out}"
contains "it reports the refused bao-tailnet-token's token" "  ${work}/later/bao-tailnet-token: permission denied" "${out}"
contains "cert still succeeds, so the agent's ssh settings apply" "exit=0" "${out}"
expect "no token value reaches the message" "" "$(grep -E 'bogus|bad' <<<"${out}")"
expect "a failed signing leaves no certificate or temporary directory" "" "$(ls -A "${work}/cache")"

rm "${work}/shadow/bao-tailnet-token" "${work}/later/bao-tailnet-token"
out="$(run)"
contains "no token at all says so" "ssh: no OpenBao token for an agent-ro certificate: on an outpost, bao-tailnet-token" "${out}"
expect "no token at all asks OpenBao nothing" "" "$(cat "${work}/bao.log")"

out="$(run BAO_TOKEN=good BAO_ADDR=http://127.0.0.1:1)"
contains "an unreachable OpenBao reports curl's error" "BAO_TOKEN: curl: (7)" "${out}"

# ~/.ssh/config, rendered, against the homelab repo's ssh/known_hosts, which
# an agent's ssh checks host keys against (StrictHostKeyChecking yes), so an
# agent can only reach a pinned name. Each line pins one host's names. In an
# agent's ssh, every name of a NAS or knode, and the bare name of its tailnet
# name, takes agent-ro's settings and dials a pinned name; every other name,
# and every LAN address, is refused. In the operator's ssh, where the agent test never passes and
# nothing runs, each takes nlopez-local and dials the name (a bare name, its
# tailnet name). Raw tailnet addresses are skipped: no block names them.
known_hosts="${HOME}/src/github.com/nlopez/homelab/ssh/known_hosts"
tailnet="$(chezmoi -S "${src}" execute-template --no-tty '{{ .tailnet }}')"
chezmoi -S "${src}" execute-template --no-tty \
  <"${src}/dot_ssh/modify_config.tmpl" >"${work}/modify_config"
printf '#!/usr/bin/env bash\necho "$*" >>"%s"\n' "${work}/stub.log" >"${work}/stub-agent"
chmod +x "${work}/stub-agent"
bash "${work}/modify_config" </dev/null |
  sed "s|~/.local/libexec/homelab-ssh-agent|${work}/stub-agent|" >"${work}/ssh_config"
# The operator's config: the agent test without its outpost account clause,
# which holds wherever this runs as agent.
sed 's/ -o $(id -un) = agent//' "${work}/ssh_config" >"${work}/ssh_config.operator"
# sshg <config> <name> [VAR=value...]: user, hostname, identityagent,
# proxycommand, and what the stub homelab-ssh-agent ran.
sshg() {
  local config=$1 name=$2
  shift 2
  : >"${work}/stub.log"
  env -u CLAUDECODE "$@" ssh -G -F "${config}" "${name}" 2>/dev/null |
    awk '$1 == "user" { u = $2 } $1 == "hostname" { h = $2 } $1 == "identityagent" { a = $2 }
      $1 == "proxycommand" { $1 = ""; p = substr($0, 2) } END { print u, h, a, (p == "" ? "-" : p) }'
  echo "| $(cat "${work}/stub.log")"
}
oneline() { tr '\n' ' ' | sed 's/ $//'; }
operator_agent="$(sshg "${work}/ssh_config.operator" github.com | head -1 | cut -d' ' -f3)"
if [ -f "${known_hosts}" ]; then
  pinned="$(grep -v '^#' "${known_hosts}" | cut -d' ' -f1 | tr ',' '\n' | sort -u)"
  while read -r line; do
    case "${line}" in
    nas*) mode=certificate ;;
    knode*) mode=tailscale-ssh ;;
    *) mode=refused ;;
    esac
    names=()
    for n in $(tr ',' '\n' <<<"${line}" | grep -Ev '^(100\.|fd7a:)'); do
      names+=("${n}")
      [ "${n}" = "${n%".${tailnet}"}" ] || names+=("${n%".${tailnet}"}")
    done
    for n in "${names[@]}"; do
      dial="${n}"
      [ "${n}" != "${n%%.*}" ] || dial="${n}.${tailnet}"
      m="${mode}"
      case "${n}" in 192.168.*) m=refused ;; esac
      case "${m}" in
      certificate) want="agent-ro ${dial} none - | cert ${HOME}/.cache/homelab/ssh/agent-ro" ;;
      tailscale-ssh) want="agent-ro ${dial} none - | " ;;
      *) want="nlopez-local ${dial} ${operator_agent} ${work}/stub-agent refuse %n | " ;;
      esac
      got="$(sshg "${work}/ssh_config" "${n}" CLAUDECODE=1 | oneline)"
      expect "an agent's ssh ${n} (${m})" "${want}" "${got}"
      if [ "${m}" != refused ]; then
        host="$(cut -d' ' -f2 <<<"${got}")"
        expect "an agent's ssh ${n} dials a pinned name" "${host}" "$(grep -Fx -- "${host}" <<<"${pinned}")"
      fi
      expect "the operator's ssh ${n} is nlopez-local's and runs nothing" "nlopez-local ${dial} ${operator_agent} - | " \
        "$(sshg "${work}/ssh_config.operator" "${n}" | oneline)"
    done
  done < <(grep -v '^#' "${known_hosts}" | cut -d' ' -f1 | sort -u)
else
  echo "skip the homelab repo's pins: no ${known_hosts}"
fi

for n in 192.168.222.1 192.168.239.254; do
  expect "an agent's ssh ${n}, a LAN address, is refused" "nlopez-local ${n} ${operator_agent} ${work}/stub-agent refuse %n | " \
    "$(sshg "${work}/ssh_config" "${n}" CLAUDECODE=1 | oneline)"
done

# The homelab blocks leave other hosts alone: github.com, and the machines in
# .chezmoidata/machines.yaml, whose ssh_user applies to their bare and .local
# names.
expect "an agent's ssh github.com is untouched" "git github.com ${operator_agent} - | " \
  "$(sshg "${work}/ssh_config" github.com CLAUDECODE=1 | oneline)"
while IFS='|' read -r name user; do
  for n in "${name}" "${name}.local" "${name}.${tailnet}"; do
    [ "${n}" != "${name}.${tailnet}" ] || user=
    for config in ssh_config ssh_config.operator; do
      expect "${config}: ${n} keeps its user and name" "${user:-nlopez} ${n} ${operator_agent} - | " \
        "$(sshg "${work}/${config}" "${n}" CLAUDECODE=1 | oneline)"
    done
  done
done < <(chezmoi -S "${src}" execute-template --no-tty '{{ .machine_meta | toJson }}' |
  jq -r 'to_entries[] | [.key, .value.ssh_user // ""] | join("|")')

echo
if [ "${failures}" -gt 0 ]; then
  echo "${failures} failed"
  exit 1
fi
echo "all passed"
