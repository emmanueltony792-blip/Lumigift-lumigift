/**
 * POST /api/v1/admin/audit-rotation
 *
 * Records a secret rotation event in audit_logs.
 * Called by the secret-rotation CI workflow after a successful rotation.
 *
 * Authentication: Bearer token validated against ROTATION_AUDIT_API_KEY.
 *
 * Request body:
 * ```json
 * {
 *   "actor": "github-actions",
 *   "reason": "scheduled",
 *   "rotatedAt": "2024-01-06T02:00:00Z",
 *   "runUrl": "https://github.com/…/actions/runs/…",
 *   "secrets": ["NEXTAUTH_SECRET", "CSRF_SECRET"]
 * }
 * ```
 *
 * Closes #730
 */
import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { withErrorHandler } from "@/server/middleware";
import type { ApiResponse } from "@/types";

export const POST = withErrorHandler(async (req: NextRequest) => {
  // Validate the internal rotation key.
  const rotationKey = process.env.ROTATION_AUDIT_API_KEY;
  if (!rotationKey) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Rotation audit key not configured" },
      { status: 500 }
    );
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const [scheme, token] = authHeader.split(" ");
  if (scheme !== "Bearer" || token !== rotationKey) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "Unauthorised" },
      { status: 401 }
    );
  }

  const body = await req.json().catch(() => null);
  if (!body?.actor || !body?.rotatedAt) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, error: "actor and rotatedAt are required" },
      { status: 400 }
    );
  }

  await pool.query(
    `INSERT INTO audit_logs (event_type, metadata)
     VALUES ('secret_rotated', $1)`,
    [
      JSON.stringify({
        actor: body.actor,
        reason: body.reason ?? "scheduled",
        rotatedAt: body.rotatedAt,
        runUrl: body.runUrl ?? null,
        secrets: body.secrets ?? [],
      }),
    ]
  );

  return NextResponse.json<ApiResponse<{ recorded: boolean }>>({
    success: true,
    data: { recorded: true },
  });
});
