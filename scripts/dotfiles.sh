#!/usr/bin/env bash
# The dotfiles workflow: agents work side by side in jj workspaces and hand off
# finished changes; one integrator stacks them on the local main, applies that
# main to ~ once, and pushes it (no PRs) after the user confirms it works. The
# justfile wraps these.
#
#   scripts/dotfiles.sh start <slot>             create a jj workspace for <slot> from main
#   scripts/dotfiles.sh check [<workspace>]      rebase onto main and validate the described changes
#   scripts/dotfiles.sh handoff <task> [<workspace>]  check, then bookmark them agent/<slot>/<task>
#   scripts/dotfiles.sh preview [<workspace>]    try the workspace (uncommitted edits too) in ~
#   scripts/dotfiles.sh abort [<workspace>]      drop its preview and handoffs, remove the workspace
#   scripts/dotfiles.sh status                   show handoffs, main, and what ~ holds
#   scripts/dotfiles.sh integrate [<slot>|<bookmark>...]  stack the handoffs (default all) on local main
#   scripts/dotfiles.sh apply                    validate the local main and apply it alone to ~
#   scripts/dotfiles.sh land                     push main, only if ~ holds exactly that main, then clean
#   scripts/dotfiles.sh clean                    remove workspaces whose handoffs are all pushed
#   scripts/dotfiles.sh sync                     bring main and ~ to origin/main
#
# <workspace> is a slot, a jj workspace, or a git worktree on a branch of its
# own; it defaults to the checkout this script lives in. A workspace's directory
# name stands in for the branch name below. Only jj workspaces can hand off.
#
# start creates the workspace next to the main checkout (the source chezmoi
# applies, usually ~/.local/share/chezmoi), or in $DOTFILES_WORKSPACE_DIR, as
# <main checkout>-ws-agent-<slot>, and makes the main checkout a colocated jj repo
# the first time. It leaves ~ alone.
#
# integrate fetches, brings the local main up to origin/main, and rebases each
# handoff onto the last. One that conflicts, or has undescribed changes, stays
# out of main and is named; the rest go in. It writes neither ~ nor origin.
# apply records the main it wrote in refs/dotfiles/main, and land refuses any
# other: a later integrate, preview, or move of origin/main needs a new apply.
#
# While main has nothing to push, ~ can hold main merged with each workspace's
# last preview. preview snapshots the workspace, uncommitted and untracked files
# too, to refs/dotfiles/applied/<branch>, merges main with every snapshot, and
# applies the merge from a detached worktree in the shared git dir
# (dotfiles-tree). Previews that overlap stop before writing ~. abort drops its
# branch's snapshot and applies the rest; sync applies them over the new main;
# apply drops them all. One run at a time writes ~ or main; the others wait.
#
# A target changed since chezmoi last wrote it stops a sync, apply, or abort
# before it writes ~; preview skips that check's render, so chezmoi stops at that
# target with the targets before it written, and preview names it.
#
# Changes that touch secrets (.age files, private data, the chezmoi config
# template, 1Password reads) run plain chezmoi; others run chezmoi-fast.
#
# pre-commit runs on the files that differ from main (check, preview) or
# origin/main (apply): what is on main passed every hook before.

set -euo pipefail

die() {
	echo "dotfiles: $*" >&2
	exit 1
}

usage() {
	sed -n '/^#   scripts/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
	exit 2
}

SCRIPT_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRET_NAMES='\.age$|private-data|\.chezmoi\.toml\.tmpl$'
SECRET_TEXT='onepasswordRead|op://'
NIX_PATHS='^home/(\.chezmoidata/(nix|kinds)\.yaml|dot_config/nix/)'
SNAPSHOTS=refs/dotfiles/applied
# The merge ~ holds, while it holds any snapshot.
HOME_REF=refs/dotfiles/home
# The main ~ was last written from with no snapshot in it.
APPLIED_REF=refs/dotfiles/main
LOCKED=""
# Set by apply: write_home leaves the snapshots out and drops them.
UNIFIED=""
# The workspaces release_lock refreshes.
SNAPSHOTTED=()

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
#   check_conflicts <dir>   renders <dir>: a workspace, $INT, or "" for the configured source
# Leaves the status in STATUS.
check_conflicts() {
	local line file conflicts="" kept="" sources=() targets src=() hint="Capture a change you want to keep in a workspace and land it;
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
			# chezmoi target-path keeps the interpreter extension (.py) that status/apply strip.
			[[ $'\n'$targets$'\n' == *$'\n'"${line:3}"$'\n'* || $'\n'$targets$'\n' == *$'\n'"${line:3}.py"$'\n'* ]] || kept+="$line"$'\n'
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

# Runs pre-commit on <dir>'s files that differ from <base>, untracked ones included.
#   run_hooks <dir> <base>
run_hooks() {
	local file files=()
	while IFS= read -r -d '' file; do
		[[ ! -e $1/$file && ! -L $1/$file ]] || files+=("$file")
	done < <(
		git -C "$1" diff -z --name-only "$2"
		git -C "$1" ls-files -z --others --exclude-standard
	)
	(cd "$1" && pre-commit run --files ${files[@]+"${files[@]}"}) || die "pre-commit failed in $1"
}

# The local main's commit. While origin/main and an unpushed main have diverged,
# jj's main names both; git's ref keeps the local one.
main_id() {
	git -C "$MAIN" rev-parse --verify --quiet refs/heads/main || die "$MAIN has no main branch"
}

is_ancestor() {
	git -C "$MAIN" merge-base --is-ancestor "$1" "$2"
}

unpushed() {
	git -C "$MAIN" rev-list --count origin/main..refs/heads/main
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

require_main_clean() {
	require_on_main
	# Not git status: it calls the .ps1 files jj writes modified, as jj writes LF where
	# .gitattributes says CRLF. Their content matches; add -u then has git's index agree.
	[[ -z "$(
		git -C "$MAIN" diff --name-only HEAD
		git -C "$MAIN" ls-files --others --exclude-standard
	)" ]] || die "$MAIN has uncommitted changes; move them to a workspace or drop them (git -C $MAIN status)"
	git -C "$MAIN" add --update || die "git add failed in $MAIN"
}

# Previews share ~ with the unified apply the user is checking, so they wait for its push.
require_main_pushed() {
	local ahead
	ahead="$(unpushed)"
	((ahead == 0)) ||
		die "main has $ahead integrated commit(s) not pushed yet, and ~ is reserved for them; run apply and land first"
}

# Brings the main checkout to origin/main, and ~ to origin/main merged with the
# workspaces previewed in it.
do_sync() {
	check_source
	require_main_clean
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	require_main_pushed
	write_home origin/main ""
}

# The directory of <slot>'s jj workspace.
workspace_dir() {
	printf '%s\n' "${DOTFILES_WORKSPACE_DIR:-$(dirname "$MAIN")}/$(basename "$MAIN")-ws-agent-$1"
}

# Sets WS, BRANCH, and MAIN for the subcommands that take a workspace.
load_workspace() {
	local dir=${1:-$SCRIPT_REPO}
	if [[ ! -d $dir && $dir =~ ^[A-Za-z0-9._-]+$ ]]; then
		set_main "$SCRIPT_REPO"
		dir="$(workspace_dir "$dir")"
	fi
	WS="$(cd "$dir" 2>/dev/null && git rev-parse --show-toplevel)" || die "$dir is not a git checkout"
	[[ -f $WS/.git ]] || die "$WS is not a jj workspace or linked worktree (create one with scripts/dotfiles.sh start <slot>)"
	if is_jj; then
		[[ -f $WS/.jj/repo ]] || die "$WS holds a jj repo of its own, not a workspace of the main checkout's"
		BRANCH="$(basename "$WS")"
	else
		BRANCH="$(git -C "$WS" branch --show-current)"
		[[ -n $BRANCH && $BRANCH != main ]] || die "$WS must be on a branch other than main"
	fi
	set_main "$WS"
}

# Whether $WS is a jj workspace. Its edits are the commit @, and git sees HEAD
# detached at @'s parent.
is_jj() {
	[[ -d $WS/.jj ]]
}

jj_ws() {
	jj --quiet -R "$WS" "$@"
}

jj_main() {
	jj --quiet -R "$MAIN" "$@"
}

# Prints the agent/ bookmarks <pattern> matches that <commit> doesn't hold, or
# with "in" the ones it does, parents first.
#   handoffs <pattern> <commit> [in]
handoffs() {
	local op="~"
	[[ ${3:-} != in ]] || op="&"
	jj_main log --no-graph --reversed -r "bookmarks(glob:\"$1\") $op ::$2" \
		-T 'local_bookmarks.map(|b| b.name()).join("\n") ++ "\n"' | grep '^agent/' || true
}

# Sets TIP, the commit to hand off: HEAD, or in a jj workspace @, or its parent when
# @ is empty and has no description.
set_tip() {
	if is_jj; then
		TIP="$(jj_ws log --no-graph -T 'commit_id ++ "\n"' \
			-r "heads(($(main_id)..@) ~ (@ & empty() & description(exact:\"\")))")" || die "jj log failed in $WS"
		[[ $TIP != *$'\n'* ]] || die "$WS has several heads to hand off; rebase them into one line"
	else
		TIP="$(git -C "$WS" rev-parse HEAD)"
	fi
}

# jj commits a conflicted rebase; its files hold conflict markers until resolved.
require_no_conflicts() {
	local commits
	! is_jj || {
		commits="$(jj_ws log --no-graph -T 'change_id.short() ++ " "' -r "($(main_id)..@) & conflicts()")" ||
			die "jj log failed in $WS"
		[[ -z $commits ]] || die "these changes in $WS have conflicts: ${commits% }; resolve them (jj resolve) and re-run"
	}
}

require_clean() {
	local changes
	if is_jj; then
		changes="$(jj_ws log --no-graph -T 'change_id.short() ++ " "' \
			-r "(($(main_id)..@) & description(exact:\"\")) ~ (@ & empty())")" || die "jj log failed in $WS"
		[[ -z $changes ]] || die "describe these changes in $WS first (jj describe <change>): ${changes% }"
		return 0
	fi
	[[ -z "$(git -C "$WS" status --porcelain)" ]] || die "commit or drop the changes in $WS first (git -C $WS status)"
}

# Rebases $WS onto the local main, with the changes already integrated there.
rebase() {
	local base
	base="$(main_id)"
	if is_jj; then
		jj_ws rebase -b @ -d "$base" || die "jj rebase failed in $WS"
		require_no_conflicts
	elif ! git -C "$WS" rebase --quiet --autosquash "$base"; then
		git -C "$WS" rebase --abort
		die "rebase on main conflicts; resolve it in $WS and re-run"
	fi
	set_tip
	if [[ -z $TIP || "$(git -C "$WS" rev-list --count "$base..$TIP")" == 0 ]]; then
		die "nothing to hand off: $BRANCH has no commits over main"
	fi
}

# diff renders every target and script, so a template that breaks apply fails it.
validate() {
	local base
	base="$(main_id)"
	run_hooks "$WS" "$base"
	if grep -qE "$NIX_PATHS" < <(git -C "$WS" diff --name-only "$base..$TIP"); then
		"$WS/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
	fi
	"$CHEZMOI" -S "$WS" diff --no-pager || die "$CHEZMOI diff failed"
}

# Prints the directory of each agent's jj workspace.
workspaces() {
	local dir
	while IFS= read -r dir; do
		[[ ! -f $dir/.jj/repo ]] || printf '%s\n' "$dir"
	done < <(git -C "$MAIN" worktree list --porcelain | sed -n 's/^worktree //p')
}

# integrate rewrites commits that workspaces have checked out, and jj then calls those stale.
# Refreshing a stale workspace moves edits jj hasn't snapshotted into a divergent change, out of
# its files. So snapshot every workspace before, and refresh it right after (release_lock).
snapshot_workspaces() {
	local dir
	while IFS= read -r dir; do
		if jj --quiet -R "$dir" status >/dev/null 2>&1; then
			SNAPSHOTTED+=("$dir")
		else
			echo "dotfiles: $dir is stale or broken; left as it is (jj -R $dir status)" >&2
		fi
	done < <(workspaces)
}

refresh_workspaces() {
	local dir
	for dir in ${SNAPSHOTTED[@]+"${SNAPSHOTTED[@]}"}; do
		jj --quiet -R "$dir" workspace update-stale >/dev/null 2>&1 ||
			echo "dotfiles: can't refresh $dir; run jj workspace update-stale there" >&2
	done
	SNAPSHOTTED=()
}

# One run at a time writes ~, main, and the refs recording what it holds. The lock is a
# directory holding its owner's pid; a run that died holding it leaves a pid
# that no longer runs, and the next run takes the lock over.
take_lock() {
	local pid waited=0
	[[ -z $LOCKED ]] || return 0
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
	LOCKED=1
	trap release_lock EXIT
}

release_lock() {
	refresh_workspaces
	rm -rf "$LOCK"
	LOCKED=""
	trap - EXIT
}

# Commits $WS's working tree, uncommitted and untracked files too, through a
# copy of its index, so its own index and files stay as they are. Prints the commit.
snapshot() {
	local index tree
	index="$(mktemp)"
	cp "$(git -C "$WS" rev-parse --path-format=absolute --git-path index)" "$index" || die "can't copy the index of $WS"
	GIT_INDEX_FILE="$index" git -C "$WS" add --all || die "git add failed in $WS"
	tree="$(GIT_INDEX_FILE="$index" git -C "$WS" write-tree)" || die "git write-tree failed in $WS"
	rm -f "$index"
	git -C "$WS" commit-tree --no-gpg-sign -p HEAD -m "dotfiles: apply $BRANCH from $WS" "$tree" ||
		die "git commit-tree failed in $WS"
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

# Records what ~ holds before main moves, for the first run that finds no record.
record_held() {
	git -C "$MAIN" rev-parse --verify --quiet "$APPLIED_REF" >/dev/null ||
		git -C "$MAIN" update-ref "$APPLIED_REF" "$(git -C "$MAIN" rev-parse HEAD)"
}

# Writes ~ from <base> merged with each workspace's last preview: <branch>'s
# replaced by <snapshot>, or dropped without one. With none to merge, or $UNIFIED set,
# chezmoi applies the main checkout, fast-forwarded to <base>; otherwise it
# applies the merge, checked out in $INT, and main follows <base> after. A
# conflict stops it before it writes ~; with a <snapshot> (preview), chezmoi stops
# at the changed target instead, and write_home names it. The preview of a branch
# no workspace has checked out is dropped.
#   write_home <base> <branch> [<snapshot>]
write_home() {
	local base held target ref name wt map out tree line i j rc changed others added branch=$2 snapshot=${3:-}
	local names=() commits=() files=() src=() init=() dropped=()
	take_lock
	base="$(git -C "$MAIN" rev-parse --verify --quiet "$1^{commit}")" || die "$1 names no commit in $MAIN"
	held="$(git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" ||
		git -C "$MAIN" rev-parse --verify --quiet "$APPLIED_REF" || git -C "$MAIN" rev-parse HEAD)"
	map="$(git -C "$MAIN" worktree list --porcelain |
		awk '/^worktree /{wt = substr($0, 10)} /^branch refs\/heads\//{print substr($0, 19) " " wt}')"
	while IFS= read -r wt; do
		[[ ! -f $wt/.jj/repo ]] || map+=$'\n'"$(basename "$wt") $wt"
	done < <(git -C "$MAIN" worktree list --porcelain | awk '/^worktree /{wt = substr($0, 10)} /^detached$/{print wt}')
	while IFS= read -r ref; do
		[[ -n $ref ]] || continue
		name=${ref#"$SNAPSHOTS/"}
		if [[ -n $UNIFIED ]]; then
			dropped+=("$name")
			continue
		fi
		wt="$(awk -v b="$name" '$1 == b { print substr($0, length(b) + 2) }' <<<"$map")"
		if [[ -z $wt ]]; then
			git -C "$MAIN" update-ref -d "$ref"
			echo "dotfiles: dropped the preview of $name: no workspace has it checked out"
		elif [[ $name != "$branch" ]]; then
			names+=("$name ($wt)")
			commits+=("$(git -C "$MAIN" rev-parse "$ref")")
		fi
	done < <(git -C "$MAIN" for-each-ref --format='%(refname)' "$SNAPSHOTS/")
	if [[ -n $snapshot ]]; then
		names+=("$branch ($WS)")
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
				others="the previews of:$others"
			else
				others=main
			fi
			die "the preview of ${names[i]} conflicts with $others
in these files:
$(printf '  %s\n' "${files[@]}")
~ is unchanged. Rebase one branch onto the other, or hand one off and preview after it is pushed."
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
	# status leaves scripts out, so a unified apply always runs: main may bring new ones.
	if ((${#commits[@]} == 0 && ${#init[@]} == 0)) && [[ -z $STATUS && -z $UNIFIED ]]; then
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
		echo "dotfiles: ~ holds main with the previews of:"
		printf '  %s\n' "${names[@]}"
		if ((${#init[@]})); then
			echo "dotfiles: chezmoi.toml was regenerated from $INT; it returns to main's once ~ holds main alone"
		fi
	else
		for name in ${dropped[@]+"${dropped[@]}"}; do
			git -C "$MAIN" update-ref -d "$SNAPSHOTS/$name"
			echo "dotfiles: dropped the preview of $name: ~ holds main alone"
		done
		if ((${#dropped[@]})); then
			added="$(git -C "$MAIN" diff --no-renames --diff-filter=A --name-only "$target" "$held" -- home/)"
			[[ -z $added ]] || printf 'dotfiles: chezmoi does not delete the targets these previewed sources added; trash any left in ~:\n%s\n' "$added"
		fi
		git -C "$MAIN" update-ref -d "$HOME_REF"
		git -C "$MAIN" update-ref "$APPLIED_REF" "$base"
		if [[ -e $INT/.git ]]; then
			git -C "$MAIN" worktree remove --force --force "$INT"
		fi
		echo "dotfiles: ~ holds main"
	fi
	release_lock
}

# The shell's directory as git prints paths, to compare with $WS: Git Bash's $PWD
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
	head -n1 "$(git -C "$WS" rev-parse --path-format=absolute --git-path locked)" 2>/dev/null || true
}

# Prints the commands that remove $WS, for a shell inside it to run from elsewhere.
#   removal_hint [--force]
removal_hint() {
	if is_jj; then
		echo "  jj --ignore-working-copy -R $MAIN workspace forget $BRANCH && trash $WS"
	elif [[ -n ${1:-} ]]; then
		echo "  git -C $MAIN worktree remove --force $WS && git -C $MAIN branch -D $BRANCH"
	else
		echo "  git -C $MAIN worktree remove $WS && git -C $MAIN branch -d $BRANCH"
	fi
}

# Removes $WS, and a git worktree's branch. jj keeps what a workspace held in its
# operation log.
#   remove_workspace [--force]
remove_workspace() {
	if is_jj; then
		jj_ws status >/dev/null || die "jj status failed in $WS"
		jj --quiet --ignore-working-copy -R "$MAIN" workspace forget "$BRANCH" || die "jj workspace forget $BRANCH failed"
		rm -rf "$WS"
	else
		git -C "$MAIN" worktree remove "$@" "$WS"
		git -C "$MAIN" branch -D "$BRANCH"
	fi
}

cmd_start() {
	local base slot=${1:-}
	[[ $slot =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && $slot != main ]] ||
		die "usage: scripts/dotfiles.sh start <slot>, where <slot> is letters, digits, '.', '_' and '-', and not main"
	command -v jj >/dev/null || die "jj is not on PATH"
	set_main "$SCRIPT_REPO"
	WS="$(workspace_dir "$slot")"
	[[ ! -e $WS ]] || die "$WS already exists"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	if [[ ! -d $MAIN/.jj ]]; then
		require_main_clean
		(cd "$MAIN" && jj --quiet git init --colocate && jj --quiet bookmark track main@origin) ||
			die "can't make $MAIN a jj repo"
	fi
	base="$(main_id)"
	if is_ancestor "$base" origin/main; then
		base="$(git -C "$MAIN" rev-parse origin/main)"
	fi
	mkdir -p "$(dirname "$WS")"
	jj_main workspace add -r "$base" "$WS" || die "jj workspace add failed"
	echo "dotfiles: created jj workspace $WS from main"
}

cmd_sync() {
	set_main "$SCRIPT_REPO"
	do_sync
}

cmd_preview() {
	local snap
	load_workspace "$@"
	check_source
	require_no_conflicts
	take_lock
	require_main_pushed
	run_hooks "$WS" origin/main
	snap="$(snapshot)"
	write_home main "$BRANCH" "$snap"
	echo "dotfiles: previewing $WS ($BRANCH) in ~ with $CHEZMOI"
}

cmd_check() {
	load_workspace "$@"
	require_clean
	rebase
	CHEZMOI="$(pick_chezmoi "$WS" "$(main_id)..$TIP")"
	validate
	echo "dotfiles: $BRANCH passes pre-commit and renders with $CHEZMOI; not pushed or applied"
}

cmd_handoff() {
	local task=${1:-} bookmark
	[[ $task =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
		die "usage: scripts/dotfiles.sh handoff <task> [<workspace>], where <task> is letters, digits, '.', '_' and '-'"
	shift
	load_workspace "$@"
	is_jj && [[ $BRANCH == *-ws-agent-* ]] ||
		die "$WS is not an agent's jj workspace (create one with scripts/dotfiles.sh start <slot>)"
	cmd_check "$WS"
	bookmark="agent/${BRANCH#*-ws-agent-}/$task"
	# Later edits go in a change of their own, not in the one handed off.
	if [[ "$(jj_ws log --no-graph -r @ -T commit_id)" == "$TIP" ]]; then
		jj_ws new "$TIP" || die "jj new failed in $WS"
	fi
	jj_ws bookmark set --allow-backwards "$bookmark" -r "$TIP" || die "jj bookmark set $bookmark failed"
	echo "dotfiles: handed off $bookmark; it reaches main with the next integrate"
}

# Brings the local main up to origin/main, rebasing what isn't pushed.
update_main() {
	local base
	base="$(main_id)"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	if is_ancestor "$base" origin/main; then
		base="$(git -C "$MAIN" rev-parse origin/main)"
		move_main "$base"
	elif is_ancestor origin/main "$base"; then
		move_main "$base"
	else
		git -C "$MAIN" merge-tree --write-tree origin/main "$base" >/dev/null ||
			die "the unpushed main conflicts with origin/main; main is unchanged.
Rebase it by hand in $MAIN (jj rebase -b $base -d main@origin), resolve the conflicts, and re-run"
		# Names the local side when the fetch left main pointing at both.
		move_main "$base"
		jj_main rebase -b main -d main@origin || die "jj rebase of main failed in $MAIN"
		require_main_resolved
	fi
}

move_main() {
	jj_main bookmark set main --allow-backwards -r "$1" || die "can't move main to $1"
}

require_main_resolved() {
	local commits
	commits="$(jj_main log --no-graph -T 'change_id.short() ++ " "' -r '(main@origin..main) & conflicts()')" ||
		die "jj log failed in $MAIN"
	[[ -z $commits ]] || die "these changes on main have conflicts: ${commits% }; resolve them in $MAIN (jj resolve) and re-run"
}

cmd_integrate() {
	local tip commit name arg found bad pending all=() picked=() skipped=()
	set_main "$SCRIPT_REPO"
	[[ -d $MAIN/.jj ]] || die "$MAIN is not a jj repo yet (scripts/dotfiles.sh start <slot> makes it one)"
	take_lock
	require_main_clean
	record_held
	snapshot_workspaces
	update_main
	tip="$(main_id)"
	pending="$(handoffs 'agent/*' "$tip")"
	while IFS= read -r name; do
		[[ -z $name ]] || all+=("$name")
	done <<<"$pending"
	for arg in "$@"; do
		found=""
		for name in ${all[@]+"${all[@]}"}; do
			[[ $name == "$arg" || $name == "agent/$arg/"* ]] && found=1
		done
		[[ -n $found ]] || die "$arg has no handoff waiting (scripts/dotfiles.sh status lists them)"
	done
	for name in ${all[@]+"${all[@]}"}; do
		found=""
		(($#)) || found=1
		for arg in "$@"; do
			[[ $name == "$arg" || $name == "agent/$arg/"* ]] && found=1
		done
		[[ -z $found ]] || picked+=("$name")
	done
	for name in ${picked[@]+"${picked[@]}"}; do
		commit="$(jj_main log --no-graph -T 'commit_id ++ "\n"' -r "bookmarks(exact:\"$name\")")" || die "jj log failed in $MAIN"
		if [[ $commit == *$'\n'* ]]; then
			skipped+=("$name: the bookmark points at several commits")
			continue
		fi
		bad="$(jj_main log --no-graph -T 'change_id.short() ++ " "' -r "($tip..$commit) & description(exact:\"\")")" ||
			die "jj log failed in $MAIN"
		if [[ -n $bad ]]; then
			skipped+=("$name: no description on ${bad% }")
			continue
		fi
		jj_main rebase -b "$commit" -d "$tip" || die "jj rebase of $name failed"
		commit="$(jj_main log --no-graph -T commit_id -r "bookmarks(exact:\"$name\")")" || die "jj log failed in $MAIN"
		bad="$(jj_main log --no-graph -T 'change_id.short() ++ " "' -r "($tip..$commit) & conflicts()")" ||
			die "jj log failed in $MAIN"
		if [[ -n $bad ]]; then
			skipped+=("$name: conflicts in ${bad% }; resolve them in its workspace and hand off again")
			continue
		fi
		tip=$commit
		echo "dotfiles: integrated $name"
	done
	move_main "$tip"
	jj_main sign -r '(main@origin..main) ~ signed()' || die "jj can't sign the commits on main"
	# Checks the new main out.
	jj_main new main || die "jj new main failed in $MAIN"
	ff_main "$(main_id)"
	release_lock
	echo "dotfiles: main has $(unpushed) commit(s) to apply and push"
	if ((${#skipped[@]})); then
		die "left out of main:
$(printf '  %s\n' "${skipped[@]}")"
	fi
}

cmd_apply() {
	local base
	(($# == 0)) || die "apply takes no workspace: it applies the integrated main. Use preview <workspace> to try one"
	set_main "$SCRIPT_REPO"
	check_source
	take_lock
	require_main_clean
	record_held
	base="$(main_id)"
	is_ancestor origin/main "$base" || die "main is behind origin/main; run integrate first"
	[[ ! -d $MAIN/.jj ]] || require_main_resolved
	# Hooks that rewrite files do it in this throwaway checkout, not in main's.
	checkout_tree "$base"
	run_hooks "$INT" origin/main
	if grep -qE "$NIX_PATHS" < <(git -C "$MAIN" diff --name-only "origin/main..$base"); then
		"$INT/scripts/verify-dotfiles.sh" nix-build || die "the Nix profile does not build"
	fi
	ff_main "$base"
	UNIFIED=1
	write_home "$base" ""
	echo "dotfiles: applied main ($(git -C "$MAIN" rev-parse --short "$base")) to ~ with $CHEZMOI; land once the user confirms it works"
}

cmd_land() {
	local base
	(($# == 0)) || die "land takes no arguments: it pushes the applied main"
	set_main "$SCRIPT_REPO"
	take_lock
	base="$(main_id)"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	is_ancestor origin/main "$base" || die "origin/main moved; run integrate and apply again, then land"
	if [[ "$(git -C "$MAIN" rev-list --count "origin/main..$base")" == 0 ]]; then
		die "nothing to land: main matches origin/main"
	fi
	if git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" >/dev/null ||
		[[ "$(git -C "$MAIN" rev-parse --verify --quiet "$APPLIED_REF")" != "$base" ]]; then
		die "~ does not hold this main; run apply, check that it works, then land"
	fi
	git -C "$MAIN" push --quiet origin "$base:refs/heads/main" || die "push to main failed"
	release_lock
	echo "dotfiles: pushed main ($(git -C "$MAIN" rev-parse --short "$base"))"
	# In a process of its own, so a failed cleanup doesn't fail the push that's done.
	[[ ! -d $MAIN/.jj ]] || bash "${BASH_SOURCE[0]}" clean ||
		echo "dotfiles: main is pushed, but the cleanup failed; run clean" >&2
}

cmd_status() {
	local base pending previews line
	set_main "$SCRIPT_REPO"
	base="$(main_id)"
	pending=""
	[[ ! -d $MAIN/.jj ]] || pending="$(handoffs 'agent/*' "$base")"
	echo "Handoffs waiting for integrate:"
	while IFS= read -r line; do
		echo "  $line"
	done <<<"${pending:-none}"
	echo "main: $(unpushed) commit(s) to push, $(git -C "$MAIN" rev-list --count "$base..origin/main") behind origin/main (last fetch)"
	git -C "$MAIN" log --format='  %h %s' "origin/main..$base"
	if git -C "$MAIN" rev-parse --verify --quiet "$HOME_REF" >/dev/null; then
		previews="$(git -C "$MAIN" for-each-ref --format='  %(refname:lstrip=3)' "$SNAPSHOTS/")"
		echo "~: main with the previews of:"
		printf '%s\n' "$previews"
	elif [[ "$(git -C "$MAIN" rev-parse --verify --quiet "$APPLIED_REF")" == "$base" ]]; then
		echo "~: this main"
	else
		echo "~: not this main; run apply"
	fi
}

# Deletes the agent/ bookmarks named on stdin.
delete_bookmarks() {
	local name
	while IFS= read -r name; do
		[[ -z $name ]] || jj_main bookmark delete "exact:$name" || die "jj bookmark delete $name failed"
	done
}

cmd_clean() {
	local slot dir landed left found=""
	set_main "$SCRIPT_REPO"
	[[ -d $MAIN/.jj ]] || die "$MAIN is not a jj repo yet"
	git -C "$MAIN" fetch --quiet origin || die "git fetch failed in $MAIN"
	while IFS= read -r dir; do
		[[ $(basename "$dir") == *-ws-agent-* ]] || continue
		slot="$(basename "$dir")"
		slot=${slot#*-ws-agent-}
		landed="$(handoffs "agent/$slot/*" main@origin in)"
		[[ -n $landed && -z "$(handoffs "agent/$slot/*" main@origin)" ]] || continue
		load_workspace "$dir"
		# Snapshots edits made since the last jj command.
		if ! jj_ws status >/dev/null; then
			echo "dotfiles: kept $WS: jj status failed there"
			continue
		fi
		left="$(jj_ws log --no-graph -T 'change_id.short() ++ " "' \
			-r '(main@origin..@) ~ (@ & empty() & description(exact:""))')" || die "jj log failed in $WS"
		if [[ -n $left ]]; then
			echo "dotfiles: kept $WS: ${left% } not handed off"
		elif [[ "$(here)/" == "$WS"/* ]]; then
			echo "dotfiles: kept $WS: this shell is inside it"
		else
			delete_bookmarks <<<"$landed"
			remove_workspace
			echo "dotfiles: removed $WS"
			found=1
		fi
	done < <(workspaces)
	[[ -n $found ]] || echo "dotfiles: no finished workspace to remove"
}

cmd_abort() {
	local added file
	load_workspace "$@"
	check_source
	added="$(
		git -C "$WS" diff --diff-filter=A --name-only origin/main -- home/
		git -C "$WS" ls-files --others --exclude-standard -- home/
	)"
	if git -C "$MAIN" rev-parse --verify --quiet "$SNAPSHOTS/$BRANCH" >/dev/null; then
		take_lock
		require_main_pushed
		write_home main "$BRANCH"
	else
		added=""
	fi
	if is_jj; then
		handoffs "agent/${BRANCH#*-ws-agent-}/*" "$(main_id)" | delete_bookmarks
	fi
	if [[ -n $added ]]; then
		echo "dotfiles: $BRANCH added these sources; chezmoi doesn't delete their targets from ~, so trash any a preview wrote:"
		while IFS= read -r file; do
			echo "  $file"
		done <<<"$added"
	fi
	case "$(lock_reason)|$(here)/" in
	"claude session "*)
		echo "dotfiles: aborted. The session's launcher cleans up $WS when the session exits."
		;;
	*"|$WS"/*)
		echo "dotfiles: aborted. This shell is inside $WS, so remove it from elsewhere:"
		removal_hint --force
		;;
	*)
		remove_workspace --force
		echo "dotfiles: aborted $BRANCH and removed $WS"
		;;
	esac
}

sub=${1:-}
(($#)) && shift
case "$sub" in
start) cmd_start "$@" ;;
check) cmd_check "$@" ;;
handoff) cmd_handoff "$@" ;;
preview) cmd_preview "$@" ;;
abort) cmd_abort "$@" ;;
status) cmd_status "$@" ;;
integrate) cmd_integrate "$@" ;;
apply) cmd_apply "$@" ;;
land) cmd_land "$@" ;;
clean) cmd_clean "$@" ;;
sync) cmd_sync "$@" ;;
*) usage ;;
esac
