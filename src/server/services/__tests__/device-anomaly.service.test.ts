/**
 * @jest-environment node
 *
 * Integration / unit tests for device-anomaly.service.ts
 *
 * Uses mocked DB and Redis so no real infrastructure is needed.
 * Covers:
 *   - New device: device registered, SMS alert sent, audit log written
 *   - Known device, same country: no anomaly
 *   - Known device, new country: requiresReauth = true, SMS sent, audit log written
 *   - OTP failure below threshold: no lock
 *   - OTP failure at threshold (5): account locked, SMS sent, audit log written
 *   - clearOtpFailures resets counter
 *
 * Closes #729
 */

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockQuery = jest.fn();
jest.mock("@/lib/db", () => ({ default: { query: mockQuery } }));

const mockGet = jest.fn();
const mockSet = jest.fn();
const mockIncr = jest.fn();
const mockExpire = jest.fn();
const mockDel = jest.fn();
jest.mock("@/lib/redis", () => ({
  getRedisClient: jest.fn().mockResolvedValue({
    get: mockGet,
    set: mockSet,
    incr: mockIncr,
    expire: mockExpire,
    del: mockDel,
  }),
}));

const mockGetCountryFromIp = jest.fn();
jest.mock("@/lib/device", () => ({
  getCountryFromIp: mockGetCountryFromIp,
  buildFingerprint: jest.fn(),
  getClientIp: jest.fn(),
}));

const mockSendNewDeviceAlert = jest.fn();
jest.mock("@/lib/sms", () => ({
  sendNewDeviceAlert: mockSendNewDeviceAlert,
  sendOtp: jest.fn(),
  sendGiftInvitation: jest.fn(),
}));

jest.mock("@/server/config", () => ({
  serverConfig: {
    app: { url: "https://lumigift.com" },
    termii: { apiKey: "", senderId: "" },
  },
}));

jest.mock("@/lib/logger", () => ({
  serviceLogger: () => ({
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  }),
}));

import {
  checkLoginAnomaly,
  recordOtpFailure,
  clearOtpFailures,
  getOtpFailureCount,
} from "@/server/services/device-anomaly.service";

const USER_ID = "user-test-123";
const PHONE = "+2348012345678";
const FINGERPRINT = "aabbccdd1122334455";
const IP = "1.2.3.4";

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCountryFromIp.mockResolvedValue("Nigeria");
  mockSendNewDeviceAlert.mockResolvedValue(undefined);
  // Default: audit_logs insert succeeds
  mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
});

// ── OTP failure tracking ──────────────────────────────────────────────────────

describe("recordOtpFailure / clearOtpFailures / getOtpFailureCount", () => {
  it("increments the failure counter and sets TTL on first failure", async () => {
    mockIncr.mockResolvedValue(1);
    const count = await recordOtpFailure(FINGERPRINT);
    expect(count).toBe(1);
    expect(mockExpire).toHaveBeenCalledWith(expect.stringContaining(FINGERPRINT), 3600);
  });

  it("does not set TTL on subsequent failures", async () => {
    mockIncr.mockResolvedValue(3);
    await recordOtpFailure(FINGERPRINT);
    expect(mockExpire).not.toHaveBeenCalled();
  });

  it("clearOtpFailures deletes the Redis key", async () => {
    await clearOtpFailures(FINGERPRINT);
    expect(mockDel).toHaveBeenCalledWith(expect.stringContaining(FINGERPRINT));
  });

  it("getOtpFailureCount returns 0 when key is absent", async () => {
    mockGet.mockResolvedValue(null);
    const count = await getOtpFailureCount(FINGERPRINT);
    expect(count).toBe(0);
  });

  it("getOtpFailureCount returns the stored value", async () => {
    mockGet.mockResolvedValue("4");
    const count = await getOtpFailureCount(FINGERPRINT);
    expect(count).toBe(4);
  });
});

// ── OTP brute-force via checkLoginAnomaly ─────────────────────────────────────

describe("checkLoginAnomaly — OTP brute-force", () => {
  it("does not lock account when failure count is below threshold", async () => {
    mockIncr.mockResolvedValue(3); // 3 < 5

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, IP, true);

    expect(result.accountLocked).toBe(false);
    expect(result.detected).not.toContain("otp_brute_force");
    expect(mockQuery).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE users SET locked_at"),
      expect.anything()
    );
  });

  it("locks account and sends alert at threshold (5 failures)", async () => {
    mockIncr.mockResolvedValue(5);
    // lockAccount call
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, IP, true);

    expect(result.accountLocked).toBe(true);
    expect(result.detected).toContain("otp_brute_force");

    // audit log written
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_logs"),
      expect.arrayContaining([USER_ID, expect.stringContaining("otp_brute_force")])
    );

    // SMS alert sent (fire-and-forget)
    expect(mockSendNewDeviceAlert).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ country: "Nigeria" })
    );
  });
});

// ── New device ────────────────────────────────────────────────────────────────

describe("checkLoginAnomaly — new device", () => {
  it("registers the device, sends SMS alert, and writes audit log", async () => {
    // First query: SELECT from known_devices → no rows (new device)
    // Subsequent queries: INSERT known_devices + INSERT audit_logs
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // known_devices SELECT
      .mockResolvedValue({ rows: [], rowCount: 1 }); // INSERT calls

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, IP, false);

    expect(result.detected).toContain("new_device");
    expect(result.requiresReauth).toBe(false);

    // Device inserted
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO known_devices"),
      expect.arrayContaining([USER_ID, FINGERPRINT, "Nigeria"])
    );

    // Audit log written
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_logs"),
      expect.arrayContaining([USER_ID, expect.stringContaining("new_device")])
    );

    // SMS alert fired
    expect(mockSendNewDeviceAlert).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ country: "Nigeria" })
    );
  });
});

// ── Known device, same country ────────────────────────────────────────────────

describe("checkLoginAnomaly — known device, same country", () => {
  it("updates last_seen_at, no anomaly detected", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ last_country: "Nigeria" }], rowCount: 1 }) // known_devices SELECT
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, IP, false);

    expect(result.detected).toHaveLength(0);
    expect(result.requiresReauth).toBe(false);
    expect(mockSendNewDeviceAlert).not.toHaveBeenCalled();
  });
});

// ── Known device, new country ─────────────────────────────────────────────────

describe("checkLoginAnomaly — known device, new country", () => {
  it("requires reauth, sends SMS alert, writes audit log", async () => {
    mockGetCountryFromIp.mockResolvedValue("United Kingdom");

    mockQuery
      .mockResolvedValueOnce({ rows: [{ last_country: "Nigeria" }], rowCount: 1 }) // known_devices SELECT
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, "5.6.7.8", false);

    expect(result.detected).toContain("new_country");
    expect(result.requiresReauth).toBe(true);

    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_logs"),
      expect.arrayContaining([USER_ID, expect.stringContaining("new_country")])
    );

    expect(mockSendNewDeviceAlert).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({ country: "United Kingdom" })
    );
  });

  it("does not require reauth when previous country is 'Unknown location'", async () => {
    mockGetCountryFromIp.mockResolvedValue("Nigeria");

    mockQuery
      .mockResolvedValueOnce({
        rows: [{ last_country: "Unknown location" }],
        rowCount: 1,
      })
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const result = await checkLoginAnomaly(USER_ID, PHONE, FINGERPRINT, IP, false);

    expect(result.detected).not.toContain("new_country");
    expect(result.requiresReauth).toBe(false);
  });
});
