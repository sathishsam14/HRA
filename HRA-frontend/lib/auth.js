import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { ROLES, canPerform, PERMISSIONS } from "./permissions.js";

export { PERMISSIONS, ROLES, canPerform };

export const SESSION_COOKIE_NAME = "hra_session";
export const SESSION_EXPIRY_SECONDS = 8 * 60 * 60; // 8 hours (BRD / rule requirement)

export function shouldUseSecureCookies() {
  const raw = (process.env.COOKIE_SECURE ?? "").trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  return process.env.NODE_ENV === "production";
}

function getSecretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET environment variable is missing");
  }
  return new TextEncoder().encode(secret);
}

export async function verifyPassword(plaintext, hash) {
  if (!plaintext || !hash) return false;
  try {
    return await bcrypt.compare(plaintext, hash);
  } catch {
    return false;
  }
}

export async function createSessionToken(payload) {
  const secret = getSecretKey();
  return new SignJWT({
    id: payload.id,
    email: payload.email,
    name: payload.name,
    role: payload.role,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(secret);
}

async function verifySessionToken(token) {
  if (!token) return null;
  try {
    const secret = getSecretKey();
    const { payload } = await jwtVerify(token, secret);
    return payload;
  } catch {
    return null;
  }
}

export async function getSession(reqOrCookies) {
  try {
    let token = null;

    if (typeof reqOrCookies === "string") {
      token = reqOrCookies;
    } else if (reqOrCookies?.cookies?.get) {
      token = reqOrCookies.cookies.get(SESSION_COOKIE_NAME)?.value;
    } else if (reqOrCookies?.headers?.get) {
      const cookieHeader = reqOrCookies.headers.get("cookie") || "";
      const match = cookieHeader.match(new RegExp(`(?:^|; )${SESSION_COOKIE_NAME}=([^;]*)`));
      token = match ? decodeURIComponent(match[1]) : null;
    } else {
      // Default to Next.js next/headers cookies()
      const cookieStore = await cookies();
      token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    }

    if (!token) return null;
    return await verifySessionToken(token);
  } catch {
    return null;
  }
}

// Throws with .status (401/403) when unauthorized.
export async function requireRole(allowedRoles, session = null) {
  const currentSession = session || (await getSession());

  if (!currentSession) {
    const err = new Error("Authentication required");
    err.status = 401;
    throw err;
  }

  const roleList = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];

  if (!roleList.includes(currentSession.role)) {
    const err = new Error(`Forbidden: Role '${currentSession.role}' does not have required permissions`);
    err.status = 403;
    throw err;
  }

  return currentSession;
}
