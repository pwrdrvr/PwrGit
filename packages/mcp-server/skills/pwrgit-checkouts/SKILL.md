---
name: pwrgit-checkouts
description: Locate, clone, and fork repositories through a connected PwrGit desktop.
---

Use `pwrgit_find_checkout` with the repository's actual hostname to reuse a matching checkout. If the task needs a local copy and none exists, use `pwrgit_app_profiles` and choose one of the selected profile's registered roots as `parentPath`. Clone and fork both create the checkout directly in that folder. Call `pwrgit_app_clone` with the exact hostname and repository path, including GitLab subgroups. For a shallow snapshot, pass `history: { "kind": "commits", "commits": 1 }`. Use the returned checkout path for local analysis.

When the user asks for a fork, use `pwrgit_app_fork`. It creates the fork on the named forge instance and checks it out locally. If the remote fork exists and the checkout folder is absent, call `pwrgit_app_clone` with the fork as `repository`, the source as `upstream`, and the original hostname, protocol and destination. If the checkout already exists, verify its origin, rescan the profile with Add → Rescan folders, and use Refs → Remotes to add the original source as upstream if missing. Preserve any existing files or remotes at a conflicting destination.

The default `pwrgit-mcp` relay role grants both operations. A custom role can grant clone access on its own.

## Duplicate checkouts and remotes

1. Call `pwrgit_app_duplicate_checkouts` with profileId. Comparisons are background snapshots. Treat preferredKeeper as a suggestion. If the relation is pending or diverged, inspect the plan and confirm which folder to keep.
2. Call `pwrgit_app_remotes` for each repoId. Check roles, mirror lag, fetch and push destinations, fork sync and tag mode. A redacted URL must never be copied into a write.
3. Call `pwrgit_app_consolidation_plan` with keptRepoId and outgoingRepoId. Read every blocker, branch rename, remote and worktree move. Resolve blockers and request a fresh plan. Confirm the direction and permission to move the outgoing folder to Trash.
4. Call `pwrgit_app_consolidate` in the same session with both IDs and the returned token. Leave mirror false unless explicitly requested and authorized. On stale state, read a new plan and review it again. Check trashed before assuming removal succeeded.
5. Optionally use `pwrgit_app_remote_set_mirror` with repoId, remote and mirror (true or false). Never mirror origin, its alias, or a remote with a different push destination. Use `pwrgit_app_remote_set_fork_sync` with enabled and `pwrgit_app_remote_set_tag_visibility` with mode show, hide or skip. Use `pwrgit_app_remote_add`, `pwrgit_app_remote_update` and `pwrgit_app_remote_remove` only for requested configuration changes. Supply credential-free HTTPS or Git SSH URLs. Each write requires its own grant.
