import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { requireAdmin } from "@/lib/platform/admin-auth";
import {
  appendAdminAuditLog,
  getPlatformAuthPolicy,
  savePlatformAuthPolicy,
  type AdminTwoFactorPolicy,
  type LoginMethodsPolicy,
} from "@/lib/platform/store-server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" };

export async function GET(req: NextRequest) {
  try {
    await requireAdmin(req, "admin");
    const policy = await getPlatformAuthPolicy();
    return NextResponse.json({ policy }, { headers: NO_STORE });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: NextRequest) {
  return updatePolicy(req);
}

/** The admin client uses PATCH; both verbs do the same thing. */
export async function PATCH(req: NextRequest) {
  return updatePolicy(req);
}

async function updatePolicy(req: NextRequest) {
  try {
    const ctx = await requireAdmin(req, "super_admin");
    const body = (await req.json().catch(() => ({}))) as {
      adminTwoFactor?: AdminTwoFactorPolicy;
      loginMethods?: LoginMethodsPolicy;
      confirmationCode?: string;
    };

    const next = await savePlatformAuthPolicy({
      ...(body.adminTwoFactor ? { adminTwoFactor: body.adminTwoFactor } : {}),
      ...(body.loginMethods ? { loginMethods: body.loginMethods } : {}),
    });

    await appendAdminAuditLog({
      actorId: ctx.admin.id,
      actorEmail: ctx.admin.email,
      actorRole: ctx.admin.role,
      action: "admin_auth_policy_updated",
      targetType: "admin_security",
      targetId: "platform_auth_policy",
      details: {
        adminTwoFactor: next.adminTwoFactor,
        loginMethods: next.loginMethods,
        // Confirmations are handled by the admin session; the value is never stored.
        confirmed: Boolean(body.confirmationCode),
      },
      req,
    });

    return NextResponse.json({ ok: true, policy: next }, { headers: NO_STORE });
  } catch (err) {
    return handleApiError(err);
  }
}
