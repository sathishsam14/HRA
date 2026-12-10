// app/api/rating-engine/re-rate/route.js
// Triggers whole-meeting rating calculation via Python ML backend (/api/predict-meeting),
// and warns when Generate is used while an earlier race day is not yet fully confirmed.

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { rateMeeting } from "@/lib/rate";
import { invalidateServerCache } from "@/lib/serverCache.js";
import { safeWriteAuditLog, sanitizeAuditErrorMessage, AUDIT_ACTIONS } from "@/lib/auditLog";

export async function POST(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.GENERATE_RATINGS, session);

    const body = await request.json().catch(() => ({}));
    const requestedDate =
      body?.raceDate && body.raceDate !== "ALL"
        ? String(body.raceDate).slice(0, 10)
        : null;

    const openRaces = await db.race.findMany({
      where: { status: { not: "REVIEWED" } },
      select: { id: true, venue: true, raceDate: true, raceNo: true },
      orderBy: [{ raceDate: "asc" }, { raceNo: "asc" }],
    });

    const openByDate = new Map();
    for (const r of openRaces) {
      const iso = r.raceDate.toISOString().slice(0, 10);
      if (!openByDate.has(iso)) openByDate.set(iso, []);
      openByDate.get(iso).push(r.raceNo);
    }

    const sortedOpenDates = Array.from(openByDate.keys()).sort();
    const referenceDate =
      requestedDate ||
      (sortedOpenDates.length > 0 ? sortedOpenDates[sortedOpenDates.length - 1] : null);

    const earlierUnconfirmedDays = [];
    if (referenceDate) {
      for (const d of sortedOpenDates) {
        if (d < referenceDate) {
          earlierUnconfirmedDays.push({
            raceDate: d,
            openRaceNos: openByDate.get(d),
          });
        }
      }
    }

    let warning = null;
    if (earlierUnconfirmedDays.length > 0) {
      const desc = earlierUnconfirmedDays
        .map((x) => `${x.raceDate} (Race ${x.openRaceNos.join(", ")})`)
        .join("; ");
      warning = `Earlier race day(s) are not yet fully confirmed: ${desc}. Confirmed races/reports from those days are not in master yet.`;
    }

    const result = await rateMeeting(null, session?.id ?? null);
    invalidateServerCache();

    return NextResponse.json({
      success: true,
      message: `Whole meeting (${result.racesRated} open races, ${result.entriesRated} horses) rated via Python ML Engine!`,
      count: result.racesRated,
      entriesRated: result.entriesRated,
      warning,
      earlierUnconfirmedDays,
    });
  } catch (error) {
    console.error("Re-rate error:", error);
    const status = error.status || 500;
    if (status >= 500 || !error.status) {
      const safeErr = sanitizeAuditErrorMessage(error);
      await safeWriteAuditLog({
        userId: typeof session?.id === "number" ? session.id : null,
        action: AUDIT_ACTIONS.ERROR,
        entity: "Race",
        entityId: "re-rate",
        reason: safeErr,
        after: { scope: "Rating generation failure", message: safeErr },
      });
    }
    return NextResponse.json(
      { error: error.message || "Failed to trigger auto-rating" },
      { status }
    );
  }
}
