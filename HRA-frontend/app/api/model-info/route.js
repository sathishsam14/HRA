export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import { logServerError } from "@/lib/serverLogger";

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.VIEW_RATING_ENGINE, session);

    const res = await fetch(`${getPythonApiUrl()}/api/model-info`, {
      headers: getPythonHeaders(),
      cache: "no-store",
    });
    if (!res.ok) {
      return NextResponse.json(
        { success: false, master_data_loaded: false },
        { status: res.status }
      );
    }

    const data = await res.json();
    return NextResponse.json(data);
  } catch (error) {
    const status = error.status || 502;
    logServerError({ route: "/api/model-info", role: session?.role, status, error });
    return NextResponse.json(
      { success: false, master_data_loaded: false, error: error.message || "Failed to fetch model info" },
      { status }
    );
  }
}
