import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { applyOverride } from "@/lib/rate.js";
import { fetchDateReportAvailability, formatMissingReportFilesText } from "@/lib/rating/pythonData.js";
import { invalidateServerCache } from "@/lib/serverCache.js";
import { logServerError } from "@/lib/serverLogger";

export async function POST(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.OVERRIDE_RATING, session);

    const body = await request.json().catch(() => ({}));
    const { entryId, finalChange, reason } = body;

    if (!entryId) {
      return NextResponse.json({ error: "entryId is required" }, { status: 400 });
    }

    if (!Number.isFinite(Number(finalChange))) {
      return NextResponse.json(
        { error: "Override needs a final rating change" },
        { status: 400 }
      );
    }

    if (!reason || !String(reason).trim()) {
      return NextResponse.json(
        { error: "Override needs a reason" },
        { status: 400 }
      );
    }

    const entry = await db.raceEntry.findUnique({
      where: { id: parseInt(entryId, 10) },
      include: {
        race: true,
        horse: true,
        rating: true,
      },
    });

    if (!entry) {
      return NextResponse.json({ error: "RaceEntry not found" }, { status: 404 });
    }

    if (entry.race.status === "REVIEWED") {
      return NextResponse.json(
        { error: "Cannot modify or override an entry on a REVIEWED race" },
        { status: 400 }
      );
    }

    if (!entry.rating) {
      return NextResponse.json(
        { error: "Cannot override an entry without an automated rating" },
        { status: 400 }
      );
    }

    const openRacesForHold = await db.race.findMany({
      where: { status: "OPEN" },
      select: { raceDate: true },
    });
    const openDatesForHold = Array.from(
      new Set([
        entry.race.raceDate.toISOString().slice(0, 10),
        ...openRacesForHold.map((r) => r.raceDate.toISOString().slice(0, 10)),
      ])
    ).sort();
    const availRes = await fetchDateReportAvailability(openDatesForHold);
    if (!availRes.ok) {
      return NextResponse.json(
        { error: "Cannot verify daily reports for this race date; override is on hold" },
        { status: 400 }
      );
    }
    if (Array.isArray(availRes.missingFiles) && availRes.missingFiles.length > 0) {
      return NextResponse.json(
        { error: formatMissingReportFilesText(availRes.missingFiles) },
        { status: 400 }
      );
    }

    const recRating = entry.rating?.recommendedRating ?? entry.horse.currentRating ?? 30;
    const recChange = entry.rating?.recommendedChange ?? 0;
    const now = new Date();

    const overrideResult = applyOverride(
      {
        horseId: entry.horse.horseId,
        horseName: entry.horse.name,
        recommendedRating: recRating,
        recommendedChange: recChange,
        status: entry.rating?.status || "RATED",
        reasons: entry.rating?.reasons || [],
      },
      {
        finalChange: Number(finalChange),
        reason: String(reason).trim(),
        userId: session.id,
        at: now,
      }
    );

    const patternDetails = "Python ML Backend (BTC Hybrid Model)";
    const engineReasonsArr = Array.isArray(entry.rating?.reasons)
      ? entry.rating.reasons.filter(Boolean)
      : entry.rating?.reasons
      ? [String(entry.rating.reasons)]
      : [];
    const engineJustification = engineReasonsArr.join(" · ");

    await db.$transaction(async (tx) => {
      await tx.decision.upsert({
        where: { entryId: entry.id },
        update: {
          finalChange: overrideResult.finalChange,
          finalRating: overrideResult.finalRating,
          overridden: true,
          overrideReason: overrideResult.override.reason,
          userId: session.id,
          decidedAt: now,
        },
        create: {
          entryId: entry.id,
          finalChange: overrideResult.finalChange,
          finalRating: overrideResult.finalRating,
          overridden: true,
          overrideReason: overrideResult.override.reason,
          userId: session.id,
          decidedAt: now,
        },
      });

      await tx.auditLog.create({
        data: {
          action: "OVERRIDE",
          entity: "Horse",
          entityId: entry.horse.horseId,
          userId: session.id,
          reason: overrideResult.override.reason,
          before: {
            horseName: entry.horse.name,
            raceNo: entry.race.raceNo,
            raceDate: entry.race.raceDate,
            distance: entry.race.distance,
            currentRating: entry.horse.currentRating,
            recommendedRating: recRating,
            recommendedChange: recChange,
            status: entry.rating?.status || "RATED",
            reasons: engineReasonsArr,
            engineJustification,
            patternDetails,
          },
          after: {
            horseName: entry.horse.name,
            raceNo: entry.race.raceNo,
            raceDate: entry.race.raceDate,
            distance: entry.race.distance,
            finalRating: overrideResult.finalRating,
            finalChange: overrideResult.finalChange,
            overridden: true,
            overrideReason: overrideResult.override.reason,
            patternDetails,
          },
        },
      });
    });

    // Invalidate server cache so fresh override data is served
    invalidateServerCache();

    return NextResponse.json({
      ok: true,
      entryId: entry.id,
      finalChange: overrideResult.finalChange,
      finalRating: overrideResult.finalRating,
      overrideReason: overrideResult.override.reason,
      user: session.name,
      decidedAt: overrideResult.override.at.toISOString(),
    });
  } catch (error) {
    const status = error.status || 400;
    logServerError({ route: "/api/rating-engine/override", role: session?.role, status, error });
    return NextResponse.json(
      { error: error.message || "Failed to validate override" },
      { status }
    );
  }
}
