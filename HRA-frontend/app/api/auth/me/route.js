import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { logServerError } from "@/lib/serverLogger";

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    if (!session) {
      return NextResponse.json({ user: null });
    }
    return NextResponse.json({
      user: {
        id: session.id,
        email: session.email,
        name: session.name,
        role: session.role,
      },
    });
  } catch (error) {
    logServerError({ route: "/api/auth/me", role: session?.role, status: 200, error });
    return NextResponse.json({ user: null });
  }
}
