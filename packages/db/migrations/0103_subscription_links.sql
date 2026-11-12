-- An account whose subscription sign-in is another account's (2026-10-25). The runner runs this account's turns for
-- the provider ('claude' or 'chatgpt') in the source account's credential home, so one sign-in serves both accounts
-- and renewing it renews both. Set by an operator command. While a link stands it wins over the account's own sign-in
-- for that provider, and it goes with either account. State only, never a token.
CREATE TABLE IF NOT EXISTS subscription_links (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  source_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, provider)
);
