import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { getCachedData, invalidateServerCache } from "@/lib/serverCache.js";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import { fetchDateReportAvailability } from "@/lib/rating/pythonData";
import { syncPendingBackendToDb, setHeldDatesActive } from "@/lib/storageSync";
import { rateMeeting } from "@/lib/rate.js";
import { logServerError } from "@/lib/serverLogger";

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.VIEW_DASHBOARD, session);

    // Check storage when opening Dashboard so any incoming current_race file finishes processing before rendering
    const openCountBeforeSync = await db.race.count({ where: { status: "OPEN" } });
    const syncRes = await syncPendingBackendToDb(session?.id ?? null, {
      forceFetch: openCountBeforeSync === 0,
      checkCurrentRaceOnly: openCountBeforeSync === 0,
    });
    if (syncRes?.hasNewStorageData || openCountBeforeSync === 0) {
      const openUnratedCount = await db.race.count({
        where: {
          status: "OPEN",
          entries: {
            some: {
              OR: [
                { rating: { is: null } },
                { rating: { is: { reasons: { equals: ["Pending"] } } } },
              ],
            },
          },
        },
      });
      if (openUnratedCount > 0 || (syncRes?.hasNewStorageData && (await db.race.count({ where: { status: "OPEN" } })) > 0)) {
        const rateRes = await rateMeeting(null, session?.id ?? null).catch(() => null);
        if (rateRes?.ok && rateRes.racesRated > 0) invalidateServerCache();
      }
    }

    const isAdmin = session?.role === "ADMIN";
    const payload = await getCachedData("dashboard_stats", isAdmin ? "admin" : "viewer", async () => {
      const [
        allOpenRaces,
        racesReviewed,
        overridesThisSeason,
        lastUploadedFiles,
        recentOverridesList,
      ] = await Promise.all([
        // Open races (filtered by complete daily reports below)
        db.race.findMany({
          where: { status: "OPEN" },
          orderBy: [{ raceDate: "desc" }, { raceNo: "asc" }],
          include: {
            entries: {
              select: { id: true },
            },
          },
        }),

        // B. Races reviewed
        db.race.count({ where: { status: "REVIEWED" } }),

        // D. Overrides this season
        db.decision.count({ where: { overridden: true } }),

        // E. Last 5 uploaded files with status
        db.uploadedFile.findMany({
          take: 5,
          orderBy: { uploadedAt: "desc" },
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
        }),

        // G. Recent 5 overrides from AuditLog
        db.auditLog.findMany({
          where: { action: "OVERRIDE" },
          take: 5,
          orderBy: { at: "desc" },
          include: {
            user: { select: { name: true, role: true } },
          },
        }),
      ]);

      const openDates = Array.from(
        new Set(allOpenRaces.map((r) => r.raceDate.toISOString().slice(0, 10)))
      ).sort();
      let readyOpenRaces = allOpenRaces;
      let skipDashboardCache = false;
      if (openDates.length > 0) {
        const availRes = await fetchDateReportAvailability(openDates);
        if (!availRes.ok) {
          readyOpenRaces = [];
          skipDashboardCache = true;
          setHeldDatesActive(true);
        } else {
          readyOpenRaces = allOpenRaces.filter(
            (r) => !availRes.missingByDate.has(r.raceDate.toISOString().slice(0, 10))
          );
          const hasHeld = availRes.missingByDate.size > 0;
          skipDashboardCache = hasHeld;
          setHeldDatesActive(hasHeld);
        }
      } else {
        setHeldDatesActive(false);
      }

      // A. Races awaiting review (only ready dates)
      const racesAwaitingReview = readyOpenRaces.length;
      // C. Horses needing the Handicapper (entries in ready OPEN races)
      const horsesNeedingHandicapper = readyOpenRaces.reduce((sum, r) => sum + r.entries.length, 0);
      // F. Open races list for dashboard table
      const openRacesList = readyOpenRaces.slice(0, 8);

      // Format last uploaded files
      const formattedFiles = lastUploadedFiles.map((f) => ({
        id: f.id,
        name: f.name,
        fileType: f.fileType,
        sizeKb: (f.size / 1024).toFixed(1),
        status: f.status,
        uploadedAt: f.uploadedAt.toISOString(),
        uploadedBy: f.user?.name || f.user?.email || "Automated Ingestion",
      }));

      // Format open races
      const formattedRaces = openRacesList.map((r) => ({
        id: r.id,
        venue: r.venue,
        raceDate: r.raceDate.toISOString().slice(0, 10),
        raceDateFormatted: r.raceDate.toLocaleDateString("en-GB", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        }),
        category: r.category,
        raceNo: r.raceNo,
        distance: r.distance,
        runners: r.entries.length,
        status: r.status,
      }));

      // Format overrides
      const formattedOverrides = recentOverridesList.map((a) => {
        const before = a.before || {};
        const after = a.after || {};
        return {
          id: a.id,
          at: a.at.toISOString(),
          horse: a.entityId,
          userName: a.user?.name || "Handicapper",
          reason: a.reason || "Manual handicapper discretion",
          beforeRating: before.currentRating ?? null,
          finalRating: after.finalRating ?? null,
          finalChange: after.finalChange ?? null,
        };
      });

      let patternAccuracy = null;
      if (isAdmin) {
        try {
          const [accRes, infoRes] = await Promise.all([
            fetch(`${getPythonApiUrl()}/api/accuracy`, {
              headers: getPythonHeaders(),
              cache: "no-store",
              signal: AbortSignal.timeout(10000),
            }),
            fetch(`${getPythonApiUrl()}/api/model-info`, {
              headers: getPythonHeaders(),
              cache: "no-store",
              signal: AbortSignal.timeout(10000),
            }).catch(() => null),
          ]);
          const infoJson = infoRes && infoRes.ok ? await infoRes.json().catch(() => null) : null;
          if (accRes.ok) {
            const acc = await accRes.json();
            if (acc.success && acc.test_count > 0) {
              const testedEntries = acc.test_count;
              const exactPct = acc.exact_pct ?? 0;
              const within1Pct = acc.within1_pct ?? 0;
              const within2Pct = acc.within2_pct ?? 0;
              patternAccuracy = {
                trainEntries: acc.train_count ?? 0,
                testedEntries,
                testPeriod: {
                  cutoffDate: acc.split_date || "2026-05-01",
                  maxDate: infoJson?.training_info?.max_date || "Present",
                },
                isWarning: within1Pct < 55,
                exactPct,
                exactCount: Math.round((exactPct / 100) * testedEntries),
                within1Pct,
                within1Count: Math.round((within1Pct / 100) * testedEntries),
                within2Pct,
                within2Count: Math.round((within2Pct / 100) * testedEntries),
                avgError: acc.mae ?? 0,
                measuredAt: acc.measured_at || null,
                modelVersion: acc.model_version ?? null,
                cached: Boolean(acc.cached),
                needsRebuild: Boolean(acc.needs_rebuild),
                benchmarks: Array.isArray(acc.benchmarks) ? acc.benchmarks : [],
                sameDayUnavailable: acc.same_day_unavailable || null,
              };
            }
          }
        } catch (e) {
          // Backend optional
        }
      }

      return {
        _skipCache: skipDashboardCache,
        stats: {
          racesAwaitingReview,
          racesReviewed,
          horsesNeedingHandicapper,
          overridesThisSeason,
        },
        patternAccuracy,
        lastUploadedFiles: formattedFiles,
        races: formattedRaces,
        recentOverrides: formattedOverrides,
      };
    });

    return NextResponse.json(payload);
  } catch (error) {
    logServerError({ route: "/api/dashboard/stats", role: session?.role, status: error.status || 500, error });
    return NextResponse.json(
      { error: error.message || "Failed to load dashboard statistics" },
      { status: error.status || 500 }
    );
  }
}
