-- Migration: device anomaly detection enhancements
-- Adds last_country tracking to known_devices and an account lock column to users.
-- Closes #729

-- Add last_country to known_devices (NULL = not yet recorded)
ALTER TABLE known_devices
  ADD COLUMN IF NOT EXISTS last_country TEXT DEFAULT NULL;

-- Add locked_at to users so the OTP brute-force handler can lock accounts.
-- NULL = not locked; non-NULL = locked at that timestamp.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ DEFAULT NULL;

-- Index for fast lookup of locked accounts at login time.
CREATE INDEX IF NOT EXISTS idx_users_locked_at
  ON users (locked_at)
  WHERE locked_at IS NOT NULL;
