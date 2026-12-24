// app/api/rating-engine/races/route.js
// Fetches races and entries for the Rating Engine screen, with filtering support.

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { loadRaceExtrasLookup } from "@/lib/rating/raceExtras";
import { getCachedData, invalidateServerCache } from "@/lib/serverCache.js";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import { rateMeeting } from "@/lib/rate.js";
import { syncPendingBackendToDb, setHeldDatesActive } from "@/lib/storageSync";
import {
  fetchDateReportAvailability,
  fetchReportEvidenceMap,
  formatReportRemarksForEntry,
  fetchHorseHistorySummary,
  getMissingReportLabels,
} from "@/lib/rating/pythonData";
import { logServerError } from "@/lib/serverLogger";

function formatIsoDisplayDate(isoDate) {
  if (!isoDate) return "";
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  if (isNaN(d.getTime())) return String(isoDate);
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.VIEW_RATING_ENGINE, session);

    // Trigger Python backend storage fetch (when cold or cooldown elapsed) -> pending-sync -> DB import
    const openCountBeforeSync = await db.race.count({ where: { status: "OPEN" } });
    const syncResult = await syncPendingBackendToDb(session?.id ?? null, {
      forceFetch: openCountBeforeSync === 0,
      checkCurrentRaceOnly: openCountBeforeSync === 0,
    });

    // Ensure all OPEN races are calculated automatically (using master + current reports) before rendering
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
    let shouldRateOpen = openUnratedCount > 0;
    if (!shouldRateOpen && syncResult?.hasNewStorageData) {
      const anyOpenCount = await db.race.count({ where: { status: "OPEN" } });
      shouldRateOpen = anyOpenCount > 0;
    }
    if (shouldRateOpen) {
      const rateRes = await rateMeeting(null, session?.id ?? null).catch(() => null);
      if (rateRes?.ok && rateRes.racesRated > 0) {
        invalidateServerCache();
      }
    }

    const { searchParams } = new URL(request.url);
    const cacheKey = searchParams.toString() || "default";

    const payload = await getCachedData("rating_races", cacheKey, async () => {
      const venueFilter = searchParams.get("venue");
      const dateFilter = searchParams.get("raceDate");
      const raceTypeFilter = searchParams.get("raceType");
      const raceNoFilter = searchParams.get("raceNo");
      const categoryFilter = searchParams.get("category");
      const distanceFilter = searchParams.get("distance");
      const statusFilter = searchParams.get("status");

      const targetStatus = statusFilter && statusFilter !== "ALL" ? statusFilter : "OPEN";
      const [allRacesRaw, openRacesMeta] = await Promise.all([
        db.race.findMany({
          where: statusFilter === "ALL" ? {} : { status: targetStatus },
          select: {
            venue: true,
            raceDate: true,
            raceNo: true,
            raceType: true,
            category: true,
            distance: true,
            status: true,
          },
          orderBy: [
            { raceDate: "asc" },
            { raceNo: "asc" },
          ],
        }),
        db.race.findMany({
          where: { status: "OPEN" },
          select: {
            id: true,
            raceDate: true,
          },
        }),
      ]);

      const pythonApiUrl = getPythonApiUrl();
      const openDates = Array.from(
        new Set(openRacesMeta.map((r) => r.raceDate.toISOString().slice(0, 10)))
      ).sort();
      const openCountByDate = new Map();
      for (const r of openRacesMeta) {
        const d = r.raceDate.toISOString().slice(0, 10);
        openCountByDate.set(d, (openCountByDate.get(d) || 0) + 1);
      }

      let reportCheckFailed = false;
      const heldDateSet = new Set();
      let heldDates = [];

      if (openDates.length > 0) {
        const availRes = await fetchDateReportAvailability(openDates, pythonApiUrl);
        if (!availRes.ok) {
          reportCheckFailed = true;
        } else {
          for (const d of openDates) {
            const missingReports = getMissingReportLabels(availRes.dateReports[d]);
            if (missingReports.length > 0) {
              heldDateSet.add(d);
              heldDates.push({
                raceDate: d,
                formattedDate: formatIsoDisplayDate(d),
                raceDateFormatted: formatIsoDisplayDate(d),
                missingReports,
                openRacesCount: openCountByDate.get(d) || 0,
              });
            }
          }
        }
      } else if (syncResult?.error) {
        reportCheckFailed = true;
      }

      setHeldDatesActive(reportCheckFailed || heldDates.length > 0);

      const isHeldOpenRace = (r) => {
        if (r.status !== "OPEN") return false;
        if (reportCheckFailed) return true;
        return heldDateSet.has(r.raceDate.toISOString().slice(0, 10));
      };

      const allRaces = allRacesRaw.filter((r) => !isHeldOpenRace(r));

      const venues = Array.from(new Set(allRaces.map((r) => r.venue))).filter(Boolean);
      const dates = Array.from(
        new Set(allRaces.map((r) => r.raceDate.toISOString().slice(0, 10)))
      ).filter(Boolean).sort();
      const raceTypes = Array.from(new Set(allRaces.map((r) => (r.raceType === "TERMS" ? "Terms" : "Handicap")))).filter(Boolean);

      const selectedDates =
        dateFilter && dateFilter !== "ALL"
          ? dateFilter
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s && s !== "ALL")
          : [];

      // The race list depends on the chosen date(s)
      const racesForDate =
        selectedDates.length > 0
          ? allRaces.filter((r) => selectedDates.includes(r.raceDate.toISOString().slice(0, 10)))
          : allRaces;
      const raceNos = Array.from(new Set(racesForDate.map((r) => r.raceNo))).sort((a, b) => a - b);

      const categories = Array.from(new Set(allRaces.map((r) => r.category))).filter(Boolean);
      const categoriesByType = {
        Handicap: Array.from(
          new Set(
            allRaces
              .filter((r) => String(r.raceType).toUpperCase() === "HANDICAP")
              .map((r) => r.category)
          )
        ).filter(Boolean),
        Terms: Array.from(
          new Set(
            allRaces
              .filter((r) => String(r.raceType).toUpperCase() === "TERMS")
              .map((r) => r.category)
          )
        ).filter(Boolean),
      };
      const distances = Array.from(new Set(allRaces.map((r) => r.distance))).filter(Boolean).sort((a, b) => a - b);

      const where = {};
      if (venueFilter && venueFilter !== "ALL") where.venue = venueFilter;
      if (selectedDates.length > 0) {
        const parsedDates = selectedDates
          .map((s) => new Date(s))
          .filter((d) => !isNaN(d.getTime()));
        if (parsedDates.length === 1) {
          where.raceDate = parsedDates[0];
        } else if (parsedDates.length > 1) {
          where.raceDate = { in: parsedDates };
        }
      } else if (statusFilter === "ALL" && allRaces.length > 0) {
        where.raceDate = allRaces[allRaces.length - 1].raceDate;
      }
      if (raceTypeFilter && raceTypeFilter !== "ALL") {
        const upperType = raceTypeFilter.toUpperCase();
        if (upperType === "HANDICAP" || upperType === "TERMS") {
          where.raceType = upperType;
        }
      }
      if (raceNoFilter && raceNoFilter !== "ALL") {
        const parsedNo = parseInt(raceNoFilter, 10);
        if (!isNaN(parsedNo)) where.raceNo = parsedNo;
      }
      if (categoryFilter && categoryFilter !== "ALL") where.category = categoryFilter;
      if (distanceFilter && distanceFilter !== "ALL") where.distance = parseInt(distanceFilter, 10);
      if (statusFilter === "ALL") {
        // All statuses
      } else {
        where.status = targetStatus;
      }

      const rawRaces = await db.race.findMany({
        where,
        take: 200,
        include: {
          entries: {
            include: {
              horse: true,
              rating: true,
              decision: {
                include: { user: { select: { id: true, name: true, role: true } } },
              },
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
        ],
      });

      const races = rawRaces.filter((r) => !isHeldOpenRace(r));

      const getRaceExtra = await loadRaceExtrasLookup();
      const horseNamesForPython = [];
      const historyRequestEntries = [];
      const seenHistoryKeys = new Set();
      const raceDatesForPython = new Set();
      for (const race of races) {
        const rDateStr = race.raceDate.toISOString().slice(0, 10);
        raceDatesForPython.add(rDateStr);
        for (const entry of race.entries) {
          const hName = entry.horse?.name;
          if (!hName) continue;
          horseNamesForPython.push(hName);
          const hk = `${hName.trim().toUpperCase()}|${rDateStr}`;
          if (!seenHistoryKeys.has(hk)) {
            seenHistoryKeys.add(hk);
            historyRequestEntries.push({ horse_name: hName, racedate: rDateStr });
          }
        }
      }

      let modelInfoOk = false;
      let masterDataReady = false;
      let masterEntries = 0;
      let trainingDateInfo = "";
      let modelSha256 = "";
      let reportEventsLoaded = 0;
      let loadedReportSources = [];
      let useConfirmedRaces = true;

      const [evidenceRes, historyRes, modelInfoResult] = await Promise.all([
        fetchReportEvidenceMap(horseNamesForPython, pythonApiUrl, Array.from(raceDatesForPython)),
        fetchHorseHistorySummary(historyRequestEntries, pythonApiUrl),
        races.length > 0
          ? fetch(`${pythonApiUrl}/api/model-info`, {
              headers: getPythonHeaders(),
              cache: "no-store",
              signal: AbortSignal.timeout(8000),
            })
              .then(async (r) => (r.ok ? { ok: true, data: await r.json() } : { ok: false }))
              .catch(() => ({ ok: false }))
          : Promise.resolve({ ok: false }),
      ]);

      if (modelInfoResult?.ok && modelInfoResult.data) {
        modelInfoOk = true;
        const info = modelInfoResult.data;
        masterDataReady = Boolean(info.master_data_loaded);
        masterEntries = info.master_entries || 0;
        modelSha256 = info.model_sha256 || "";
        reportEventsLoaded = info.report_events_loaded ?? 0;
        loadedReportSources = Array.isArray(info.loaded_report_sources) ? info.loaded_report_sources : [];
        useConfirmedRaces = info.use_confirmed_races !== undefined ? Boolean(info.use_confirmed_races) : true;
        const ti = info.training_info || {};
        if (ti.min_date && ti.max_date && ti.min_date !== "N/A") {
          trainingDateInfo = ` · ${ti.min_date} to ${ti.max_date}`;
        }
      }

      const formattedRaces = races.map((race) => {
        const displayRaceType = race.raceType === "TERMS" ? "Terms" : "Handicap";
        const raceDateStr = race.raceDate.toISOString().slice(0, 10);
        const entries = race.entries.map((entry) => {
          const horse = entry.horse || {};
          const horseUpper = String(horse.name || "").trim().toUpperCase();
          const rating = entry.rating || null;
          const decision = entry.decision || null;

          let reasonsExplanation = "No automated rating explanation available.";
          let cleanReasons = [];
          if (rating?.reasons) {
            const rawArr = Array.isArray(rating.reasons) ? rating.reasons : [String(rating.reasons)];
            cleanReasons = rawArr.map((r) => {
              if (typeof r !== "string") return r;
              return r
                .replace(/step value (\d+)\.0000/g, "step value $1")
                .replace(/step value (\d+\.\d+?)00/g, "step value $1")
                .replace(/step\(s\) = (-?\d+)\.00/g, "step(s) = $1");
            });
            reasonsExplanation = cleanReasons.join(" · ");
          }

          const raceExtra = getRaceExtra({
            raceDate: race.raceDate,
            raceNo: race.raceNo,
            horseName: horse.name,
          });

          const raceCurrat = raceExtra?.currat != null ? Number(raceExtra.currat) : null;
          const masterRating = horse.currentRating != null ? Number(horse.currentRating) : null;

          const startRating =
            raceCurrat ??
            (rating?.recommendedRating != null && rating?.recommendedChange != null
              ? rating.recommendedRating - rating.recommendedChange
              : masterRating);

          const isOverridden = decision ? decision.overridden : false;
          const finalChange = decision ? decision.finalChange : (rating?.recommendedChange ?? 0);
          const suggestedRating =
            startRating != null && rating?.recommendedChange != null
              ? startRating + rating.recommendedChange
              : (rating?.recommendedRating ?? null);
          const finalRating = decision
            ? decision.finalRating
            : (startRating != null ? startRating + finalChange : (rating?.recommendedRating ?? null));

          const pyEvents = evidenceRes.byHorse.get(horseUpper) || [];
          const formattedRemarks = formatReportRemarksForEntry(pyEvents, raceDateStr);
          const pyHistory = historyRes.summaries?.[horseUpper] || null;

          return {
            id: entry.id,
            entryId: entry.id,
            horseDbId: horse.id,
            horseId: horse.horseId || `HRS-${String(horse.id).padStart(6, "0")}`,
            horseName: horse.name || "Unknown Horse",
            sexCategory: horse.sexCategory || "—",
            previousRuns: horse.previousRuns ?? 0,
            careerRuns: pyHistory?.career_runs ?? null,
            lastRunDate: pyHistory?.last_run_date ?? null,
            layoffDays: pyHistory?.layoff_days ?? null,
            currentRating: startRating,
            startRating: startRating,
            placing: entry.placing ?? null,
            timing: entry.timing || "—",
            verdict: entry.verdict || "—",
            weightCarried: entry.weightCarried ?? null,
            weightDeclare: entry.weightDeclare ?? null,
            horseWeight: entry.horseWeight ?? null,
            jockey: entry.jockey || "—",
            trainer: entry.trainer || horse.trainer || "—",
            startGate: entry.startGate ?? null,
            shoes: entry.shoes || "—",
            penetrometer: entry.penetrometer ?? null,
            railing: entry.railing || "—",
            starterRemark: formattedRemarks.starterRemark,
            veterinaryRemark: formattedRemarks.veterinaryRemark,
            incidentRemark: formattedRemarks.incidentRemark,
            exception: formattedRemarks.exception,
            ratingStatus: rating?.status || "NOT_RATED",
            recommendedChange: rating?.recommendedChange ?? null,
            recommendedRating: rating?.recommendedRating ?? null,
            suggestedRating,
            reasons: cleanReasons,
            reasonsExplanation,
            overridden: isOverridden,
            overrideReason: decision?.overrideReason || null,
            finalChange,
            finalRating,
            decisionUser: decision?.user?.name || null,
            decidedAt: decision?.decidedAt ? decision.decidedAt.toISOString() : null,
            venue: race.venue,
            raceDate: race.raceDate.toISOString().slice(0, 10),
            raceSeason: race.season || "2026-27",
            raceType: displayRaceType,
            raceCategory: race.category,
            raceNo: race.raceNo,
            cardNo: race.cardNo ?? 1,
            distance: race.distance,
          };
        });

        return {
          id: race.id,
          venue: race.venue,
          raceDate: raceDateStr,
          raceDateFormatted: race.raceDate.toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
          }),
          season: race.season || "2026-27",
          category: race.category,
          raceNo: race.raceNo,
          cardNo: race.cardNo ?? 1,
          distance: race.distance,
          raceType: displayRaceType,
          status: race.status,
          reportAvailability: evidenceRes.dateReports?.[raceDateStr] || null,
          runnersCount: entries.length,
          entries,
        };
      });

      const activeRatingMode = "python";
      const activeRatingModeLabel = "Python ML Engine (BTC Model)";

      const shortHash = modelSha256 ? modelSha256.slice(0, 8) : "unknown";
      const patternInfo = {
        loaded: masterDataReady,
        modelSha256,
        reportEventsLoaded,
        loadedReportSources,
        useConfirmedRaces,
        summaryText: masterDataReady
          ? `Python ML Service: ${masterEntries.toLocaleString()} training rows${trainingDateInfo} · btc_rating_model.py ${shortHash} · Reports: ${reportEventsLoaded} events · USE_CONFIRMED_RACES=${useConfirmedRaces}`
          : "Python ML Service: Master data not loaded",
      };

      const pythonFailed =
        reportCheckFailed ||
        (races.length > 0 && (!evidenceRes.ok || !historyRes.ok || !modelInfoOk || !masterDataReady));

      return {
        _skipCache: pythonFailed || heldDates.length > 0,
        heldDates,
        reportCheckFailed,
        filters: {
          venues,
          dates,
          raceTypes,
          categories,
          categoriesByType,
          distances,
          raceNos,
        },
        ratingMode: activeRatingMode,
        ratingModeLabel: activeRatingModeLabel,
        patternInfo,
        loadedReportSources,
        masterDataReady,
        masterEntries,
        races: formattedRaces,
      };
    });

    return NextResponse.json(payload);
  } catch (error) {
    logServerError({ route: "/api/rating-engine/races", role: session?.role, status: error.status || 500, error });
    return NextResponse.json(
      { error: error.message || "Internal server error while fetching races" },
      { status: error.status || 500 }
    );
  }
}
