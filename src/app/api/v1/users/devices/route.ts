/**
 * GET  /api/v1/users/devices — list trusted devices for the current user
 * DELETE /api/v1/users/devices?fingerprint=<fp> — revoke a trusted device
 *
 * Closes #729
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import pool from "@/lib/db";
import { withErrorHandler } from "@/server/middleware";
import type { ApiResponse } from "@/types";

export interface TrustedDevice {
  fingerprint: string;
  lastSeenAt: string;
  createdAt: string;
  lastCountry: string | null;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Unauthorised" },
      { status: 401 }
    );
  }

  const { rows } = await pool.query<{
    fingerprint: string;
    last_seen_at: Date;
    created_at: Date;
    last_country: string | null;
  }>(
    `SELECT fingerprint, last_seen_at, created_at, last_country
     FROM known_devices
     WHERE user_id = $1
     ORDER BY last_seen_at DESC`,
    [session.user.id]
  );

  const devices: TrustedDevice[] = rows.map((r) => ({
    fingerprint: r.fingerprint,
    lastSeenAt: r.last_seen_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    lastCountry: r.last_country,
  }));

  return NextResponse.json<ApiResponse<{ devices: TrustedDevice[] }>>({
    success: true,
    data: { devices },
  });
});

export const DELETE = withErrorHandler(async (req: NextRequest) => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Unauthorised" },
      { status: 401 }
    );
  }

  const { searchParams } = new URL(req.url);
  const fingerprint = searchParams.get("fingerprint");

  if (!fingerprint) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "fingerprint query parameter is required" },
      { status: 400 }
    );
  }

  const { rowCount } = await pool.query(
    "DELETE FROM known_devices WHERE user_id = $1 AND fingerprint = $2",
    [session.user.id, fingerprint]
  );

  if (!rowCount || rowCount === 0) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Device not found" },
      { status: 404 }
    );
  }

  return NextResponse.json<ApiResponse<{ revoked: boolean }>>({
    success: true,
    data: { revoked: true },
  });
});
