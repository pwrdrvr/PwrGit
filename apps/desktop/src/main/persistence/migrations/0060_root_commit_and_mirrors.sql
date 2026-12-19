-- 0060_root_commit_and_mirrors — two checkouts of one project, and remotes that
-- follow the source the way a fork follows its upstream.
--
-- `repos.root_commit` is the root the checkout's first-parent history reaches
-- (`git rev-list --max-parents=0 --first-parent HEAD`). Two repositories with
-- the same root are the same project checked out twice, even when their remotes
-- are on different forges. It is read once per repository in the background
-- and kept: NULL means not read yet, '' means the history had no commit when
-- read (cleared to NULL at launch so an empty repository is asked again).
ALTER TABLE repos ADD COLUMN root_commit TEXT;
CREATE INDEX IF NOT EXISTS repos_root_commit ON repos(root_commit) WHERE root_commit IS NOT NULL AND root_commit <> '';

-- A declared mirror: fork sync pushes the source's default branch to it, as it
-- does to a forge-confirmed sibling fork. Never inferred; `enabled` keeps its
-- meaning (whether a sync pushes there now).
ALTER TABLE fork_sync_remote_prefs ADD COLUMN mirror INTEGER NOT NULL DEFAULT 0;
