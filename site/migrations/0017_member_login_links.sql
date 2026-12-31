-- Short-lived, one-time links an admin can show to a member who cannot sign in
-- with Discord. Only a hash of the link token is stored.
CREATE TABLE member_login_links (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  discord_user_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  expires INTEGER NOT NULL,
  used_at INTEGER
) STRICT;
CREATE INDEX member_login_links_member ON member_login_links(member_id);
CREATE INDEX member_login_links_expires ON member_login_links(expires);
