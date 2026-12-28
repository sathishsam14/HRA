export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { applyOverride } from "@/lib/rate.js";
import { invalidateServerCache } from "@/lib/serverCache.js";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import { fetchDateReportAvailability, formatMissingReportFilesText } from "@/lib/rating/pythonData";
import { loadRaceExtrasLookup } from "@/lib/rating/raceExtras";
import { resetStorageFetchCooldown } from "@/lib/storageSync";
import { safeWriteAuditLog, sanitizeAuditErrorMessage, AUDIT_ACTIONS } from "@/lib/auditLog";
import { logServerError } from "@/lib/serverLogger";

export async function POST(request) {
  let session = null;
  let race = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.SUBMIT_RACE, session);

    const body = await request.json().catch(() => ({}));
    const { raceId, decisions } = body;

    if (!raceId) {
      return NextResponse.json({ error: "raceId is required" }, { status: 400 });
    }

    if (!Array.isArray(decisions) || decisions.length === 0) {
      return NextResponse.json(
        { error: "decisions list is required and cannot be empty" },
        { status: 400 }
      );
    }

    race = await db.race.findUnique({
      where: { id: parseInt(raceId, 10) },
      include: {
        entries: {
          include: {
            horse: true,
            rating: true,
            decision: true,
          },
        },
      },
    });

    if (!race) {
      return NextResponse.json({ error: "Race not found" }, { status: 404 });
    }

    // Confirmed races are immutable everywhere
    if (race.status === "REVIEWED") {
      return NextResponse.json(
        { error: "Race is already REVIEWED and cannot be submitted again" },
        { status: 400 }
      );
    }

    const unratedEntry = race.entries.find((e) => !e.rating);
    if (unratedEntry) {
      return NextResponse.json(
        { error: `Cannot confirm Race ${race.raceNo}: entrant "${unratedEntry.horse?.name || unratedEntry.id}" has no rating` },
        { status: 400 }
      );
    }

    const openRacesForHold = await db.race.findMany({
      where: { status: "OPEN" },
      select: { raceDate: true },
    });
    const openDatesForHold = Array.from(
      new Set([
        race.raceDate.toISOString().slice(0, 10),
        ...openRacesForHold.map((r) => r.raceDate.toISOString().slice(0, 10)),
      ])
    ).sort();
    const availRes = await fetchDateReportAvailability(openDatesForHold);
    if (!availRes.ok) {
      return NextResponse.json(
        { error: "Cannot verify daily reports for this race date; race confirmation is on hold" },
        { status: 400 }
      );
    }
    if (Array.isArray(availRes.missingFiles) && availRes.missingFiles.length > 0) {
      return NextResponse.json(
        { error: formatMissingReportFilesText(availRes.missingFiles) },
        { status: 400 }
      );
    }

    const decisionMap = new Map(decisions.map((d) => [d.entryId, d]));
    const patternDetails = "Python ML Backend (BTC Hybrid Model)";

    const getRaceExtra = await loadRaceExtrasLookup(db);

    // Every entrant requires an explicit decision before submit (no silent fallback)
    for (const entry of race.entries) {
      const d = decisionMap.get(entry.id);
      if (!d || d.finalChange === null || d.finalChange === undefined || !Number.isFinite(Number(d.finalChange))) {
        return NextResponse.json(
          { error: `Missing handicapper final decision for entrant "${entry.horse.name}" (entryId: ${entry.id})` },
          { status: 400 }
        );
      }

      const isNeedsHandicapper = entry.rating?.status === "NEEDS_HANDICAPPER";
      if (isNeedsHandicapper) {
        if (!Number.isFinite(Number(d.finalRating))) {
          return NextResponse.json(
            {
              error: `NEEDS_HANDICAPPER row for "${entry.horse.name}" must be decided by the Handicapper before submit`,
            },
            { status: 400 }
          );
        }
      }

      // Check if override
      if (d.overridden) {
        if (!d.overrideReason || !String(d.overrideReason).trim()) {
          return NextResponse.json(
            { error: "Override needs a reason" },
            { status: 400 }
          );
        }

        // Validate override logic
        const recRating = entry.rating?.recommendedRating ?? entry.horse.currentRating ?? 30;
        const recChange = entry.rating?.recommendedChange ?? 0;
        try {
          applyOverride(
            {
              horseId: entry.horse.horseId,
              horseName: entry.horse.name,
              recommendedRating: recRating,
              recommendedChange: recChange,
              status: entry.rating?.status || "RATED",
              reasons: entry.rating?.reasons || [],
            },
            {
              finalChange: Number(d.finalChange),
              reason: String(d.overrideReason).trim(),
              userId: session.id,
              at: new Date(),
            }
          );
        } catch (err) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
      }
    }

    const pendingOverrideAudits = [];
    let overriddenCount = 0;
    await db.$transaction(async (tx) => {
      const now = new Date();

      for (const entry of race.entries) {
        const d = decisionMap.get(entry.id);
        const finalChange = Number(d.finalChange);
        const finalRating = Number(d.finalRating);
        const overridden = Boolean(d.overridden);
        const overrideReason = overridden ? String(d.overrideReason).trim() : null;
        if (overridden) overriddenCount += 1;

        await tx.decision.upsert({
          where: { entryId: entry.id },
          update: {
            finalChange,
            finalRating,
            overridden,
            overrideReason,
            userId: session.id,
            decidedAt: now,
          },
          create: {
            entryId: entry.id,
            finalChange,
            finalRating,
            overridden,
            overrideReason,
            userId: session.id,
            decidedAt: now,
          },
        });

        // B. Update Horse.currentRating from the final rating
        await tx.horse.update({
          where: { id: entry.horseId },
          data: { currentRating: finalRating },
        });

        // C. Collect AuditLog row (written safely right after transaction commit so audit failures never break submit)
        if (overridden) {
          // Check if already logged by instant override save within the last hour
          const recentLog = await tx.auditLog.findFirst({
            where: {
              action: "OVERRIDE",
              entity: "Horse",
              entityId: entry.horse.horseId,
              userId: session.id,
              at: { gte: new Date(Date.now() - 60 * 60 * 1000) },
            },
            orderBy: { at: "desc" },
          });

          if (!recentLog || recentLog.after?.finalRating !== finalRating) {
            const engineReasonsArr = Array.isArray(entry.rating?.reasons)
              ? entry.rating.reasons.filter(Boolean)
              : entry.rating?.reasons
              ? [String(entry.rating.reasons)]
              : [];
            const engineJustification = engineReasonsArr.join(" · ");

            pendingOverrideAudits.push({
              action: AUDIT_ACTIONS.OVERRIDE,
              entity: "Horse",
              entityId: entry.horse.horseId,
              userId: session.id,
              reason: overrideReason || "Handicapper rating override",
              before: {
                horseName: entry.horse.name,
                raceNo: race.raceNo,
                raceDate: race.raceDate,
                distance: race.distance,
                currentRating: entry.horse.currentRating,
                recommendedRating: entry.rating?.recommendedRating,
                recommendedChange: entry.rating?.recommendedChange,
                status: entry.rating?.status,
                reasons: engineReasonsArr,
                engineJustification,
                patternDetails,
              },
              after: {
                horseName: entry.horse.name,
                raceNo: race.raceNo,
                raceDate: race.raceDate,
                distance: race.distance,
                finalRating,
                finalChange,
                overridden: true,
                overrideReason,
                patternDetails,
              },
            });
          }
        }
      }

      // D. Set Race status to REVIEWED
      await tx.race.update({
        where: { id: race.id },
        data: { status: "REVIEWED" },
      });
    });

    for (const overrideAudit of pendingOverrideAudits) {
      await safeWriteAuditLog(overrideAudit);
    }

    // Append confirmed race rows to Master BSM.xlsx synchronously; abort & restore OPEN on error
    const syncPayload = {
      venue: race.venue,
      race_date: race.raceDate.toISOString().slice(0, 10),
      season: race.season || "2026-27",
      category: race.category,
      race_no: race.raceNo,
      distance: race.distance,
      entries: race.entries.map((e) => {
        const d = decisionMap.get(e.id);
        if (!d || d.finalChange === null || d.finalChange === undefined || !Number.isFinite(Number(d.finalChange))) {
          throw new Error(`Missing handicapper decision for "${e.horse.name}"`);
        }
        const extra = getRaceExtra({
          raceDate: race.raceDate,
          raceNo: race.raceNo,
          horseName: e.horse.name,
        });
        const rawCurrat = extra?.currat !== undefined && extra?.currat !== null ? Number(extra.currat) : null;
        return {
          horse_name: e.horse.name,
          cardno: extra?.cardno ?? race.cardNo ?? null,
          currat: Number.isFinite(rawCurrat) ? rawCurrat : null,
          horse_weight: e.horseWeight ?? null,
          shoes: e.shoes ?? null,
          gate: e.startGate ?? null,
          weight_declare: extra?.weighthd ?? e.weightDeclare ?? null,
          jockey: e.jockey ?? null,
          weight_carried: extra?.weightcd ?? e.weightCarried ?? null,
          placing: extra?.placing ?? e.placing ?? null,
          timing: extra?.timing ?? e.timing ?? null,
          verdict: e.verdict ?? null,
          confirmed_change: Number(d.finalChange),
          trainer: e.trainer ?? e.horse.trainer ?? null,
          penetrometer: e.penetrometer ?? null,
          railing: e.railing ?? null,
        };
      }),
    };

    let pySyncData = {};
    try {
      const pyRes = await fetch(`${getPythonApiUrl()}/api/sync-confirmed-race`, {
        method: "POST",
        headers: getPythonHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(syncPayload),
        cache: "no-store",
      });
      pySyncData = await pyRes.json().catch(() => ({}));
      if (!pyRes.ok || !pySyncData.success) {
        const errMsg = pySyncData.detail || pySyncData.message || `Master BSM append failed (HTTP ${pyRes.status})`;
        const safeErr = sanitizeAuditErrorMessage(errMsg);
        await db.race.update({ where: { id: race.id }, data: { status: "OPEN" } }).catch(() => {});
        await safeWriteAuditLog({
          userId: session.id,
          action: AUDIT_ACTIONS.ERROR,
          entity: "MasterBSM",
          entityId: String(race.id),
          reason: safeErr,
          after: {
            scope: "Master append failure",
            raceId: race.id,
            raceNo: race.raceNo,
            raceDate: race.raceDate.toISOString().slice(0, 10),
            message: safeErr,
          },
        });
        return NextResponse.json(
          { error: errMsg },
          { status: pyRes.status || 500 }
        );
      }
    } catch (syncErr) {
      const safeErr = sanitizeAuditErrorMessage(syncErr);
      await db.race.update({ where: { id: race.id }, data: { status: "OPEN" } }).catch(() => {});
      await safeWriteAuditLog({
        userId: session.id,
        action: AUDIT_ACTIONS.ERROR,
        entity: "MasterBSM",
        entityId: String(race.id),
        reason: safeErr,
        after: {
          scope: "Master append failure",
          raceId: race.id,
          raceNo: race.raceNo,
          raceDate: race.raceDate.toISOString().slice(0, 10),
          message: safeErr,
        },
      });
      return NextResponse.json(
        { error: `Failed to append confirmed race to Master BSM: ${syncErr.message}` },
        { status: 502 }
      );
    }

    const confirmedRaceDate = race.raceDate.toISOString().slice(0, 10);
    await safeWriteAuditLog({
      userId: session.id,
      action: AUDIT_ACTIONS.CONFIRM_RACE,
      entity: "Race",
      entityId: String(race.id),
      reason: `Confirmed ${race.venue} Race ${race.raceNo} (${confirmedRaceDate}) · ${race.entries.length} horse(s)`,
      after: {
        raceId: race.id,
        venue: race.venue,
        raceNo: race.raceNo,
        raceDate: confirmedRaceDate,
        distance: race.distance,
        category: race.category,
        horseCount: race.entries.length,
        overriddenCount,
        appendedRows: pySyncData.appended_rows ?? 0,
      },
    });

    // Check if ALL races of this race day are now REVIEWED -> finalize master reports (append or no-report line)
    const remainingOpenForDay = await db.race.count({
      where: {
        raceDate: race.raceDate,
        status: { not: "REVIEWED" },
      },
    });

    let dayReportsFinalized = false;
    let reportAppendWarnings = [];
    let reportAppendDetails = null;
    if (remainingOpenForDay === 0) {
      const raceIsoDate = race.raceDate.toISOString().slice(0, 10);
      try {
        const repRes = await fetch(`${getPythonApiUrl()}/api/finalize-day-reports`, {
          method: "POST",
          headers: getPythonHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ race_date: raceIsoDate }),
          cache: "no-store",
        });
        const repData = await repRes.json().catch(() => ({}));
        if (!repRes.ok || !repData.success) {
          throw new Error(repData.detail || repData.message || `HTTP ${repRes.status}`);
        }
        dayReportsFinalized = true;
        reportAppendWarnings = Array.isArray(repData.warnings) ? repData.warnings : [];
        reportAppendDetails = repData.results || [];

        await safeWriteAuditLog({
          userId: session.id,
          action: AUDIT_ACTIONS.MASTER_REPORTS_FINALIZED,
          entity: "RACE_DAY",
          entityId: raceIsoDate,
          reason:
            reportAppendWarnings.length > 0
              ? `Finalized master reports with ${reportAppendWarnings.length} warning(s)`
              : "Finalized 4 master Word reports for race day",
          after: {
            raceDate: raceIsoDate,
            warnings: reportAppendWarnings,
            results: reportAppendDetails,
          },
        });
      } catch (repErr) {
        const safeErr = sanitizeAuditErrorMessage(repErr);
        await safeWriteAuditLog({
          userId: session.id,
          action: AUDIT_ACTIONS.ERROR,
          entity: "RACE_DAY",
          entityId: raceIsoDate,
          reason: safeErr,
          after: {
            scope: "Day-report finalize failure",
            raceDate: raceIsoDate,
            raceId: race.id,
            message: safeErr,
          },
        });
        return NextResponse.json(
          {
            error: `Race marked REVIEWED and appended to BSM, but finalizing master reports for ${raceIsoDate} failed: ${repErr.message}`,
          },
          { status: 500 }
        );
      }
    }

    // Invalidate server cache so MIS and Rating Engine immediately see reviewed race
    invalidateServerCache();
    const remainingOpenAll = await db.race.count({ where: { status: "OPEN" } });
    if (remainingOpenAll === 0) {
      resetStorageFetchCooldown();
    }

    return NextResponse.json({
      ok: true,
      message: "Race successfully submitted and marked as REVIEWED",
      raceId: race.id,
      decisionsCount: race.entries.length,
      appendedRows: pySyncData.appended_rows ?? 0,
      skippedRows: pySyncData.skipped_rows ?? 0,
      needsRebuild: pySyncData.needs_rebuild ?? true,
      dayReportsFinalized,
      reportAppendWarnings,
      reportAppendDetails,
    });
  } catch (error) {
    const status = error.status || 500;
    logServerError({ route: "/api/rating-engine/submit", role: session?.role, status, error });
    if (status >= 500 || !error.status) {
      const safeErr = sanitizeAuditErrorMessage(error);
      await safeWriteAuditLog({
        userId: typeof session?.id === "number" ? session.id : null,
        action: AUDIT_ACTIONS.ERROR,
        entity: "Race",
        entityId: race?.id ? String(race.id) : "submit",
        reason: safeErr,
        after: {
          scope: "Submit failure",
          raceId: race?.id ?? null,
          raceNo: race?.raceNo ?? null,
          message: safeErr,
        },
      });
    }
    return NextResponse.json(
      { error: error.message || "Failed to submit race decisions" },
      { status }
    );
  }
}
