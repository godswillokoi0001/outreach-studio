import { NextResponse } from "next/server";
import { getPlatformAuthPolicy } from "@/lib/platform/store-server";

export const dynamic = "force-dynamic";

/**
 * Public, read-only login configuration. The sign-in screen needs to know which
 * buttons to show; nothing sensitive (secrets, admin policy) is returned.
 */
export async function GET() {
  try {
    const policy = await getPlatformAuthPolicy();
    return NextResponse.json(
      {
        loginMethods: policy.loginMethods,
        google: policy.loginMethods !== "email_password_only",
        emailPassword: policy.loginMethods !== "google_only",
      },
      { headers: { "Cache-Control": "public, max-age=0, must-revalidate" } },
    );
  } catch {
    // Never break sign-in because the policy document could not be read.
    return NextResponse.json(
      { loginMethods: "both", google: true, emailPassword: true },
      { headers: { "Cache-Control": "public, max-age=0, must-revalidate" } },
    );
  }
}
