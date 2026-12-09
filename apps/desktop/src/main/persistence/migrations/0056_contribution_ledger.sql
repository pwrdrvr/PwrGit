CREATE TABLE contribution_ledger (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  login TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata TEXT NOT NULL,
  checkpoint TEXT,
  PRIMARY KEY (profile_id, host, viewer_id)
);

CREATE TABLE contribution_ledger_repos (
  profile_id TEXT NOT NULL,
  host TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  metadata TEXT NOT NULL,
  PRIMARY KEY (profile_id, host, viewer_id, repo_id),
  FOREIGN KEY (profile_id, host, viewer_id)
    REFERENCES contribution_ledger(profile_id, host, viewer_id) ON DELETE CASCADE
);

CREATE TABLE contribution_ledger_prs (
  profile_id TEXT NOT NULL,
  host TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  pr_id TEXT NOT NULL,
  metadata TEXT NOT NULL,
  PRIMARY KEY (profile_id, host, viewer_id, repo_id, pr_id),
  FOREIGN KEY (profile_id, host, viewer_id, repo_id)
    REFERENCES contribution_ledger_repos(profile_id, host, viewer_id, repo_id) ON DELETE CASCADE
);
