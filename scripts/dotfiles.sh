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
# wrote it stops any run before it writes ~. start creates the worktree at
# $DOTFILES_WORKTREE_DIR/chezmoi.<branch> (default ~/src/.worktrees/nlopez).
#
# ~ holds one worktree's changes at a time. apply refuses while ~ holds another
# existing worktree's apply (DOTFILES_APPLY_FORCE=1 overrides), and a full sync
# then updates the main checkout but leaves ~ alone; land and abort write main
# over ~ and say whose apply that undid.
#
# Changes that touch secrets (.age files, private data, the chezmoi config
# template, 1Password reads) run plain chezmoi; others run chezmoi-fast.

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

# Windows deploys no ~/.local/bin, so it has no chezmoi-fast; this does what
# home/dot_local/bin/executable_chezmoi-fast does.
if ! command -v chezmoi-fast >/dev/null; then
	chezmoi-fast() { CHEZMOI_SKIP_SECRETS=1 chezmoi "$@"; }
fi

main_of() {
	dirname "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"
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
#   check_conflicts <worktree>   renders <worktree>; "" renders the configured source
check_conflicts() {
	local status line source conflicts="" src=() hint
	if [[ -n $1 ]]; then
		src=(-S "$1")
		hint="Commit a change you want to keep to the source, so that
\`chezmoi -S $1 diff <target>\` is empty; discard it with \`chezmoi apply --force <target>\`."
	else
		hint="Capture a change you want to keep in a worktree and land it;
discard it with \`chezmoi apply --force <target>\`."
	fi
	status="$("$CHEZMOI" ${src[@]+"${src[@]}"} status --path-style absolute)" || die "$CHEZMOI status failed"
	while IFS= read -r line; do
		[[ -n $line && $line != " "* ]] || continue
		source="$("$CHEZMOI" ${src[@]+"${src[@]}"} source-path "${line:3}" 2>/dev/null || true)"
		[[ ${source##*/} == modify_* ]] || conflicts+="$line"$'\n'
	done <<<"$status"
	[[ -z $conflicts ]] || die "these targets changed since chezmoi last wrote them:
${conflicts%$'\n'}
Inspect each with \`chezmoi diff <target>\`. $hint"
}

# Prints the chezmoi to run for the changes `git diff <rev>...` shows in <repo>,
# and, with --untracked, its untracked files.
#   pick_chezmoi <repo> [--untracked] <rev>...
pick_chezmoi() {
	local repo=$1 untracked=false file
	shift
	if [[ ${1:-} == --untracked ]]; then
		untracked=true
		shift
	fi
	if grep -qE "$SECRET_NAMES" < <(git -C "$repo" diff --name-only "$@") ||
		grep -qE "^[+-].*($SECRET_TEXT)" < <(git -C "$repo" diff "$@"); then
		echo chezmoi
		return
	fi
	if $untracked; then
		while IFS= read -r file; do
			if grep -qE "$SECRET_NAMES" <<<"$file" || grep -qsE "$SECRET_TEXT" "$repo/$file"; then
				echo chezmoi
				return
			fi
		done < <(git -C "$repo" ls-files --others --exclude-standard)
	fi
	echo chezmoi-fast
}

# Brings the main checkout and ~ to origin/main.
do_sync() {
	local ahead behind other
	check_source
	[[ "$(git -C "$MAIN" branch --show-current)" == main ]] || die "$MAIN must be on main"
	[[ -z "$(git -C "$MAIN" status --porcelain)" ]] ||
		die "$MAIN has uncommitted changes; move them to a worktree or drop them (git -C $MAIN status)"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	ahead="$(git -C "$MAIN" rev-list --count origin/main..main)"
	((ahead == 0)) ||
		die "main in $MAIN has $ahead commit(s) not on origin/main; resolve them first (git -C $MAIN log origin/main..main)"
	behind="$(git -C "$MAIN" rev-list --count main..origin/main)"
	CHEZMOI=chezmoi-fast
	if ((behind > 0)); then
		CHEZMOI="$(pick_chezmoi "$MAIN" main..origin/main)"
	fi
	# Another session is iterating on ~: bring the main checkout up to date, leave ~ to it.
	if other="$(applied_elsewhere "")"; then
		git -C "$MAIN" merge --quiet --ff-only origin/main || die "git merge --ff-only origin/main failed in $MAIN"
		echo "dotfiles: $MAIN matches origin/main; left ~ alone: it holds the changes of $other, applied from another session"
		return
	fi
	check_conflicts ""
	if ((behind > 0)); then
		"$CHEZMOI" update --init --no-tty || die "$CHEZMOI update failed; run \`$CHEZMOI status\` and resolve each conflict"
		[[ "$(git -C "$MAIN" rev-parse main)" == "$(git -C "$MAIN" rev-parse origin/main)" ]] ||
			die "$CHEZMOI update left main in $MAIN short of origin/main"
		echo "dotfiles: pulled $behind commit(s) into $MAIN and applied them to ~ with $CHEZMOI"
	elif [[ -n "$("$CHEZMOI" status)" ]]; then
		"$CHEZMOI" apply --no-tty || die "$CHEZMOI apply failed; run \`$CHEZMOI status\` and resolve each conflict"
		echo "dotfiles: $MAIN matches origin/main; applied it to ~"
	else
		echo "dotfiles: $MAIN and ~ match origin/main"
	fi
}

# Sets WT, BRANCH, and MAIN for the subcommands that take a worktree.
load_worktree() {
	local dir=${1:-$SCRIPT_REPO}
	WT="$(cd "$dir" 2>/dev/null && git rev-parse --show-toplevel)" || die "$dir is not a git checkout"
	[[ -f $WT/.git ]] || die "$WT is not a linked worktree (create one with scripts/dotfiles.sh start <branch>)"
	BRANCH="$(git -C "$WT" branch --show-current)"
	[[ -n $BRANCH && $BRANCH != main ]] || die "$WT must be on a branch other than main"
	MAIN="$(main_of "$WT")"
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

validate() {
	(cd "$WT" && pre-commit run --all-files) || die "pre-commit failed in $WT"
	if grep -qE "$NIX_PATHS" < <(git -C "$WT" diff --name-only origin/main..HEAD); then
		"$WT/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
	fi
	"$CHEZMOI" -S "$WT" diff --no-pager || die "$CHEZMOI diff failed"
	check_conflicts "$WT"
	"$CHEZMOI" -S "$WT" apply --dry-run --no-tty >/dev/null || die "$CHEZMOI apply --dry-run failed"
}

# ~ holds the last worktree applied to it until a land, abort or sync writes main over it.
# The marker naming it lives in the git dir every worktree of $MAIN shares.
applied_marker() {
	echo "$(git -C "$MAIN" rev-parse --path-format=absolute --git-common-dir)/dotfiles-applied"
}

# The worktree other than $1 whose apply ~ still holds, if it still exists.
applied_elsewhere() {
	local other
	other="$(head -n1 "$(applied_marker)" 2>/dev/null)" || return 1
	[[ -n $other && $other != "${1:-}" && -f $other/.git ]] || return 1
	echo "$other"
}

# After a land or abort wrote main over ~: forget the marker, and name the
# worktree whose apply that undid.
applied_cleared() {
	local other=$1
	rm -f "$(applied_marker)"
	if [[ -n $other ]]; then
		echo "dotfiles: ~ no longer holds $other's changes; its session can re-apply them (scripts/dotfiles.sh apply $other)"
	fi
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
	MAIN="$(main_of "$SCRIPT_REPO")"
	! git -C "$MAIN" show-ref --verify --quiet "refs/heads/$BRANCH" || die "branch $BRANCH already exists"
	WT="${DOTFILES_WORKTREE_DIR:-$HOME/src/.worktrees/nlopez}/chezmoi.$BRANCH"
	[[ ! -e $WT ]] || die "$WT already exists"
	do_sync
	git -C "$MAIN" worktree add --quiet -b "$BRANCH" "$WT" origin/main || die "git worktree add failed"
	echo "dotfiles: created worktree $WT on branch $BRANCH from origin/main"
}

cmd_sync() {
	MAIN="$(main_of "$SCRIPT_REPO")"
	do_sync
}

cmd_apply() {
	local changed init=() other
	load_worktree "$@"
	check_source
	if other="$(applied_elsewhere "$WT")" && [[ -z ${DOTFILES_APPLY_FORCE:-} ]]; then
		die "~ holds the changes of $other ($(git -C "$other" branch --show-current 2>/dev/null)), applied from another session; applying $WT would undo them. Wait for that branch to land or abort, or rebase $BRANCH onto it; DOTFILES_APPLY_FORCE=1 applies anyway."
	fi
	changed="$(
		git -C "$WT" diff --name-only origin/main
		git -C "$WT" ls-files --others --exclude-standard
	)"
	CHEZMOI="$(pick_chezmoi "$WT" --untracked origin/main)"
	(cd "$WT" && pre-commit run --all-files) || die "pre-commit failed in $WT"
	if grep -qE "$NIX_PATHS" <<<"$changed"; then
		"$WT/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
	fi
	check_conflicts "$WT"
	if grep -qxF home/.chezmoi.toml.tmpl <<<"$changed"; then
		init=(--init)
	fi
	"$CHEZMOI" -S "$WT" apply ${init[@]+"${init[@]}"} --no-tty || die "$CHEZMOI -S $WT apply failed"
	echo "$WT" >"$(applied_marker)"
	if ((${#init[@]})); then
		echo "dotfiles: chezmoi.toml was regenerated from $WT and now references $WT; land or abort restores it from main"
	fi
	"$CHEZMOI" -S "$WT" status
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
	local attempt other=""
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
	other="$(applied_elsewhere "$WT")" || true
	"$CHEZMOI" update --init --no-tty ||
		die "pushed to main, but $CHEZMOI update failed; run \`$CHEZMOI status\` and resolve each conflict"
	applied_cleared "$other"
	"$CHEZMOI" status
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
	local added file other=""
	load_worktree "$@"
	check_source
	added="$(
		git -C "$WT" diff --diff-filter=A --name-only origin/main -- home/
		git -C "$WT" ls-files --others --exclude-standard -- home/
	)"
	# An apply --init from $WT points chezmoi.toml at $WT: restore it and ~ from
	# main while $WT still exists.
	other="$(applied_elsewhere "$WT")" || true
	chezmoi-fast update --init --no-tty ||
		die "chezmoi-fast update failed; run \`chezmoi-fast status\` and resolve each conflict"
	applied_cleared "$other"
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
