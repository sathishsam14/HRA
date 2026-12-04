// app/api/model-info/route.js
// Server-side proxy for Python backend /api/model-info so the browser never calls the Python service directly.

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";

export async function GET(request) {
  try {
    const session = await getSession(request);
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
    console.error("Failed to fetch Python model-info:", error);
    const status = error.status || 502;
    return NextResponse.json(
      { success: false, master_data_loaded: false, error: error.message || "Failed to fetch model info" },
      { status }
    );
  }
}
