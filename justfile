# The dotfiles workflow (AGENTS.md). Run `just` for the list.
# Agents: start, check, preview, handoff, abort. Integrator: integrate, apply, land, clean.

dotfiles := "bash scripts/dotfiles.sh"

[private]
default:
    @{{ quote(just_executable()) }} --list --unsorted

# Create a workspace for one agent
[group('agent')]
start slot:
    @{{ dotfiles }} start {{ quote(slot) }}

# Rebase this workspace onto main and validate it
[group('agent')]
check *workspace:
    @{{ dotfiles }} check {{ workspace }}

# Try this workspace in ~ before handing it off (optional)
[group('agent')]
preview *workspace:
    @{{ dotfiles }} preview {{ workspace }}

# Check this workspace and queue it for main
[group('agent')]
handoff task *workspace:
    @{{ dotfiles }} handoff {{ quote(task) }} {{ workspace }}

# Drop a workspace, its preview, and its handoffs
[group('agent')]
abort *workspace:
    @{{ dotfiles }} abort {{ workspace }}

# Show handoffs, unpushed commits, and what ~ holds
[group('integrator')]
status:
    @{{ dotfiles }} status

# Stack the handoffs (all, or the named slots) on the local main
[group('integrator')]
integrate *slots:
    @{{ dotfiles }} integrate {{ slots }}

# Apply the integrated main to ~
[group('integrator')]
apply:
    @{{ dotfiles }} apply

# Integrate, then apply
[group('integrator')]
try *slots: (integrate slots) apply

# Push the applied main, then clean
[confirm("Did you check that ~ works with this main? Push it to origin? [y/N]")]
[group('integrator')]
land:
    @{{ dotfiles }} land

# Remove workspaces whose handoffs are all pushed
[group('integrator')]
clean:
    @{{ dotfiles }} clean

# Bring main and ~ to origin/main
[group('integrator')]
sync:
    @{{ dotfiles }} sync

# Test the workflow script
[group('dev')]
test:
    scripts/test-dotfiles.py
