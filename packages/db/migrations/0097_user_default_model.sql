-- The model an account's new sessions start on, set by an administrator in Admin: Users. NULL keeps the server's rule:
-- DEFAULT_MODEL_ID when the account can use it, otherwise a model it can use.
ALTER TABLE users ADD COLUMN default_model_id TEXT;
