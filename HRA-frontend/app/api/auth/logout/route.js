import { NextResponse } from "next/server";
import { getSession, shouldUseSecureCookies, SESSION_COOKIE_NAME } from "@/lib/auth";
import { safeWriteAuditLog, AUDIT_ACTIONS } from "@/lib/auditLog";
import { logServerError } from "@/lib/serverLogger";

export async function POST(request) {
  let session = null;
  try {
    session = await getSession(request);

    if (session?.id) {
      await safeWriteAuditLog({
        userId: Number(session.id) || null,
        action: AUDIT_ACTIONS.LOGOUT,
        entity: "User",
        entityId: String(session.id),
        reason: "Signed out",
        after: {
          email: session.email || null,
          name: session.name || null,
          role: session.role || null,
        },
      });
    }

    const response = NextResponse.json({ ok: true, message: "Logged out successfully" });

    // Expire the session cookie immediately
    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: "",
      httpOnly: true,
      secure: shouldUseSecureCookies(),
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });

    return response;
  } catch (error) {
    logServerError({ route: "/api/auth/logout", role: session?.role, status: 500, error });
    return NextResponse.json(
      { error: "Failed to process logout" },
      { status: 500 }
    );
  }
}
