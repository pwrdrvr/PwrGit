---
name: pwrgit-checkouts
description: Locate, clone, and fork repositories through a connected PwrGit desktop.
---

Use `pwrgit_find_checkout` with the repository's actual hostname to reuse a matching checkout. If the task needs a local copy and none exists, use `pwrgit_app_profiles` to choose the profile and parent folder, then call `pwrgit_app_clone` with the exact hostname and repository path, including GitLab subgroups. For a shallow snapshot, pass `history: { "kind": "commits", "commits": 1 }`. Use the returned checkout path for local analysis.

When the user asks for a fork, use `pwrgit_app_fork`. It creates the fork on the named forge instance and checks it out locally. A fork can survive a failed checkout. If that happens, clone the existing fork to finish.

The default `pwrgit-mcp` relay role grants both operations. A custom role can grant clone access on its own.
