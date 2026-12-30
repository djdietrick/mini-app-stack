-- The connector's OAuth state. Codes and tokens are stored by the SHA-256 hex
-- of their value, never the value itself. user_id is text, not a foreign key:
-- the same tables shape the Firestore layout, where ids are Firebase uids.

CREATE TABLE oauth_clients (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text,
  redirect_uris text[] NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_codes (
  code_hash      text PRIMARY KEY,
  client_id      uuid NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  user_id        text NOT NULL,
  email          text NOT NULL,
  display_name   text,
  scope          text NOT NULL,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL
);

CREATE TABLE oauth_tokens (
  token_hash   text PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id    uuid NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  user_id      text NOT NULL,
  email        text NOT NULL,
  display_name text,
  scope        text NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX oauth_codes_expires_at ON oauth_codes (expires_at);
CREATE INDEX oauth_tokens_expires_at ON oauth_tokens (expires_at);
