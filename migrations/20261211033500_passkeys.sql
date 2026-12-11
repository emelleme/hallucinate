-- Hallucinate WebAuthn Level 3 passkeys (scoped to rpId = request hostname, e.g. party.alta.live).
-- Completely separate from HeartBadge account passkeys used for payouts and account security.

CREATE TABLE IF NOT EXISTS game_passkeys (
  credential_id TEXT PRIMARY KEY,
  member_ref TEXT NOT NULL,
  public_key_spki TEXT NOT NULL,
  algorithm INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  device_label TEXT NOT NULL DEFAULT 'Personal device',
  transports_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_game_passkeys_member_ref
  ON game_passkeys(member_ref, created_at DESC);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'login')),
  member_ref TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_expiry
  ON webauthn_challenges(expires_at);
