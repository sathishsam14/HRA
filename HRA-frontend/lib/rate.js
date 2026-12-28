import { db } from "./db.js";
import { loadRaceExtrasLookup } from "./rating/raceExtras.js";
import { fetchDateReportAvailability } from "./rating/pythonData.js";
import { getPythonApiUrl, getPythonHeaders } from "./pythonApi.js";
import { safeWriteAuditLog, sanitizeAuditErrorMessage, AUDIT_ACTIONS } from "./auditLog.js";

export function raceType(category) {
  const c = String(category ?? "").trim().toUpperCase();
  if (!c) return null;
  if (/TERMS|MAIDEN|CLASSIC|SWEEPSTAKES|DERBY|OAKS|GUINEAS|CUP|TROPHY|MILLION|PLATE|STAKES/i.test(c)) {
    return "TERMS";
  }
  return "HANDICAP";
}

export function applyOverride(result, { finalChange, reason, userId, at = new Date() }) {
  if (!Number.isFinite(finalChange)) throw new Error("Override needs a final rating change");
  if (!reason || !String(reason).trim()) throw new Error("Override needs a reason");
  if (!userId) throw new Error("Override needs the user");
  const start = (result.recommendedRating ?? 0) - (result.recommendedChange ?? 0);
  return {
    ...result,
    override: { finalChange, reason: String(reason).trim(), userId, at },
    finalChange,
    finalRating: start + finalChange,
  };
}

// Whole-meeting features require rating all open races together in one backend call.
export async function rateMeeting(tx = null, userId = null) {
  const client = tx || db;

  const openRaces = await client.race.findMany({
    where: { status: { not: "REVIEWED" } },
    include: {
      entries: {
        include: {
          horse: true,
          rating: true,
        },
        orderBy: [
          { placing: "asc" },
          { id: "asc" },
        ],
      },
    },
    orderBy: [
      { raceDate: "asc" },
      { raceNo: "asc" },
      { id: "asc" },
    ],
  });

  if (openRaces.length === 0) {
    return { ok: true, racesRated: 0, entriesRated: 0, results: [], heldDates: [], reportCheckFailed: false };
  }

  const allRaceDates = Array.from(
    new Set(
      openRaces
        .map((r) => (r.raceDate ? r.raceDate.toISOString().slice(0, 10) : null))
        .filter(Boolean)
    )
  ).sort();

  const pythonApiUrl = getPythonApiUrl();
  const availCheck = await fetchDateReportAvailability(allRaceDates, pythonApiUrl);
  if (!availCheck.ok) {
    return {
      ok: false,
      racesRated: 0,
      entriesRated: 0,
      results: [],
      heldDates: [],
      reportCheckFailed: true,
      error: "Could not verify daily report availability",
    };
  }

  const missingFiles = Array.isArray(availCheck.missingFiles) ? availCheck.missingFiles : [];
  if (missingFiles.length > 0) {
    return {
      ok: true,
      racesRated: 0,
      entriesRated: 0,
      results: [],
      heldDates: allRaceDates,
      missingFiles,
      reportCheckFailed: false,
    };
  }

  const readyRaces = openRaces;
  const raceDates = allRaceDates;

  if (readyRaces.length === 0) {
    return {
      ok: true,
      racesRated: 0,
      entriesRated: 0,
      results: [],
      heldDates: [],
      reportCheckFailed: false,
    };
  }

  const meetingEntries = [];
  const entryMap = new Map();
  const getRaceExtra = await loadRaceExtrasLookup(client);

  for (const race of readyRaces) {
    const detectedType = raceType(race.category);
    if (detectedType && race.raceType !== detectedType) {
      await client.race.update({
        where: { id: race.id },
        data: { raceType: detectedType },
      });
    }

    const raceDateStr = race.raceDate.toISOString().slice(0, 10);

    for (const entry of race.entries) {
      const raceExtra = getRaceExtra({
        raceDate: race.raceDate,
        raceNo: race.raceNo,
        horseName: entry.horse.name,
      });

      const raceCurrat = raceExtra?.currat != null ? Number(raceExtra.currat) : null;
      const masterRating = entry.horse.currentRating != null ? Number(entry.horse.currentRating) : null;
      const currentRating = raceCurrat ?? masterRating ?? null;

      entryMap.set(entry.id, { entry, currentRating });

      meetingEntries.push({
        entry_id: entry.id,
        race_id: race.id,
        racedate: raceDateStr,
        season: race.season || "2026-27",
        category: race.category,
        raceno: race.raceNo,
        distance: race.distance,
        currat: currentRating,
        horse_name: entry.horse.name,
        horse_weight: entry.horseWeight ?? null,
        shoes: entry.shoes || "A",
        gate: entry.startGate ?? null,
        jockey: entry.jockey ?? "Unknown",
        placing: entry.placing ?? null,
        timing: raceExtra?.timing || entry.timing || null,
        verdict: entry.verdict ?? null,
        trainer: entry.trainer || entry.horse.trainer || "Unknown",
        penetrometer: entry.penetrometer ?? null,
        railing: entry.railing ?? null,
      });
    }
  }

  if (raceDates.length > 0) {
    let appendBlocked = false;
    try {
      const appendRes = await fetch(`${pythonApiUrl}/api/append-day-reports`, {
        method: "POST",
        headers: getPythonHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ race_dates: raceDates }),
      });
      if (appendRes.ok) {
        const appendData = await appendRes.json().catch(() => ({}));
        if (Array.isArray(appendData?.missing_report_files) && appendData.missing_report_files.length > 0) {
          return {
            ok: true,
            racesRated: 0,
            entriesRated: 0,
            results: [],
            heldDates: raceDates,
            missingFiles: appendData.missing_report_files,
            reportCheckFailed: false,
          };
        }
        if (appendData?.success === false) {
          appendBlocked = true;
          const safeErr = sanitizeAuditErrorMessage(appendData.detail || appendData.message || "Pre-rating report append failed");
          await safeWriteAuditLog({
            userId: typeof userId === "number" ? userId : null,
            action: AUDIT_ACTIONS.ERROR,
            entity: "RACE_DAY",
            entityId: raceDates.join(","),
            reason: safeErr,
            after: { scope: "Master append failure", raceDates, message: safeErr },
          });
        } else if (Array.isArray(appendData.warnings) && appendData.warnings.length > 0) {
          console.warn("[RATE] Pre-rating report append warnings:", appendData.warnings);
        }
      } else {
        appendBlocked = true;
        console.warn(`[RATE] Python backend /api/append-day-reports returned status: ${appendRes.status}`);
        const safeErr = `Pre-rating report append returned HTTP ${appendRes.status}`;
        await safeWriteAuditLog({
          userId: typeof userId === "number" ? userId : null,
          action: AUDIT_ACTIONS.ERROR,
          entity: "RACE_DAY",
          entityId: raceDates.join(","),
          reason: safeErr,
          after: { scope: "Master append failure", raceDates, message: safeErr },
        });
      }
    } catch (appendErr) {
      appendBlocked = true;
      console.warn(`[RATE] Could not reach /api/append-day-reports at ${pythonApiUrl}:`, appendErr.message);
      const safeErr = sanitizeAuditErrorMessage(appendErr);
      await safeWriteAuditLog({
        userId: typeof userId === "number" ? userId : null,
        action: AUDIT_ACTIONS.ERROR,
        entity: "RACE_DAY",
        entityId: raceDates.join(","),
        reason: safeErr,
        after: { scope: "Master append failure", raceDates, message: safeErr },
      });
    }
    if (appendBlocked) {
      return {
        ok: false,
        racesRated: 0,
        entriesRated: 0,
        results: [],
        heldDates: [],
        reportCheckFailed: true,
        error: "Failed to merge daily reports into master before rating",
      };
    }
  }

  let ratings = [];
  let ratingErrorMsg = null;
  try {
    const response = await fetch(`${pythonApiUrl}/api/predict-meeting`, {
      method: "POST",
      headers: getPythonHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ entries: meetingEntries }),
    });

    if (response.ok) {
      const data = await response.json();
      if (data.success && Array.isArray(data.ratings)) {
        ratings = data.ratings;
      } else {
        ratingErrorMsg = data?.detail || data?.message || "Rating engine returned no predictions";
      }
    } else {
      ratingErrorMsg = `Rating engine returned HTTP ${response.status}`;
      console.warn(`[RATE] Python backend /api/predict-meeting returned status: ${response.status}`);
    }
  } catch (backendErr) {
    ratingErrorMsg = sanitizeAuditErrorMessage(backendErr);
    console.error(`[RATE] Could not reach Python backend at ${pythonApiUrl}:`, backendErr.message);
  }

  if (ratings.length === 0) {
    const safeErr = sanitizeAuditErrorMessage(
      ratingErrorMsg || "Python /api/predict-meeting did not return predictions"
    );
    await safeWriteAuditLog({
      userId: typeof userId === "number" ? userId : null,
      action: AUDIT_ACTIONS.ERROR,
      entity: "Race",
      entityId: readyRaces.map((r) => r.id).join(","),
      reason: safeErr,
      after: {
        scope: "Rating generation failure",
        raceDates,
        racesAttempted: readyRaces.length,
        message: safeErr,
      },
    });
    return {
      ok: false,
      racesRated: 0,
      entriesRated: 0,
      results: [],
      heldDates: [],
      reportCheckFailed: false,
      error: "Python /api/predict-meeting did not return predictions",
    };
  }

  for (const r of ratings) {
    if (r.entry_id == null) continue;
    const status = r.status || "RATED";
    const recommendedChange = r.recommended_change ?? 0;
    const recommendedRating = r.recommended_rating ?? null;
    const reasons = [r.justification || ""];

    await client.rating.upsert({
      where: { entryId: r.entry_id },
      update: {
        status,
        recommendedChange,
        recommendedRating,
        reasons,
      },
      create: {
        entryId: r.entry_id,
        status,
        recommendedChange,
        recommendedRating,
        reasons,
      },
    });
  }

  await safeWriteAuditLog({
    action: AUDIT_ACTIONS.GENERATE_RATINGS,
    entity: "Race",
    entityId: readyRaces.map((r) => r.id).join(","),
    userId: typeof userId === "number" ? userId : null,
    reason: `Generated ratings for ${ratings.length} horse(s) across ${readyRaces.length} race(s)`,
    after: {
      raceIds: readyRaces.map((r) => r.id),
      raceDates,
      racesRated: readyRaces.length,
      entriesRated: ratings.length,
    },
  });

  return {
    ok: true,
    racesRated: readyRaces.length,
    entriesRated: ratings.length,
    results: ratings,
    heldDates: [],
    reportCheckFailed: false,
  };
}
