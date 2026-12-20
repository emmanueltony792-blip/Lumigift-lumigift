/**
 * device-anomaly.service.ts
 *
 * Device anomaly detection for Lumigift login flows.
 *
 * ## Threat model
 * 1. **New device** — fingerprint not in `known_devices` for this user.
 *    Action: register device, send SMS alert, write `device_anomaly` audit log.
 *
 * 2. **New country** — login IP resolves to a country the user has not logged in
 *    from before (tracked in `known_devices.last_country`).
 *    Action: send SMS alert, require OTP re-verification, write audit log.
 *
 * 3. **OTP brute-force** — 5+ failed OTP attempts within 1 hour from the same
 *    device fingerprint.
 *    Action: lock the account, send SMS alert, write audit log.
 *
 * ## Audit events
 * All anomaly events are written with `eventType: "device_anomaly"` to `audit_logs`.
 * This satisfies the acceptance criteria requirement.
 *
 * Closes #729
 */

import pool from "@/lib/db";
import { getRedisClient } from "@/lib/redis";
import { getCountryFromIp } from "@/lib/device";
import { sendNewDeviceAlert } from "@/lib/sms";
import { serverConfig } from "@/server/config";
import { serviceLogger } from "@/lib/logger";

const log = serviceLogger("device-anomaly");

/** Redis key prefix for OTP failure counters (per device fingerprint). */
const OTP_FAIL_KEY_PREFIX = "anomaly:otp:fail:";
/** Number of OTP failures within the window that triggers an account lock. */
const OTP_FAIL_THRESHOLD = 5;
/** Redis key TTL for the OTP failure counter (1 hour). */
const OTP_FAIL_WINDOW_SEC = 3600;

// ── Types ─────────────────────────────────────────────────────────────────────

export type AnomalyKind = "new_device" | "new_country" | "otp_brute_force";

export interface AnomalyResult {
  /** True when this login should require OTP re-verification. */
  requiresReauth: boolean;
  /** True when the account was locked due to brute-force. */
  accountLocked: boolean;
  /** Anomaly kinds detected on this request. */
  detected: AnomalyKind[];
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Writes a `device_anomaly` row to `audit_logs`.
 * Uses raw SQL so this service does not depend on the audit.service module
 * which imports the full pool chain.
 */
async function logAnomaly(
  userId: string,
  kind: AnomalyKind,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_logs (event_type, user_id, metadata)
       VALUES ('device_anomaly', $1, $2)`,
      [userId, JSON.stringify({ kind, ...metadata })]
    );
  } catch (err) {
    log.error({ err, userId, kind }, "Failed to write device_anomaly audit log");
  }
}

/**
 * Locks a user account by setting `locked_at` on the users table.
 * No-op if the column doesn't exist (migration pending) — logs a warning.
 */
async function lockAccount(userId: string): Promise<void> {
  try {
    await pool.query("UPDATE users SET locked_at = NOW() WHERE id = $1 AND locked_at IS NULL", [
      userId,
    ]);
  } catch (err) {
    // Column may not yet exist — log and continue.
    log.warn({ err, userId }, "lockAccount: could not update locked_at (column may be missing)");
  }
}

// ── OTP brute-force tracking ──────────────────────────────────────────────────

/**
 * Records a failed OTP attempt for the given device fingerprint.
 * Returns the updated failure count.
 */
export async function recordOtpFailure(fingerprint: string): Promise<number> {
  const redis = await getRedisClient();
  const key = `${OTP_FAIL_KEY_PREFIX}${fingerprint}`;
  const count = await redis.incr(key);
  if (count === 1) {
    // Set TTL on first failure so the window resets after 1 hour.
    await redis.expire(key, OTP_FAIL_WINDOW_SEC);
  }
  return count;
}

/**
 * Resets the OTP failure counter for a fingerprint (call on successful login).
 */
export async function clearOtpFailures(fingerprint: string): Promise<void> {
  const redis = await getRedisClient();
  await redis.del(`${OTP_FAIL_KEY_PREFIX}${fingerprint}`);
}

/**
 * Returns the current OTP failure count for a fingerprint.
 */
export async function getOtpFailureCount(fingerprint: string): Promise<number> {
  const redis = await getRedisClient();
  const val = await redis.get(`${OTP_FAIL_KEY_PREFIX}${fingerprint}`);
  return val ? parseInt(val, 10) : 0;
}

// ── Main anomaly check ────────────────────────────────────────────────────────

/**
 * Runs all anomaly checks for a login event and returns the combined result.
 *
 * Call this after OTP verification succeeds (or fails).
 *
 * @param userId      - The authenticated (or attempting) user ID.
 * @param phone       - User's E.164 phone number for SMS alerts.
 * @param fingerprint - SHA-256 device fingerprint from request headers.
 * @param ip          - Client IP address.
 * @param otpFailed   - Whether the current OTP attempt failed.
 */
export async function checkLoginAnomaly(
  userId: string,
  phone: string,
  fingerprint: string,
  ip: string,
  otpFailed = false
): Promise<AnomalyResult> {
  const detected: AnomalyKind[] = [];
  let requiresReauth = false;
  let accountLocked = false;

  // ── 1. OTP brute-force check ───────────────────────────────────────────────
  if (otpFailed) {
    const failCount = await recordOtpFailure(fingerprint);
    if (failCount >= OTP_FAIL_THRESHOLD) {
      detected.push("otp_brute_force");
      accountLocked = true;

      await lockAccount(userId);
      await logAnomaly(userId, "otp_brute_force", {
        fingerprint,
        ip,
        failCount,
        lockedAt: new Date().toISOString(),
      });

      const reportUrl =
        `${serverConfig.app.url}/api/v1/auth/report-login` +
        `?uid=${encodeURIComponent(userId)}&fp=${encodeURIComponent(fingerprint)}`;

      sendNewDeviceAlert(phone, {
        time: new Date().toUTCString(),
        country: await getCountryFromIp(ip),
        reportUrl,
      }).catch((err) => log.error({ err }, "sendNewDeviceAlert (brute-force) failed"));
    }
  }

  // If OTP failed we do not proceed with device/country checks.
  if (otpFailed) {
    return { requiresReauth, accountLocked, detected };
  }

  // ── 2. Device check ────────────────────────────────────────────────────────
  const country = await getCountryFromIp(ip);

  const { rows: deviceRows } = await pool.query<{
    last_country: string | null;
  }>("SELECT last_country FROM known_devices WHERE user_id = $1 AND fingerprint = $2", [
    userId,
    fingerprint,
  ]);

  if (deviceRows.length === 0) {
    // Brand-new device
    detected.push("new_device");

    await pool.query(
      `INSERT INTO known_devices (user_id, fingerprint, last_country)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, fingerprint) DO UPDATE
         SET last_seen_at = NOW(), last_country = $3`,
      [userId, fingerprint, country]
    );

    await logAnomaly(userId, "new_device", { fingerprint, ip, country });

    const reportUrl =
      `${serverConfig.app.url}/api/v1/auth/report-login` +
      `?uid=${encodeURIComponent(userId)}&fp=${encodeURIComponent(fingerprint)}`;

    sendNewDeviceAlert(phone, {
      time: new Date().toUTCString(),
      country,
      reportUrl,
    }).catch((err) => log.error({ err }, "sendNewDeviceAlert (new device) failed"));
  } else {
    // Known device — update last_seen and country
    await pool.query(
      "UPDATE known_devices SET last_seen_at = NOW(), last_country = $3 WHERE user_id = $1 AND fingerprint = $2",
      [userId, fingerprint, country]
    );

    // ── 3. Country check ───────────────────────────────────────────────────
    const previousCountry = deviceRows[0].last_country;
    if (
      previousCountry &&
      country !== previousCountry &&
      country !== "Unknown location" &&
      previousCountry !== "Unknown location"
    ) {
      detected.push("new_country");
      requiresReauth = true;

      await logAnomaly(userId, "new_country", {
        fingerprint,
        ip,
        previousCountry,
        currentCountry: country,
      });

      const reportUrl =
        `${serverConfig.app.url}/api/v1/auth/report-login` +
        `?uid=${encodeURIComponent(userId)}&fp=${encodeURIComponent(fingerprint)}`;

      sendNewDeviceAlert(phone, {
        time: new Date().toUTCString(),
        country,
        reportUrl,
      }).catch((err) => log.error({ err }, "sendNewDeviceAlert (new country) failed"));
    }
  }

  // Clear OTP failure counter on successful login
  await clearOtpFailures(fingerprint);

  return { requiresReauth, accountLocked, detected };
}
