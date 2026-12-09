#!/usr/bin/env bash
# Renders this chezmoi source tree into a disposable home directory and
# collects evidence there. It never writes to the real ~ and never runs
# chezmoi scripts.
#
#   verify-dotfiles.sh doctor
#   verify-dotfiles.sh render  <run-dir>
#   verify-dotfiles.sh seed    <run-dir> <target-relative-to-home>...
#   verify-dotfiles.sh script  <run-dir> <source-script-path>
#   verify-dotfiles.sh diff    <run-dir> <target-relative-to-home>...
#   verify-dotfiles.sh fleet   <run-dir> [<base-ref>]
#   verify-dotfiles.sh cleanup <run-dir>
#   verify-dotfiles.sh nix-eval
#   verify-dotfiles.sh nix-build
#
# <run-dir> holds home/ (the sandbox ~), state.boltdb (sandbox chezmoi
# state), fleet/ (per-kind renders), and evidence/ (logs and rendered files
# kept after cleanup).

set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REAL_STATE="$HOME/.config/chezmoi/chezmoistate.boltdb"
export CHEZMOI_SKIP_SECRETS=1

die() {
	echo "verify: $*" >&2
	exit 1
}

need_run() {
	[[ -n "${1:-}" ]] || die "missing <run-dir>"
	[[ "$1" = /* ]] || die "<run-dir> must be absolute: $1"
	case "$1" in "$HOME" | "$HOME/" | "$SRC" | "$SRC"/*) die "<run-dir> must not be ~ or the source tree: $1" ;; esac
	mkdir -p "$1/home" "$1/evidence"
}

state_mtime() { stat -c '%Y' "$REAL_STATE" 2>/dev/null || stat -f '%m' "$REAL_STATE" 2>/dev/null || echo none; }

log() { tee -a "$RUN/evidence/transcript.log"; }

# Every kind of machine this repo deploys to (.chezmoidata/kinds.yaml in this
# tree): kind os arch headless. Macs render as arm64, others amd64.
# shellcheck disable=SC2016 # the template is for chezmoi, not the shell
fleet_kinds() {
	chezmoi -S "$SRC" execute-template --no-tty '{{- range $name, $k := .kinds -}}
{{ $name }} {{ $k.os }} {{ ternary "arm64" "amd64" (eq $k.os "darwin") }} {{ $k.headless }}
{{ end -}}'
}

# --override-data JSON for one kind: the data .chezmoi.toml.tmpl derives from
# it, with encryption off so nothing decrypts.
fleet_data() {
	local kind=$1 os=$2 arch=$3 headless=$4
	# Linux templates read .chezmoi.osRelease.id, which a macOS host lacks. The
	# accounts on NixOS outposts render as NixOS, other Linux kinds as Ubuntu.
	local osrelease=""
	if [[ $os == linux ]]; then
		case $kind in
		agent-linux | outpost-admin) osrelease=',"osRelease":{"id":"nixos"}' ;;
		*) osrelease=',"osRelease":{"id":"ubuntu"}' ;;
		esac
	fi
	printf '{"chezmoi":{"os":"%s","arch":"%s"%s},"kind":"%s","headless":%s,"encryption":false}' \
		"$os" "$arch" "$osrelease" "$kind" "$headless"
}

# fleet_render <tree-root> <out-dir>: for each kind, write <kind>.sums, one
# "sha256  path" line per deployed target, per deployed script name, and per
# rendered script source. Paths under <tree-root> are masked as @SRC@ so two
# checkouts compare equal. A script that fails to render records its error.
fleet_render() {
	local root=$1 out=$2 src kind os arch headless data dir s rel dest
	src="$root/$(cat "$root/.chezmoiroot")"
	dest="$out/.dest"
	mkdir -p "$dest"
	while read -r kind os arch headless; do
		data="$(fleet_data "$kind" "$os" "$arch" "$headless")"
		dir="$out/$kind"
		mkdir -p "$dir/targets" "$dir/scripts"
		local -a cz=(chezmoi -S "$src" -W "$root" -D "$dest" --persistent-state "$out/state.boltdb" --no-tty --override-data "$data")
		"${cz[@]}" archive --exclude=scripts,externals --format=tar 2>"$dir/chezmoi.err" | tar -mxf - -C "$dir/targets" ||
			echo "fleet: $kind archive failed; see $dir/chezmoi.err"
		"${cz[@]}" managed --include=scripts >"$dir/scripts.list" 2>>"$dir/chezmoi.err" ||
			echo "fleet: $kind managed failed; see $dir/chezmoi.err"
		find "$src/.chezmoiscripts" -type f | sort | while read -r s; do
			rel="${s#"$src/"}"
			case "$rel" in
			.chezmoiscripts/darwin/* | .chezmoiscripts/linux/* | .chezmoiscripts/windows/*)
				[[ $rel == .chezmoiscripts/$os/* ]] || continue ;;
			*) [[ $os == windows ]] && continue ;;
			esac
			mkdir -p "$(dirname "$dir/scripts/$rel")"
			if [[ $s == *.tmpl ]]; then
				if ! err="$({ "${cz[@]}" execute-template <"$s" >"$dir/scripts/${rel%.tmpl}"; } 2>&1)"; then
					printf 'RENDER ERROR: %s\n' "$(grep -m1 . <<<"$err")" >"$dir/scripts/${rel%.tmpl}"
				fi
			else
				cp "$s" "$dir/scripts/$rel"
			fi
		done
		(
			cd "$dir"
			{
				find targets scripts \( -type f -o -type l \) | sort | while read -r f; do
					if [[ -L $f ]]; then
						printf 'link:%s  %s\n' "$(readlink "$f" | sed "s|$root|@SRC@|g")" "$f"
					else
						printf '%s  %s\n' "$(sed "s|$root|@SRC@|g" "$f" | sha256sum | cut -d' ' -f1)" "$f"
					fi
				done
				sed 's/^/deployed  /' scripts.list
			} >"$out/$kind.sums"
		)
		printf 'fleet: %-11s %3s targets, %2s scripts deployed, %2s script render errors\n' "$kind" \
			"$(grep -c '  targets/' "$out/$kind.sums")" "$(grep -c '^deployed ' "$out/$kind.sums")" \
			"$(grep -rl '^RENDER ERROR:' "$dir/scripts" 2>/dev/null | wc -l | tr -d ' ')"
	done < <(fleet_kinds)
}

cmd="${1:-}"
shift || true

case "$cmd" in
doctor)
	echo "source:   $SRC"
	[[ -f "$SRC/.chezmoiroot" ]] || die "not a chezmoi source tree (no .chezmoiroot)"
	echo "root:     $SRC/$(cat "$SRC/.chezmoiroot")"
	echo "commit:   $(git -C "$SRC" rev-parse --short HEAD) on $(git -C "$SRC" rev-parse --abbrev-ref HEAD)"
	echo "dirty:    $(git -C "$SRC" status --porcelain | wc -l | tr -d ' ') paths"
	echo "chezmoi:  $(chezmoi --version | head -1)"
	[[ -f "$HOME/.config/chezmoi/chezmoi.toml" ]] || die "no ~/.config/chezmoi/chezmoi.toml; templates need its data"
	chezmoi data -S "$SRC" --format json >/dev/null || die "chezmoi data failed to render"
	echo "data:     ok ($(chezmoi data -S "$SRC" --format json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(", ".join(k+"="+str(d.get(k)) for k in ("kind","headless")))'))"
	echo "managed:  $(chezmoi managed -S "$SRC" --exclude=scripts,externals | wc -l | tr -d ' ') targets"
	echo "doctor:   ok"
	;;

render)
	RUN="${1:-}"
	need_run "$RUN"
	before="$(state_mtime)"
	echo "\$ chezmoi apply -S $SRC -D $RUN/home --exclude=scripts,externals" | log
	status=0
	chezmoi apply -S "$SRC" -D "$RUN/home" --persistent-state "$RUN/state.boltdb" \
		--exclude=scripts,externals --no-tty --force -v >"$RUN/evidence/apply.diff" 2>&1 || status=$?
	grep -E '^chezmoi:' "$RUN/evidence/apply.diff" | log || true
	echo "render: chezmoi exit $status; full diff in $RUN/evidence/apply.diff" | log
	after="$(state_mtime)"
	[[ "$before" == "$after" ]] || die "real chezmoi state changed during render ($before -> $after)"
	count="$(find "$RUN/home" -type f -o -type l | wc -l | tr -d ' ')"
	echo "render: $count files and links in $RUN/home; real state untouched" | log
	exit "$status"
	;;

seed)
	RUN="${1:-}"
	need_run "$RUN"
	shift
	for t in "$@"; do
		[[ -e "$HOME/$t" ]] || die "no ~/$t to seed"
		mkdir -p "$(dirname "$RUN/home/$t")"
		cp -p "$HOME/$t" "$RUN/home/$t"
		mkdir -p "$(dirname "$RUN/evidence/seed/$t")"
		cp -p "$HOME/$t" "$RUN/evidence/seed/$t"
		echo "seed: ~/$t -> $RUN/home/$t" | log
	done
	;;

script)
	RUN="${1:-}"
	need_run "$RUN"
	s="${2:-}"
	[[ -n "$s" ]] || die "missing <source-script-path>"
	[[ "$s" = /* ]] || s="$SRC/$s"
	[[ -f "$s" ]] || die "no such script: $s"
	out="$RUN/evidence/scripts/$(basename "${s%.tmpl}")"
	mkdir -p "$(dirname "$out")"
	if [[ "$s" == *.tmpl ]]; then
		chezmoi execute-template -S "$SRC" <"$s" >"$out"
	else
		cp "$s" "$out"
	fi
	if [[ ! -s "$out" || -z "$(tr -d '[:space:]' <"$out")" ]]; then
		echo "script: $out renders empty; chezmoi skips it" | log
		exit 0
	fi
	case "$out" in
	*.py) python3 -I -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' "$out" ;;
	*) bash -n "$out" ;;
	esac
	echo "script: $out rendered ($(wc -l <"$out" | tr -d ' ') lines), syntax ok, not executed" | log
	;;

diff)
	RUN="${1:-}"
	need_run "$RUN"
	shift
	for t in "$@"; do
		echo "\$ diff ~/$t sandbox/$t" | log
		diff -u "$HOME/$t" "$RUN/home/$t" | log || true
	done
	;;

fleet)
	RUN="${1:-}"
	need_run "$RUN"
	ref="${2:-}"
	if [[ -z $ref ]]; then
		ref="$(git -C "$SRC" merge-base HEAD origin/main 2>/dev/null || git -C "$SRC" rev-parse main)"
	fi
	sha="$(git -C "$SRC" rev-parse --verify "$ref^{commit}")" || die "no such commit: $ref"
	[[ ! -e "$RUN/fleet" ]] || die "$RUN/fleet exists; use a fresh <run-dir>"
	before="$(state_mtime)"
	mkdir -p "$RUN/fleet/base-tree"
	git -C "$SRC" archive "$sha" | tar -mxf - -C "$RUN/fleet/base-tree"
	echo "fleet: base $(git -C "$SRC" rev-parse --short "$sha") ($ref)" | log
	fleet_render "$RUN/fleet/base-tree" "$RUN/fleet/base" | log
	echo "fleet: head $(git -C "$SRC" rev-parse --short HEAD) plus $(git -C "$SRC" status --porcelain | wc -l | tr -d ' ') uncommitted paths" | log
	fleet_render "$SRC" "$RUN/fleet/head" | log
	after="$(state_mtime)"
	[[ "$before" == "$after" ]] || die "real chezmoi state changed during fleet ($before -> $after)"
	changed=0
	while read -r kind _; do
		cp "$RUN/fleet/base/$kind.sums" "$RUN/evidence/fleet-base-$kind.sums"
		cp "$RUN/fleet/head/$kind.sums" "$RUN/evidence/fleet-head-$kind.sums"
		if d="$(diff "$RUN/fleet/base/$kind.sums" "$RUN/fleet/head/$kind.sums")"; then
			echo "fleet: $kind identical" | log
		else
			changed=1
			echo "fleet: $kind differs:" | log
			grep '^[<>]' <<<"$d" | sed 's/^< /  base /; s/^> /  head /' | log
		fi
	done < <(fleet_kinds)
	echo "fleet: rendered files in $RUN/fleet/{base,head}/<kind>/; diff -r them to see a change" | log
	exit "$changed"
	;;

nix-eval | nix-build)
	# nix-eval evaluates each Unix kind's rendered Nix profile without building it.
	# It fails on an attribute missing from the pinned nixpkgs, an unfree package
	# missing from nix.unfree, or a package unavailable on that kind's platform.
	# nix-build also builds the profile of each kind this host's platform can
	# build, which catches what only a build sees, such as two packages that both
	# provide bin/terraform.
	mode="${cmd#nix-}"
	command -v nix >/dev/null || {
		echo "nix-$mode: nix not installed; skipped" >&2
		exit 0
	}
	host="$(nix eval --impure --raw --expr builtins.currentSystem)"
	tmp="$(mktemp -d)"
	trap 'trash "$tmp"' EXIT
	# nix_check <kind> <system> <fleet_data args after kind...>: render the
	# kind's flake and evaluate or build it, printing an ok line or its errors.
	nix_check() {
		local kind=$1 system=$2 installable out
		local -a run
		shift 2
		mkdir -p "$tmp/$kind"
		if ! chezmoi -S "$SRC" execute-template --no-tty --override-data "$(fleet_data "$kind" "$@")" \
			<"$SRC/home/dot_config/nix/packages/flake.nix.tmpl" >"$tmp/$kind/flake.nix"; then
			echo "nix-$mode: $kind ($system) failed: flake.nix.tmpl did not render"
			return 1
		fi
		installable="path:$tmp/$kind#packages.$system.default"
		if [[ $mode == eval ]]; then
			run=(nix eval --raw "$installable.drvPath")
		else
			run=(nix build --no-link --print-build-logs "$installable")
		fi
		if out="$("${run[@]}" 2>&1)"; then
			echo "nix-$mode: $kind ($system) ok"
		else
			echo "nix-$mode: $kind ($system) failed:"
			grep -E '^\s*error:' <<<"$out" | grep -v '^\s*error:\s*$' | head -3
			grep -m1 -A2 'conflicting subpath' <<<"$out" | sed 's/^[^>]*> //' || true
			return 1
		fi
	}
	# nix-build stays sequential: Nix parallelizes each build itself. A nix eval
	# peaks near 525 MiB, so run one per core and per GiB of RAM, whichever is fewer.
	max_jobs=1
	if [[ $mode == eval ]]; then
		cpus="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)"
		if [[ -r /proc/meminfo ]]; then
			mem_kb="$(awk '/^MemAvailable:/ { print $2; exit }' /proc/meminfo)"
			[[ -n $mem_kb ]] || mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
			mem_mb=$((${mem_kb:-0} / 1024))
		else
			mem_mb=$(($(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1048576))
		fi
		mem_jobs=$((mem_mb / 1024))
		((mem_jobs >= 1)) || mem_jobs=1
		max_jobs=$((cpus < mem_jobs ? cpus : mem_jobs))
		((max_jobs >= 1)) || max_jobs=1
	fi
	kinds=()
	while read -r kind os arch headless; do
		[[ $os == windows ]] && continue
		system="$([[ $arch == arm64 ]] && echo aarch64 || echo x86_64)-$os"
		[[ $mode == build && $system != "$host" ]] && continue
		kinds+=("$kind")
		while (($(jobs -pr | wc -l) >= max_jobs)); do wait -n 2>/dev/null || wait; done
		{
			rc=0
			nix_check "$kind" "$system" "$os" "$arch" "$headless" \
				>"$tmp/$kind.out" 2>&1 </dev/null || rc=$?
			echo "$rc" >"$tmp/$kind.rc"
		} &
	done < <(fleet_kinds)
	wait
	status=0
	for kind in "${kinds[@]}"; do
		if [[ "$(cat "$tmp/$kind.rc" 2>/dev/null)" == 0 ]]; then
			cat "$tmp/$kind.out"
		else
			status=1
			cat "$tmp/$kind.out" >&2
		fi
	done
	exit "$status"
	;;

cleanup)
	RUN="${1:-}"
	need_run "$RUN"
	targets=()
	[[ -e "$RUN/home" ]] && targets+=("$RUN/home")
	[[ -e "$RUN/state.boltdb" ]] && targets+=("$RUN/state.boltdb")
	[[ -e "$RUN/fleet" ]] && targets+=("$RUN/fleet")
	if ((${#targets[@]})); then trash "${targets[@]}"; fi
	echo "cleanup: removed sandbox home, state, and fleet renders; evidence kept in $RUN/evidence"
	;;

*)
	sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
	;;
esac
