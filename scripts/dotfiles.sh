#!/usr/bin/env bash
# The dotfiles workflow: work in a linked worktree, apply it to ~ while iterating,
# and land it on main (no PRs) once the user confirms it works.
#
#   scripts/dotfiles.sh start <branch>     full sync, then create a worktree for <branch>
#   scripts/dotfiles.sh sync               full sync without creating a worktree
#   scripts/dotfiles.sh apply [<worktree>] apply the worktree (uncommitted edits too) to ~
#   scripts/dotfiles.sh check [<worktree>] rebase and validate the committed branch
#   scripts/dotfiles.sh land  [<worktree>] check, push HEAD to main, update ~, remove the worktree
#   scripts/dotfiles.sh abort [<worktree>] restore ~ from main and remove the worktree
#
# <worktree> defaults to the checkout this script lives in.
#
# A full sync requires the main checkout (the source chezmoi applies, usually
# ~/.local/share/chezmoi) to be on a clean main with no commits over origin/main,
# then brings it and ~ to origin/main: chezmoi update --init when origin/main is
# ahead, chezmoi apply when only ~ differs. A target changed since chezmoi last
# wrote it stops a sync, land, or abort before it writes ~; apply skips that
# check's render, so chezmoi stops at that target with the targets before it
# written, and apply names it. start creates the worktree at
# $DOTFILES_WORKTREE_DIR/chezmoi.<branch> (default ~/src/.worktrees/nlopez).
#
# ~ holds main merged with each worktree's last apply, so sessions apply side by
# side without undoing each other. apply snapshots the worktree, uncommitted and
# untracked files too, to refs/dotfiles/applied/<branch>, merges main with every
# snapshot, and applies the merge from a detached worktree in the shared git dir
# (dotfiles-tree). Changes that overlap stop the apply before it writes ~. land
# and abort drop their branch's snapshot and apply the rest; sync applies them
# over the new main. With no snapshot left, chezmoi applies the main checkout.
# One run at a time writes ~; the others wait for it.
#
# Changes that touch secrets (.age files, private data, the chezmoi config
# template, 1Password reads) run plain chezmoi; others run chezmoi-fast.
#
# pre-commit runs on the files that differ from origin/main: main passed every
# hook when it landed.

set -euo pipefail

die() {
	echo "dotfiles: $*" >&2
	exit 1
}

usage() {
	sed -n '5,10s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
	exit 2
}

SCRIPT_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRET_NAMES='\.age$|private-data|\.chezmoi\.toml\.tmpl$'
SECRET_TEXT='onepasswordRead|op://'
NIX_PATHS='^home/(\.chezmoidata/(nix|kinds)\.yaml|dot_config/nix/)'
SNAPSHOTS=refs/dotfiles/applied
# The merge ~ holds, while it holds any snapshot.
HOME_REF=refs/dotfiles/home

# Windows deploys no ~/.local/bin, so it has no chezmoi-fast; this does what
# home/dot_local/bin/executable_chezmoi-fast does.
if ! command -v chezmoi-fast >/dev/null; then
	chezmoi-fast() { CHEZMOI_SKIP_SECRETS=1 chezmoi "$@"; }
fi

# Sets MAIN, the main checkout of the repo holding <dir>, and INT and LOCK, which
# live in the git dir all its worktrees share.
#   set_main <dir>
set_main() {
	local common
	common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"
	MAIN="$(dirname "$common")"
	INT="$common/dotfiles-tree"
	LOCK="$common/dotfiles.lock"
}

# chezmoi update and apply write ~ from the configured source, so that source
# must be this repo's main checkout. The source is the checkout's .chezmoiroot
# subdirectory (home/), so compare the repos it belongs to.
check_source() {
	local source repo
	source="$(chezmoi source-path)" || die "chezmoi source-path failed; re-run once it works"
	repo="$(git -C "$source" rev-parse --show-toplevel 2>/dev/null)" ||
		die "chezmoi applies $source, which is not in a git checkout; expected $MAIN"
	[[ "$(cd "$repo" && pwd -P)" == "$(cd "$MAIN" && pwd -P)" ]] ||
		die "chezmoi applies $source, which belongs to $repo, not $MAIN"
}

# A target changed since chezmoi last wrote it (status column 1) makes apply
# prompt, which fails without a TTY; --no-tty fails without naming it.
# A modify_ target is the exception: its script rewrites the current contents,
# so apply runs it over local changes (~/.claude.json changes on every Claude
# Code start) without prompting.
#   check_conflicts <dir>   renders <dir>: a worktree, $INT, or "" for the configured source
# Leaves the status in STATUS.
check_conflicts() {
	local line file conflicts="" kept="" sources=() targets src=() hint="Capture a change you want to keep in a worktree and land it;
discard it with \`chezmoi apply --force <target>\`."
	if [[ -n $1 ]]; then
		src=(-S "$1")
	fi
	if [[ -n $1 && $1 != "$INT" ]]; then
		hint="Commit a change you want to keep to the source, so that
\`chezmoi -S $1 diff <target>\` is empty; discard it with \`chezmoi apply --force <target>\`."
	fi
	STATUS="$("$CHEZMOI" ${src[@]+"${src[@]}"} status --path-style absolute)" || die "$CHEZMOI status failed"
	while IFS= read -r line; do
		[[ -z $line || $line == " "* ]] || conflicts+="$line"$'\n'
	done <<<"$STATUS"
	[[ -n $conflicts ]] || return 0
	# One target-path call maps every modify_ source; a source-path call per target renders the whole source.
	while IFS= read -r -d '' file; do
		sources+=("$file")
	done < <(find "${1:-$MAIN}/home" -name 'modify_*' -type f -print0)
	if ((${#sources[@]})); then
		targets="$("$CHEZMOI" ${src[@]+"${src[@]}"} target-path "${sources[@]}")" || die "$CHEZMOI target-path failed"
		while IFS= read -r line; do
			[[ $'\n'$targets$'\n' == *$'\n'"${line:3}"$'\n'* ]] || kept+="$line"$'\n'
		done <<<"${conflicts%$'\n'}"
		conflicts=$kept
	fi
	[[ -z $conflicts ]] || die "these targets changed since chezmoi last wrote them:
${conflicts%$'\n'}
Inspect each with \`chezmoi diff <target>\`. $hint"
}

# Prints the chezmoi to run for the changes `git diff <rev>...` shows in <repo>.
#   pick_chezmoi <repo> <rev>...
pick_chezmoi() {
	local repo=$1
	shift
	if grep -qE "$SECRET_NAMES" < <(git -C "$repo" diff --name-only "$@") ||
		grep -qE "^[+-].*($SECRET_TEXT)" < <(git -C "$repo" diff "$@"); then
		echo chezmoi
	else
		echo chezmoi-fast
	fi
}

# Runs pre-commit on $WT's files that differ from origin/main, untracked ones included.
run_hooks() {
	local file files=()
	while IFS= read -r -d '' file; do
		[[ ! -e $WT/$file && ! -L $WT/$file ]] || files+=("$file")
	done < <(
		git -C "$WT" diff -z --name-only origin/main
		git -C "$WT" ls-files -z --others --exclude-standard
	)
	(cd "$WT" && pre-commit run --files ${files[@]+"${files[@]}"}) || die "pre-commit failed in $WT"
}

# Brings the main checkout to origin/main, and ~ to origin/main merged with the
# worktrees applied to it.
do_sync() {
	local ahead
	check_source
	[[ "$(git -C "$MAIN" branch --show-current)" == main ]] || die "$MAIN must be on main"
	[[ -z "$(git -C "$MAIN" status --porcelain)" ]] ||
		die "$MAIN has uncommitted changes; move them to a worktree or drop them (git -C $MAIN status)"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	ahead="$(git -C "$MAIN" rev-list --count origin/main..main)"
	((ahead == 0)) ||
		die "main in $MAIN has $ahead commit(s) not on origin/main; resolve them first (git -C $MAIN log origin/main..main)"
	write_home origin/main ""
}

# Sets WT, BRANCH, and MAIN for the subcommands that take a worktree.
load_worktree() {
	local dir=${1:-$SCRIPT_REPO}
	WT="$(cd "$dir" 2>/dev/null && git rev-parse --show-toplevel)" || die "$dir is not a git checkout"
	[[ -f $WT/.git ]] || die "$WT is not a linked worktree (create one with scripts/dotfiles.sh start <branch>)"
	BRANCH="$(git -C "$WT" branch --show-current)"
	[[ -n $BRANCH && $BRANCH != main ]] || die "$WT must be on a branch other than main"
	set_main "$WT"
}

require_clean() {
	[[ -z "$(git -C "$WT" status --porcelain)" ]] || die "commit or drop the changes in $WT first (git -C $WT status)"
}

rebase() {
	git -C "$WT" fetch --quiet origin || die "git fetch failed in $WT"
	if ! git -C "$WT" rebase --quiet --autosquash origin/main; then
		git -C "$WT" rebase --abort
		die "rebase on origin/main conflicts; resolve it in $WT and re-run"
	fi
	(($(git -C "$WT" rev-list --count origin/main..HEAD))) || die "nothing to land: $BRANCH has no commits over origin/main"
}

# diff renders every target and script, so a template that breaks apply fails it.
validate() {
	run_hooks
	if grep -qE "$NIX_PATHS" < <(git -C "$WT" diff --name-only origin/main..HEAD); then
		"$WT/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
	fi
	"$CHEZMOI" -S "$WT" diff --no-pager || die "$CHEZMOI diff failed"
	check_conflicts "$WT"
}

# One run at a time writes ~ and the refs recording what it holds. The lock is a
# directory holding its owner's pid; a run that died holding it leaves a pid
# that no longer runs, and the next run takes the lock over.
take_lock() {
	local pid waited=0
	until mkdir "$LOCK" 2>/dev/null; do
		pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
		if [[ -n $pid ]] && ! kill -0 "$pid" 2>/dev/null; then
			rm -rf "$LOCK"
			continue
		fi
		((waited++)) || echo "dotfiles: waiting for another dotfiles.sh run${pid:+ (pid $pid)} to finish writing ~" >&2
		((waited < 900)) || die "gave up after 15 minutes waiting for $LOCK; remove it if no dotfiles.sh run holds it"
		sleep 1
	done
	echo $$ >"$LOCK/pid"
	trap release_lock EXIT
}

release_lock() {
	rm -rf "$LOCK"
	trap - EXIT
}

# Commits $WT's working tree, uncommitted and untracked files too, through a
# copy of its index, so its own index and files stay as they are. Prints the commit.
snapshot() {
	local index tree
	index="$(mktemp)"
	cp "$(git -C "$WT" rev-parse --path-format=absolute --git-path index)" "$index" || die "can't copy the index of $WT"
	GIT_INDEX_FILE="$index" git -C "$WT" add --all || die "git add failed in $WT"
	tree="$(GIT_INDEX_FILE="$index" git -C "$WT" write-tree)" || die "git write-tree failed in $WT"
	rm -f "$index"
	git -C "$WT" commit-tree --no-gpg-sign -p HEAD -m "dotfiles: apply $BRANCH from $WT" "$tree" ||
		die "git commit-tree failed in $WT"
}

# Checks <commit> out in $INT, adding that worktree the first time.
checkout_tree() {
	if [[ -e $INT/.git ]]; then
		git -C "$INT" checkout --quiet --force --detach "$1" || die "can't check $1 out in $INT"
		git -C "$INT" clean --quiet -fd || die "git clean failed in $INT"
	else
		git -C "$MAIN" worktree add --quiet --detach "$INT" "$1" || die "git worktree add $INT failed"
		git -C "$MAIN" worktree lock --reason "dotfiles.sh: the merge of the applies ~ holds" "$INT"
	fi
}

# Fast-forwards main in the main checkout to <commit>.
ff_main() {
	[[ "$(git -C "$MAIN" rev-parse main)" != "$1" ]] || return 0
	[[ "$(git -C "$MAIN" branch --show-current)" == main ]] || die "$MAIN must be on main"
	git -C "$MAIN" merge --quiet --ff-only "$1" || die "git merge --ff-only $1 failed in $MAIN"
}

# Writes ~ from <base> merged with each worktree's last apply: <branch>'s
# replaced by <snapshot>, or dropped without one. With no apply to merge,
# chezmoi applies the main checkout, fast-forwarded to <base>; otherwise it
# applies the merge, checked out in $INT, and main follows <base> after. A
# conflict stops it before it writes ~; with a <snapshot> (apply), chezmoi stops
# at the changed target instead, and write_home names it. The apply of a branch
# no worktree has checked out is dropped.
#   write_home <base> <branch> [<snapshot>]
write_home() {
	local base held target ref name wt map out tree line i j rc changed others branch=$2 snapshot=${3:-}
	local names=() commits=() files=() src=() init=()
	take_lock
	base="$(git -C "$MAIN" rev-parse --verify --quiet "$1^{commit}")" || die "$1 names no commit in $MAIN"
	held="$(git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" || git -C "$MAIN" rev-parse main)"
	map="$(git -C "$MAIN" worktree list --porcelain |
		awk '/^worktree /{wt = substr($0, 10)} /^branch refs\/heads\//{print substr($0, 19) " " wt}')"
	while IFS= read -r ref; do
		[[ -n $ref ]] || continue
		name=${ref#"$SNAPSHOTS/"}
		wt="$(awk -v b="$name" '$1 == b { print substr($0, length(b) + 2) }' <<<"$map")"
		if [[ -z $wt ]]; then
			git -C "$MAIN" update-ref -d "$ref"
			echo "dotfiles: dropped the apply of $name: no worktree has it checked out"
		elif [[ $name != "$branch" ]]; then
			names+=("$name ($wt)")
			commits+=("$(git -C "$MAIN" rev-parse "$ref")")
		fi
	done < <(git -C "$MAIN" for-each-ref --format='%(refname)' "$SNAPSHOTS/")
	if [[ -n $snapshot ]]; then
		names+=("$branch ($WT)")
		commits+=("$snapshot")
	fi
	target=$base
	for ((i = 0; i < ${#commits[@]}; i++)); do
		rc=0
		out="$(git -C "$MAIN" merge-tree --write-tree --name-only --no-messages "$target" "${commits[i]}")" || rc=$?
		if ((rc == 1)); then
			while IFS= read -r line; do
				[[ -z $line ]] || files+=("$line")
			done < <(sed 1d <<<"$out")
			others=""
			for ((j = 0; j < i; j++)); do
				git -C "$MAIN" diff --quiet "$base...${commits[j]}" -- "${files[@]}" || others+=$'\n'"  ${names[j]}"
			done
			if [[ -n $others ]]; then
				others="the applies of:$others"
			else
				others=main
			fi
			die "the apply of ${names[i]} conflicts with $others
in these files:
$(printf '  %s\n' "${files[@]}")
~ is unchanged. Rebase one branch onto the other, or wait for the other to land or abort."
		fi
		((rc == 0)) || die "git merge-tree failed in $MAIN"
		tree=${out%%$'\n'*}
		target="$(git -C "$MAIN" commit-tree --no-gpg-sign -p "$target" -p "${commits[i]}" \
			-m "dotfiles: apply ${names[i]}" "$tree")" || die "git commit-tree failed in $MAIN"
	done
	changed="$(git -C "$MAIN" diff --name-only "$held" "$target")"
	CHEZMOI="$(pick_chezmoi "$MAIN" "$held" "$target")"
	if grep -qxF home/.chezmoi.toml.tmpl <<<"$changed"; then
		init=(--init)
	fi
	if ((${#commits[@]})); then
		checkout_tree "$target"
		src=(-S "$INT")
		[[ -n $snapshot ]] || check_conflicts "$INT"
		if grep -qE "$NIX_PATHS" <<<"$changed"; then
			"$INT/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
		fi
	else
		check_conflicts ""
		ff_main "$base"
		# An apply --init from $INT pointed chezmoi.toml at $INT.
		if git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" >/dev/null; then
			init=(--init)
		fi
	fi
	if ((${#commits[@]} == 0 && ${#init[@]} == 0)) && [[ -z $STATUS ]]; then
		echo "dotfiles: ~ matches main"
	# --no-tty reads the overwrite prompt's answer from stdin: EOF makes a conflict fail at once.
	elif ! "$CHEZMOI" ${src[@]+"${src[@]}"} apply ${init[@]+"${init[@]}"} --no-tty </dev/null; then
		[[ -z $snapshot ]] || check_conflicts "$INT"
		die "$CHEZMOI ${src[*]+${src[*]} }apply failed; run \`$CHEZMOI ${src[*]+${src[*]} }status\` and resolve each conflict"
	fi
	if [[ -n $snapshot ]]; then
		git -C "$MAIN" update-ref "$SNAPSHOTS/$branch" "$snapshot"
	elif [[ -n $branch ]]; then
		git -C "$MAIN" update-ref -d "$SNAPSHOTS/$branch"
	fi
	if ((${#commits[@]})); then
		git -C "$MAIN" update-ref "$HOME_REF" "$target"
		ff_main "$base"
		echo "dotfiles: ~ holds main with the applies of:"
		printf '  %s\n' "${names[@]}"
		if ((${#init[@]})); then
			echo "dotfiles: chezmoi.toml was regenerated from $INT; it returns to main's once ~ holds main alone"
		fi
	else
		git -C "$MAIN" update-ref -d "$HOME_REF"
		if [[ -e $INT/.git ]]; then
			git -C "$MAIN" worktree remove --force --force "$INT"
		fi
		echo "dotfiles: ~ holds main"
	fi
	release_lock
}

# The shell's directory as git prints paths, to compare with $WT: Git Bash's $PWD
# is /c/..., git's is C:/....
here() {
	case $OSTYPE in
	msys | cygwin) pwd -W ;;
	*) printf '%s\n' "$PWD" ;;
	esac
}

# A session launcher locks its session's worktree and removes it when the session exits:
# claude-freehand with the reason "agent session ...", Claude Code (`claude -w`) with "claude session ...".
lock_reason() {
	head -n1 "$(git -C "$WT" rev-parse --path-format=absolute --git-path locked)" 2>/dev/null || true
}

cmd_start() {
	BRANCH=${1:-}
	[[ -n $BRANCH && $BRANCH != main ]] || die "usage: scripts/dotfiles.sh start <branch>, where <branch> is not main"
	git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || die "$BRANCH is not a valid branch name"
	set_main "$SCRIPT_REPO"
	! git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH" || die "branch $BRANCH already exists"
	WT="${DOTFILES_WORKTREE_DIR:-$HOME/src/.worktrees/nlopez}/chezmoi.$BRANCH"
	[[ ! -e $WT ]] || die "$WT already exists"
	do_sync
	git -C "$MAIN" worktree add --quiet -b "$BRANCH" "$WT" origin/main || die "git worktree add failed"
	echo "dotfiles: created worktree $WT on branch $BRANCH from origin/main"
}

cmd_sync() {
	set_main "$SCRIPT_REPO"
	do_sync
}

cmd_apply() {
	local snap
	load_worktree "$@"
	check_source
	run_hooks
	snap="$(snapshot)"
	write_home main "$BRANCH" "$snap"
	echo "dotfiles: applied $WT ($BRANCH) to ~ with $CHEZMOI"
}

cmd_check() {
	load_worktree "$@"
	require_clean
	check_source
	rebase
	CHEZMOI="$(pick_chezmoi "$WT" origin/main..HEAD)"
	validate
	echo "dotfiles: $BRANCH passes pre-commit and renders with $CHEZMOI; not pushed or applied"
}

cmd_land() {
	local attempt
	load_worktree "$@"
	require_clean
	check_source
	rebase
	CHEZMOI="$(pick_chezmoi "$WT" origin/main..HEAD)"
	validate
	for attempt in 1 2 3; do
		if git -C "$WT" push --quiet origin HEAD:main; then
			break
		fi
		((attempt < 3)) || die "push to main rejected three times"
		echo "dotfiles: origin/main moved; rebasing and re-validating" >&2
		rebase
		CHEZMOI="$(pick_chezmoi "$WT" origin/main..HEAD)"
		validate
	done
	echo "dotfiles: pushed $BRANCH to main"
	write_home "$(git -C "$WT" rev-parse HEAD)" "$BRANCH"
	# The push sent $WT's clean HEAD to origin/main, so branch -D loses nothing
	# even when $MAIN's local main hasn't caught up with it.
	case "$(lock_reason)|$(here)/" in
	"agent session "* | "claude session "*)
		echo "dotfiles: landed. The session's launcher cleans up $WT when the session exits."
		;;
	*"|$WT"/*)
		echo "dotfiles: landed. This shell is inside $WT, so remove it from elsewhere:"
		echo "  git -C $MAIN worktree remove $WT && git -C $MAIN branch -d $BRANCH"
		;;
	*)
		git -C "$MAIN" worktree remove "$WT"
		git -C "$MAIN" branch -D "$BRANCH"
		echo "dotfiles: landed $BRANCH on main and removed $WT"
		;;
	esac
}

cmd_abort() {
	local added file
	load_worktree "$@"
	check_source
	added="$(
		git -C "$WT" diff --diff-filter=A --name-only origin/main -- home/
		git -C "$WT" ls-files --others --exclude-standard -- home/
	)"
	write_home main "$BRANCH"
	if [[ -n $added ]]; then
		echo "dotfiles: $BRANCH added these sources; chezmoi doesn't delete their targets from ~, so trash any an apply wrote:"
		while IFS= read -r file; do
			echo "  $file"
		done <<<"$added"
	fi
	case "$(lock_reason)|$(here)/" in
	"agent session "* | "claude session "*)
		echo "dotfiles: aborted. The session's launcher cleans up $WT when the session exits."
		;;
	*"|$WT"/*)
		echo "dotfiles: aborted. This shell is inside $WT, so remove it from elsewhere:"
		echo "  git -C $MAIN worktree remove --force $WT && git -C $MAIN branch -D $BRANCH"
		;;
	*)
		git -C "$MAIN" worktree remove --force "$WT"
		git -C "$MAIN" branch -D "$BRANCH"
		echo "dotfiles: aborted $BRANCH and removed $WT"
		;;
	esac
}

sub=${1:-}
(($#)) && shift
case "$sub" in
start) cmd_start "$@" ;;
sync) cmd_sync "$@" ;;
apply) cmd_apply "$@" ;;
check) cmd_check "$@" ;;
land) cmd_land "$@" ;;
abort) cmd_abort "$@" ;;
*) usage ;;
esac
