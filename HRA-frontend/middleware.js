import { NextResponse } from "next/server";
import { jwtVerify } from "jose";
import { ROLES, getRoutePermission } from "./lib/permissions.js";
import { buildRedirectUrl } from "./lib/origin.js";

const SESSION_COOKIE_NAME = "hra_session";

function getSecretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return null;
  return new TextEncoder().encode(secret);
}

export async function middleware(request) {
  const { pathname } = request.nextUrl;

  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api/auth/login") ||
    pathname.includes(".") ||
    pathname === "/favicon.ico"
  ) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  let session = null;

  if (token) {
    try {
      const secret = getSecretKey();
      if (secret) {
        const { payload } = await jwtVerify(token, secret);
        session = payload;
      }
    } catch {
      session = null;
    }
  }

  if (pathname === "/login") {
    if (session) {
      return NextResponse.redirect(buildRedirectUrl("/dashboard", request));
    }
    return NextResponse.next();
  }

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }
    const loginUrl = buildRedirectUrl("/login", request);
    loginUrl.searchParams.set("from", pathname);
    return NextResponse.redirect(loginUrl);
  }

  const method = request.method.toUpperCase();
  const isWriteMethod = ["POST", "PUT", "PATCH", "DELETE"].includes(method);

  if (isWriteMethod && pathname.startsWith("/api/")) {
    if (pathname !== "/api/auth/logout" && session.role === ROLES.MANAGER) {
      return NextResponse.json(
        {
          error: "Forbidden: Manager role is read-only and cannot perform write operations",
        },
        { status: 403 }
      );
    }
  }

  const routeRule = getRoutePermission(pathname);
  if (routeRule && !routeRule.roles.includes(session.role)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        {
          error: `Forbidden: Role '${session.role}' is not allowed to access ${routeRule.path} (requires ${routeRule.roles.join(" or ")})`,
        },
        { status: 403 }
      );
    }
    return NextResponse.redirect(buildRedirectUrl("/dashboard", request));
  }

  if (pathname === "/") {
    return NextResponse.redirect(buildRedirectUrl("/dashboard", request));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for static files.
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
