# #311 Device Anomaly Detection — Design & Implementation Plan

## Status

Implemented in `feat/issue-729-device-anomaly-detection`.

---

## Overview

Device anomaly detection tracks login events to flag suspicious patterns:

1. **New device** — a fingerprint not previously seen for this user.
2. **New country** — the login IP resolves to a country different from the last login.
3. **OTP brute-force** — 5+ failed OTP attempts within 1 hour from the same device.

---

## Architecture

### Device fingerprint

Built in `src/lib/device.ts`:

```
SHA-256( user-agent | accept-language | accept-encoding )
```

Not cryptographically unique; used as a heuristic for "is this device known?".

### Storage

| Table                         | Purpose                                           |
| ----------------------------- | ------------------------------------------------- |
| `known_devices`               | Per-user set of trusted device fingerprints       |
| `known_devices.last_country`  | Country of last login from this device (nullable) |
| `users.locked_at`             | Non-null when account is brute-force locked       |
| `audit_logs`                  | `event_type = 'device_anomaly'` for every anomaly |
| Redis `anomaly:otp:fail:<fp>` | Rolling OTP failure counter (1-hour TTL)          |

### Service: `src/server/services/device-anomaly.service.ts`

```
checkLoginAnomaly(userId, phone, fingerprint, ip, otpFailed) → AnomalyResult
  ├── otpFailed = true → recordOtpFailure(fingerprint)
  │     ≥ 5 failures → lockAccount(userId) + alert SMS + audit log
  ├── new device → INSERT known_devices + alert SMS + audit log
  └── new country → alert SMS + audit log + requiresReauth = true
```

---

## Acceptance Criteria Mapping

| #   | Criterion                                                               | Implementation                                      |
| --- | ----------------------------------------------------------------------- | --------------------------------------------------- |
| 1   | New device login triggers email/SMS notification                        | `sendNewDeviceAlert` on new fingerprint             |
| 2   | New country sends alert + requires OTP re-verification                  | `requiresReauth` flag + alert SMS on country change |
| 3   | 5+ OTP failures → account lock + alert                                  | Redis counter; `lockAccount` + SMS at threshold     |
| 4   | Anomaly events written to `audit_logs` with `eventType: device_anomaly` | `logAnomaly` called for every anomaly kind          |
| 5   | User can review and revoke trusted devices                              | `GET/DELETE /api/v1/users/devices`                  |
| 6   | Integration test simulates new-device login and verifies notification   | `device-anomaly.service.test.ts`                    |

---

## Migration

`migrations/0008_device_anomaly.sql`:

- `ALTER TABLE known_devices ADD COLUMN IF NOT EXISTS last_country TEXT`
- `ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ`

---

## Security Notes

- The anomaly service **never blocks login** on internal errors (device check
  failures are caught and logged). Only intentional account locks propagate.
- `locked_at` is checked at login time — a locked account cannot authenticate
  until an admin clears the lock.
- The OTP failure counter key uses the device fingerprint, not IP, to avoid
  false positives from shared NAT addresses.
