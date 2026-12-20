import type { NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import { headers } from "next/headers";
import { verifyOtpSchema } from "@/types/schemas";
import pool from "@/lib/db";
import { createHash } from "crypto";
import { normalizePhone } from "@/lib/phone";
import { verifyOtp } from "@/lib/otp";
import { serviceLogger } from "@/lib/logger";
import { jwtRotationOptions } from "@/lib/jwt-rotation";
import { checkLoginAnomaly, recordOtpFailure } from "@/server/services/device-anomaly.service";

const log = serviceLogger("auth");

function fingerprintFromHeaders(ua: string, lang: string, enc: string): string {
  return createHash("sha256").update(`${ua}|${lang}|${enc}`).digest("hex");
}

const isProd = process.env.NODE_ENV === "production";

// Cookie security flags — enforced in production, relaxed locally so HTTP dev
// server works without HTTPS.
const secureCookieOptions = {
  httpOnly: true,
  sameSite: "strict" as const,
  secure: isProd,
  path: "/",
};

export const authOptions: NextAuthOptions = {
  session: { strategy: "jwt" },
  jwt: jwtRotationOptions,
  pages: {
    signIn: "/auth/login",
    error: "/auth/error",
  },
  cookies: {
    sessionToken: {
      name: isProd ? "__Secure-next-auth.session-token" : "next-auth.session-token",
      options: secureCookieOptions,
    },
    callbackUrl: {
      name: isProd ? "__Secure-next-auth.callback-url" : "next-auth.callback-url",
      options: secureCookieOptions,
    },
    csrfToken: {
      // CSRF token must be readable by the login form JS, so HttpOnly is false.
      // It is still Secure + SameSite=Strict in production.
      name: isProd ? "__Host-next-auth.csrf-token" : "next-auth.csrf-token",
      options: {
        ...secureCookieOptions,
        httpOnly: false,
      },
    },
  },
  providers: [
    CredentialsProvider({
      name: "Phone OTP",
      credentials: {
        phone: { label: "Phone", type: "text" },
        otp: { label: "OTP", type: "text" },
      },
      async authorize(credentials) {
        const parsed = verifyOtpSchema.safeParse(credentials);
        if (!parsed.success) return null;

        // parsed.data.phone is already E.164 (normalized by the Zod schema)
        const phone = normalizePhone(parsed.data.phone);
        if (!phone) return null;

        const result = await verifyOtp(phone, parsed.data.otp);
        if (!result.success) {
          // Track OTP failure for brute-force detection (fire-and-forget).
          try {
            const reqHeaders = await headers();
            const ua = reqHeaders.get("user-agent") ?? "";
            const lang = reqHeaders.get("accept-language") ?? "";
            const enc = reqHeaders.get("accept-encoding") ?? "";
            const fingerprint = fingerprintFromHeaders(ua, lang, enc);
            const ip = reqHeaders.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";

            // Look up userId for this phone to attribute the failure.
            const { rows: failRows } = await pool.query<{ id: string }>(
              "SELECT id FROM users WHERE phone = $1",
              [phone]
            );
            if (failRows.length > 0) {
              await checkLoginAnomaly(failRows[0].id, phone, fingerprint, ip, true);
            } else {
              // Unknown phone — still count fingerprint failures.
              await recordOtpFailure(fingerprint);
            }
          } catch (err) {
            log.error({ err }, "OTP failure anomaly tracking error");
          }
          // Throw so NextAuth surfaces the message; locked === true means HTTP 429 semantics.
          throw new Error(result.message);
        }

        const { rows } = await pool.query<{ id: string; phone: string; name: string }>(
          "SELECT id, phone, name FROM users WHERE phone = $1",
          [phone]
        );
        if (rows.length === 0) return null;
        const user = rows[0];

        // Anomaly detection: new device, new country, brute-force (success path)
        try {
          const reqHeaders = await headers();
          const ua = reqHeaders.get("user-agent") ?? "";
          const lang = reqHeaders.get("accept-language") ?? "";
          const enc = reqHeaders.get("accept-encoding") ?? "";
          const ip = reqHeaders.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
          const fingerprint = fingerprintFromHeaders(ua, lang, enc);

          const anomaly = await checkLoginAnomaly(user.id, user.phone, fingerprint, ip, false);

          if (anomaly.accountLocked) {
            throw new Error("Account locked due to too many failed OTP attempts.");
          }

          // If a new-country anomaly requires OTP re-verification, signal it
          // via the token so the session callback can surface it.
          if (anomaly.requiresReauth) {
            (user as Record<string, unknown>).requiresReauth = true;
          }
        } catch (err) {
          // Never block login due to anomaly-check errors unless it's intentional
          if (err instanceof Error && err.message.startsWith("Account locked")) throw err;
          log.error({ err }, "anomaly check error");
        }

        return user;
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.phone = (user as { phone?: string }).phone;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        (session.user as { id?: string }).id = token.id as string;
        (session.user as { phone?: string }).phone = token.phone as string;
      }
      return session;
    },
  },
};
