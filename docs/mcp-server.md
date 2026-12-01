# PwrGit MCP

PwrGit's running desktop owns MCP. Enable **Settings → Local Agents → Enable
local-agent access**, then copy the native relay command for your host. A host
never launches the app. Each relay connection is a Session granted the role
its command line names, with no approval window:

```sh
pwrgit-mcp                             # PwrGit Workspace Manager, including clone and fork
pwrgit-mcp --role builtin.app-operator # workspace navigation and status
pwrgit-mcp --role builtin.local-reader    # or --role=builtin.local-reader
```

Built-in role ids are `builtin.discovery`, `builtin.local-reader`,
`builtin.live-status`, `builtin.app-operator` and `builtin.workspace-manager`.
Settings displays the IDs for custom roles. An unknown id fails the connection and lists the valid ids; it
never falls back to another role. Connect a model you do not trust with full
access using a narrower role. A model you do not trust at all belongs in a
contained environment, not on this machine's relay.

The transport is a protected Unix-domain socket on macOS/Linux or Windows named
pipe. There are no MCP TCP ports. Capable HTTP hosts can connect directly using
the Settings-provided `unix:///…#/mcp` or `pipe:///pipe/…#/mcp` URL. Direct HTTP
has no command line, so it still asks: approve a direct
HTTP Session in Settings first; supply its short-lived bootstrap credential
separately when the host prompts. Browser OAuth is not used over IPC.

The desktop exposes app-backed tools for profiles, repositories, recent visits,
worktrees, refresh and navigation, plus bounded repository discovery, checkout
location, metadata and read-only live forge status. Tools retain their schemas,
annotations and structured/text output.

Use `pwrgit_find_checkout` to reuse a clone. When a local copy is missing,
`pwrgit_app_clone` accepts the exact hostname, repository slug,
profile ID and destination parent. PwrGit resolves the product from the instance settings
or an explicit forge kind. Pass `history: { "kind": "commits", "commits": 1 }`
for a shallow snapshot. `pwrgit_app_fork` creates a fork, checks it out, and
keeps the source as upstream. Both write inside a configured profile root
within the Session's scope. Clone requires `repository.clone`. Fork also
requires `forge.fork`. New default relay connections receive both permissions.
Previously issued Sessions and explicitly named roles retain their grants. Clients can discover the checkout skill through
`skills/list` and `skills/get`, and read its bundled Markdown through
`resources/read` at `skill://pwrgit-checkouts/SKILL.md`.

Live updates use standard MCP resources: call `pwrgit_watch_repository`, read its
returned URI, subscribe with `resources/subscribe`, and re-read after
`notifications/resources/updated`. HTTP clients receive notifications over SSE.
Hosts without subscriptions can explicitly re-read. Discover the current
contract with `pwrgit_live_status_capabilities`; v2 removes the old WebSocket
fallback. Discovery is desktop-owned; re-list after list-change notifications.
Loaded instructions and skill text require explicit re-reading or manual reconnect.

Updating old configurations requires migration: retire TCP URLs, OAuth login
recipes and independently running npm servers. Copy the current native executable
command or IPC HTTP configuration from Settings and approve a fresh Session.
Historical roles and Session records remain visible without carrying approval
into the replacement connection. If PwrGit closes, enable it again and manually
reconnect in the host. Requests, events and approvals are never replayed.

[Architecture, migration, security and platform qualifications](desktop-owned-mcp.md)
include the PwrSnap reference and testing requirements.
