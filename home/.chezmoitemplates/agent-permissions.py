import os
import re


def sync_permissions(current, spec, mcp_tools, mcp_rule):
    # Apply one harness's entry from .chezmoidata/agents.yaml (agents.permissions):
    # add allow/ask rules, remove retired ones, keep any other rule, and drop
    # empty lists and an empty permissions object. The shared MCP servers'
    # read-only tools (agents.mcp) are allowed too, each written as mcp_rule
    # formats it, e.g. "mcp__{server}__{tool}".
    home = os.path.expanduser("~")
    spec = dict(spec)
    spec["allow"] = list(spec.get("allow") or []) + [
        mcp_rule.format(server=server, tool=tool) for server, tools in mcp_tools.items() for tool in tools
    ]

    def expand(rule):
        return re.sub(
            r"\(~/([^)]*)\)",
            lambda m: f"({os.path.normpath(os.path.join(home, m.group(1)))})",
            rule,
        )

    retired = {expand(r) for r in spec.get("retired") or []}
    permissions = current.get("permissions")
    if not isinstance(permissions, dict):
        permissions = {}
    for key in ("allow", "ask"):
        wanted = [expand(r) for r in spec.get(key) or []]
        rules = [r for r in permissions.get(key) or [] if r not in retired]
        rules += [r for r in wanted if r not in rules]
        if rules:
            permissions[key] = rules
        else:
            permissions.pop(key, None)
    if permissions:
        current["permissions"] = permissions
    else:
        current.pop("permissions", None)
