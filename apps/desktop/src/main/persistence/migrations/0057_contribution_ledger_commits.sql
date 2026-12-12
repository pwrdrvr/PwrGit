-- Direct commits: non-merge commits on a repository's default branch that no
-- merged pull request brought in. They count only in the Lines unit. Each row
-- carries its repository, because contribution_ledger_repos keeps only
-- repositories that still have saved pull requests.
CREATE TABLE contribution_ledger_commits (
  profile_id TEXT NOT NULL,
  host TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  oid TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  metadata TEXT NOT NULL,
  PRIMARY KEY (profile_id, host, viewer_id, repo_id, oid),
  FOREIGN KEY (profile_id, host, viewer_id)
    REFERENCES contribution_ledger(profile_id, host, viewer_id) ON DELETE CASCADE
);

-- How far the direct-commit scan has read, per account.
CREATE TABLE contribution_ledger_commit_scans (
  profile_id TEXT NOT NULL,
  host TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  scanned_from TEXT NOT NULL,
  scanned_through TEXT NOT NULL,
  PRIMARY KEY (profile_id, host, viewer_id),
  FOREIGN KEY (profile_id, host, viewer_id)
    REFERENCES contribution_ledger(profile_id, host, viewer_id) ON DELETE CASCADE
);
