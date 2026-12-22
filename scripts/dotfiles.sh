#!/usr/bin/env bash
# The dotfiles workflow: work in a jj workspace, apply it to ~ while iterating,
# and land it on main (no PRs) once the user confirms it works.
#
#   scripts/dotfiles.sh start <slot>       full sync, then create a jj workspace for <slot>
#   scripts/dotfiles.sh sync               full sync without creating a workspace
#   scripts/dotfiles.sh apply [<worktree>] apply the worktree (uncommitted edits too) to ~
#   scripts/dotfiles.sh check [<worktree>] rebase and validate the described changes
#   scripts/dotfiles.sh land  [<worktree>] check, push to main, update ~, remove the workspace
#   scripts/dotfiles.sh abort [<worktree>] restore ~ from main and remove the workspace
#
# <worktree> is a jj workspace, or a git worktree on a branch of its own; it
# defaults to the checkout this script lives in. A workspace's directory name
# stands in for the branch name below.
#
# A full sync requires the main checkout (the source chezmoi applies, usually
# ~/.local/share/chezmoi) to be on a clean main with no commits over origin/main,
# then brings it and ~ to origin/main: chezmoi update --init when origin/main is
# ahead, chezmoi apply when only ~ differs. A target changed since chezmoi last
# wrote it stops a sync, land, or abort before it writes ~; apply skips that
# check's render, so chezmoi stops at that target with the targets before it
# written, and apply names it. start creates the workspace next to the main
# checkout, or in $DOTFILES_WORKTREE_DIR, as <main checkout>-wt-agent-<slot>, and
# makes the main checkout a colocated jj repo the first time.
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

# Windows gets no chezmoi-fast; this does what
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

# jj moves main when a fetch in any workspace does, and detaches the main checkout's HEAD at the
# commit it has checked out; ff_main puts it back on main.
require_on_main() {
	local branch
	branch="$(git -C "$MAIN" branch --show-current)"
	[[ $branch == main ]] && return 0
	[[ -z $branch && -d $MAIN/.jj ]] && git -C "$MAIN" merge-base --is-ancestor HEAD main && return 0
	die "$MAIN must be on main"
}

# Brings the main checkout to origin/main, and ~ to origin/main merged with the
# worktrees applied to it.
do_sync() {
	local ahead
	check_source
	require_on_main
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
	[[ -f $WT/.git ]] || die "$WT is not a jj workspace or linked worktree (create one with scripts/dotfiles.sh start <slot>)"
	if is_jj; then
		[[ -f $WT/.jj/repo ]] || die "$WT holds a jj repo of its own, not a workspace of the main checkout's"
		BRANCH="$(basename "$WT")"
	else
		BRANCH="$(git -C "$WT" branch --show-current)"
		[[ -n $BRANCH && $BRANCH != main ]] || die "$WT must be on a branch other than main"
	fi
	set_main "$WT"
}

# Whether $WT is a jj workspace. Its edits are the commit @, and git sees HEAD
# detached at @'s parent.
is_jj() {
	[[ -d $WT/.jj ]]
}

jj_wt() {
	jj --quiet -R "$WT" "$@"
}

# Sets TIP, the commit to land: HEAD, or in a jj workspace @, or its parent when
# @ is empty and has no description.
set_tip() {
	if is_jj; then
		TIP="$(jj_wt log --no-graph -T 'commit_id ++ "\n"' \
			-r 'heads((main@origin..@) ~ (@ & empty() & description(exact:"")))')" || die "jj log failed in $WT"
		[[ $TIP != *$'\n'* ]] || die "$WT has several heads to land; rebase them into one line"
	else
		TIP="$(git -C "$WT" rev-parse HEAD)"
	fi
}

# jj commits a conflicted rebase; its files hold conflict markers until resolved.
require_no_conflicts() {
	local commits
	! is_jj || {
		commits="$(jj_wt log --no-graph -T 'change_id.short() ++ " "' -r '(main@origin..@) & conflicts()')" ||
			die "jj log failed in $WT"
		[[ -z $commits ]] || die "these changes in $WT have conflicts: ${commits% }; resolve them (jj resolve) and re-run"
	}
}

require_clean() {
	local changes
	if is_jj; then
		changes="$(jj_wt log --no-graph -T 'change_id.short() ++ " "' \
			-r '((main@origin..@) & description(exact:"")) ~ (@ & empty())')" || die "jj log failed in $WT"
		[[ -z $changes ]] || die "describe these changes in $WT first (jj describe <change>): ${changes% }"
		return 0
	fi
	[[ -z "$(git -C "$WT" status --porcelain)" ]] || die "commit or drop the changes in $WT first (git -C $WT status)"
}

rebase() {
	git -C "$WT" fetch --quiet origin || die "git fetch failed in $WT"
	if is_jj; then
		jj_wt rebase -b @ -d main@origin || die "jj rebase failed in $WT"
		require_no_conflicts
	elif ! git -C "$WT" rebase --quiet --autosquash origin/main; then
		git -C "$WT" rebase --abort
		die "rebase on origin/main conflicts; resolve it in $WT and re-run"
	fi
	set_tip
	if [[ -z $TIP || "$(git -C "$WT" rev-list --count "origin/main..$TIP")" == 0 ]]; then
		die "nothing to land: $BRANCH has no commits over origin/main"
	fi
}

# diff renders every target and script, so a template that breaks apply fails it.
validate() {
	run_hooks
	if grep -qE "$NIX_PATHS" < <(git -C "$WT" diff --name-only "origin/main..$TIP"); then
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
	require_on_main
	if [[ -z "$(git -C "$MAIN" branch --show-current)" ]]; then
		git -C "$MAIN" checkout --quiet main || die "can't check main out in $MAIN"
	fi
	[[ "$(git -C "$MAIN" rev-parse main)" != "$1" ]] || return 0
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
	held="$(git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" || git -C "$MAIN" rev-parse HEAD)"
	map="$(git -C "$MAIN" worktree list --porcelain |
		awk '/^worktree /{wt = substr($0, 10)} /^branch refs\/heads\//{print substr($0, 19) " " wt}')"
	while IFS= read -r wt; do
		[[ ! -f $wt/.jj/repo ]] || map+=$'\n'"$(basename "$wt") $wt"
	done < <(git -C "$MAIN" worktree list --porcelain | awk '/^worktree /{wt = substr($0, 10)} /^detached$/{print wt}')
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

# Claude Code (`claude -w`) locks its session's worktree with the reason "claude session ..." and
# removes it when the session exits.
lock_reason() {
	head -n1 "$(git -C "$WT" rev-parse --path-format=absolute --git-path locked)" 2>/dev/null || true
}

# Prints the commands that remove $WT, for a shell inside it to run from elsewhere.
#   removal_hint [--force]
removal_hint() {
	if is_jj; then
		echo "  jj --ignore-working-copy -R $MAIN workspace forget $BRANCH && trash $WT"
	elif [[ -n ${1:-} ]]; then
		echo "  git -C $MAIN worktree remove --force $WT && git -C $MAIN branch -D $BRANCH"
	else
		echo "  git -C $MAIN worktree remove $WT && git -C $MAIN branch -d $BRANCH"
	fi
}

# Removes $WT, and a git worktree's branch. jj keeps what a workspace held in its
# operation log.
#   remove_worktree [--force]
remove_worktree() {
	if is_jj; then
		jj_wt status >/dev/null || die "jj status failed in $WT"
		jj --quiet --ignore-working-copy -R "$MAIN" workspace forget "$BRANCH" || die "jj workspace forget $BRANCH failed"
		rm -rf "$WT"
	else
		git -C "$MAIN" worktree remove "$@" "$WT"
		git -C "$MAIN" branch -D "$BRANCH"
	fi
}

cmd_start() {
	local slot=${1:-}
	[[ $slot =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && $slot != main ]] ||
		die "usage: scripts/dotfiles.sh start <slot>, where <slot> is letters, digits, '.', '_' and '-', and not main"
	command -v jj >/dev/null || die "jj is not on PATH"
	set_main "$SCRIPT_REPO"
	BRANCH="$(basename "$MAIN")-wt-agent-$slot"
	WT="${DOTFILES_WORKTREE_DIR:-$(dirname "$MAIN")}/$BRANCH"
	[[ ! -e $WT ]] || die "$WT already exists"
	do_sync
	if [[ ! -d $MAIN/.jj ]]; then
		(cd "$MAIN" && jj --quiet git init --colocate && jj --quiet bookmark track main@origin) ||
			die "can't make $MAIN a jj repo"
	fi
	mkdir -p "$(dirname "$WT")"
	jj --quiet -R "$MAIN" workspace add -r main@origin "$WT" || die "jj workspace add failed"
	echo "dotfiles: created jj workspace $WT from origin/main"
}

cmd_sync() {
	set_main "$SCRIPT_REPO"
	do_sync
}

cmd_apply() {
	local snap
	load_worktree "$@"
	check_source
	require_no_conflicts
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
	CHEZMOI="$(pick_chezmoi "$WT" "origin/main..$TIP")"
	validate
	echo "dotfiles: $BRANCH passes pre-commit and renders with $CHEZMOI; not pushed or applied"
}

cmd_land() {
	local attempt
	load_worktree "$@"
	require_clean
	check_source
	rebase
	CHEZMOI="$(pick_chezmoi "$WT" "origin/main..$TIP")"
	validate
	for attempt in 1 2 3; do
		if is_jj; then
			jj_wt sign -r "(main@origin..$TIP) ~ signed()" || die "jj can't sign the commits in $WT"
			set_tip
		fi
		if git -C "$WT" push --quiet origin "$TIP:refs/heads/main"; then
			break
		fi
		((attempt < 3)) || die "push to main rejected three times"
		echo "dotfiles: origin/main moved; rebasing and re-validating" >&2
		rebase
		CHEZMOI="$(pick_chezmoi "$WT" "origin/main..$TIP")"
		validate
	done
	echo "dotfiles: pushed $BRANCH to main"
	write_home "$TIP" "$BRANCH"
	# The push sent all of $WT's commits to origin/main, so branch -D loses nothing
	# even when $MAIN's local main hasn't caught up with it.
	case "$(lock_reason)|$(here)/" in
	"claude session "*)
		echo "dotfiles: landed. The session's launcher cleans up $WT when the session exits."
		;;
	*"|$WT"/*)
		echo "dotfiles: landed. This shell is inside $WT, so remove it from elsewhere:"
		removal_hint
		;;
	*)
		remove_worktree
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
	"claude session "*)
		echo "dotfiles: aborted. The session's launcher cleans up $WT when the session exits."
		;;
	*"|$WT"/*)
		echo "dotfiles: aborted. This shell is inside $WT, so remove it from elsewhere:"
		removal_hint --force
		;;
	*)
		remove_worktree --force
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
