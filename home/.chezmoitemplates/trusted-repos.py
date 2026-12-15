import os

WORKTREE_ROOT = os.path.normpath(os.path.expanduser("~/src/.worktrees")) + os.sep


def iter_trusted_repos(roots, include_bare=False):
    for root in roots:
        if f"{os.sep}.worktrees{os.sep}" in root or "/.worktrees/" in root or not os.path.isdir(root):
            continue
        try:
            names = sorted(os.listdir(root))
        except OSError:
            continue
        for name in names:
            repo = os.path.join(root, name)
            if os.path.isdir(os.path.join(repo, ".bare")):
                yield repo
                if include_bare:
                    yield os.path.join(repo, ".bare")
            elif os.path.exists(os.path.join(repo, ".git")):
                yield repo


def is_stale_worktree(path):
    return path.startswith(WORKTREE_ROOT) and not os.path.isdir(path)
