---
name: pwrgit-checkouts
description: Locate, clone, and fork repositories through a connected PwrGit desktop.
---

Use `pwrgit_find_checkout` with the repository's actual hostname to reuse a matching checkout. If the task needs a local copy and none exists, use `pwrgit_app_profiles` and choose one of the selected profile's registered roots as `parentPath`. Clone and fork both create the checkout directly in that folder. Call `pwrgit_app_clone` with the exact hostname and repository path, including GitLab subgroups. For a shallow snapshot, pass `history: { "kind": "commits", "commits": 1 }`. Use the returned checkout path for local analysis.

When the user asks for a fork, use `pwrgit_app_fork`. It creates the fork on the named forge instance and checks it out locally. If the remote fork exists and the checkout folder is absent, call `pwrgit_app_clone` with the fork as `repository`, the source as `upstream`, and the original hostname, protocol and destination. If the checkout already exists, verify its origin, rescan the profile with Add → Rescan folders, and use Refs → Remotes to add the original source as upstream if missing. Preserve any existing files or remotes at a conflicting destination.

The default `pwrgit-mcp` relay role grants both operations. A custom role can grant clone access on its own.
