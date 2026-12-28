// app/api/mis/route.js
// Server-paginated API for the 30 statutory MIS columns with Venue, Date, Season, Type, Category filters.
// Combines confirmed current-season races (REVIEWED) with all master Excel (BSM.xlsx) records.

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { getCachedData } from "@/lib/serverCache.js";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import {
  fetchReportEvidenceMap,
  formatReportRemarksForEntry,
} from "@/lib/rating/pythonData";
import { logServerError } from "@/lib/serverLogger";
import { formatDisplayDate, getTodayIstIsoDate } from "@/lib/displayFormat";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.VIEW_MIS, session);

    const { searchParams } = new URL(request.url);
    const rawDateFrom = (searchParams.get("dateFrom") || "").trim();
    const rawDateTo = (searchParams.get("dateTo") || "").trim();
    const dateFrom = ISO_DATE_RE.test(rawDateFrom) ? rawDateFrom : "";
    const dateTo = ISO_DATE_RE.test(rawDateTo) ? rawDateTo : "";
    const todayIso = getTodayIstIsoDate();

    if ((dateFrom && dateFrom > todayIso) || (dateTo && dateTo > todayIso)) {
      return NextResponse.json(
        { error: "Future dates cannot be selected." },
        { status: 400 }
      );
    }

    if (dateFrom && dateTo && dateFrom > dateTo) {
      return NextResponse.json(
        { error: "From Date cannot be later than To Date." },
        { status: 400 }
      );
    }
    const pythonApiUrl = getPythonApiUrl();
    const masterRes = await fetch(`${pythonApiUrl}/api/master-records`, {
      headers: getPythonHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(45000),
    })
      .then(async (r) => (r.ok ? { ok: true, data: await r.json() } : { ok: false, status: r.status }))
      .catch(() => ({ ok: false }));

    const masterVersion = masterRes?.ok
      ? `${masterRes.data?.data_version ?? "v"}_${masterRes.data?.totalCount ?? 0}`
      : "err";
    const cacheKey = `${searchParams.toString() || "default"}::mv_${masterVersion}::d_${todayIso}`;

    const payload = await getCachedData("mis_report", cacheKey, async () => {
      const venue = searchParams.get("venue");
      const season = searchParams.get("season");
      const raceType = searchParams.get("raceType");
      const category = searchParams.get("category");
      const horseName = searchParams.get("horseName");

      const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
      const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get("pageSize") || "25", 10)));

      const dbEntries = await db.raceEntry.findMany({
        where: {
          race: { status: "REVIEWED" },
          decision: { isNot: null },
        },
        include: {
          race: true,
          horse: true,
          rating: true,
          decision: true,
        },
        orderBy: [
          { race: { raceDate: "desc" } },
          { race: { raceNo: "asc" } },
          { placing: "asc" },
        ],
      });

      const dbHorseNames = dbEntries.map((e) => e.horse?.name).filter(Boolean);
      const evidenceRes = await fetchReportEvidenceMap(dbHorseNames, pythonApiUrl);

      const dbRows = dbEntries.map((e) => {
        const r = e.race;
        const h = e.horse;
        const rating = e.rating;
        const decision = e.decision;
        const finalChange = decision ? decision.finalChange : null;
        const finalRating = decision ? decision.finalRating : (h.currentRating ?? null);
        const isConfirmed = decision !== null && decision !== undefined;
        const raceIsoDate = r.raceDate.toISOString().slice(0, 10);
        const pyEvents = evidenceRes.byHorse.get(String(h.name || "").trim().toUpperCase()) || [];
        const pyRemarks = formatReportRemarksForEntry(pyEvents, raceIsoDate);

        return {
          id: e.id,
          venue: r.venue || "—",
          raceDate: raceIsoDate,
          raceDateFormatted: formatDisplayDate(r.raceDate),
          raceSeason: r.season || "—",
          raceType: r.raceType || "—",
          raceCategory: r.category || "—",
          raceNo: r.raceNo,
          cardNo: r.cardNo !== null ? r.cardNo : "—",
          distance: r.distance ? `${r.distance} m` : "—",
          currentRating: finalRating !== null ? finalRating : (h.currentRating !== null ? h.currentRating : "—"),
          horseName: h.name || "—",
          horseWeight: e.horseWeight !== null ? `${e.horseWeight} kg` : "—",
          shoes: e.shoes || "—",
          startGate: e.startGate !== null ? e.startGate : "—",
          weightDeclare: e.weightDeclare !== null ? `${e.weightDeclare} kg` : "—",
          jockey: e.jockey || "—",
          weightCarried: e.weightCarried !== null ? `${e.weightCarried} kg` : "—",
          placing: e.placing !== null ? e.placing : "—",
          timing: e.timing || "—",
          verdict: e.verdict || "—",
          trainer: e.trainer || h.trainer || "—",
          penetrometer: e.penetrometer !== null ? e.penetrometer : "—",
          railing: e.railing || "—",
          starterReport: pyRemarks.starterRemark || "—",
          veterinaryReport: pyRemarks.veterinaryRemark || "—",
          incidentReport: pyRemarks.incidentOnlyRemark || "—",
          stipeReport: pyRemarks.stipeRemark || "—",
          status: isConfirmed ? (decision.overridden ? "OVERRIDDEN" : "RATED") : "NOT_RATED",
          override: decision ? (decision.overridden ? "Yes" : "No") : "No",
          finalChange: finalChange !== null ? (finalChange > 0 ? `+${finalChange}` : String(finalChange)) : "—",
          reasonExplanation: decision?.overrideReason || (Array.isArray(rating?.reasons) ? rating.reasons.join("; ") : (rating?.reasons || "Approved recommendation")),
          finalRating: finalRating !== null ? finalRating : (h.currentRating !== null ? h.currentRating : "—"),
          recommendedRating: rating?.recommendedRating !== null && rating?.recommendedRating !== undefined ? rating.recommendedRating : (h.currentRating !== null ? h.currentRating : "—"),
          overridden: decision ? Boolean(decision.overridden) : false,
        };
      });

      let masterRows = [];
      let masterOk = false;
      if (masterRes?.ok && masterRes.data?.success && Array.isArray(masterRes.data.rows)) {
        masterRows = masterRes.data.rows;
        masterOk = true;
      }

      const dbRowKeys = new Set(
        dbRows.map(
          (r) =>
            `${String(r.raceDate || "").slice(0, 10)}|${String(r.raceNo ?? "")}|${String(r.horseName || "").trim().toUpperCase()}`
        )
      );
      const dedupedMasterRows = masterRows.filter((r) => {
        const key = `${String(r.raceDate || "").slice(0, 10)}|${String(r.raceNo ?? "")}|${String(r.horseName || "").trim().toUpperCase()}`;
        return !dbRowKeys.has(key);
      });

      const combinedRows = [...dbRows, ...dedupedMasterRows];

      const venues = Array.from(new Set(combinedRows.map((r) => r.venue))).filter((v) => v && v !== "—");
      const dates = Array.from(new Set(combinedRows.map((r) => r.raceDate))).filter((d) => d && d !== "—").sort().reverse();
      const seasons = Array.from(new Set(combinedRows.map((r) => r.raceSeason))).filter((s) => s && s !== "—");
      const types = Array.from(
        new Set(combinedRows.map((r) => (String(r.raceType).toUpperCase() === "TERMS" ? "Terms" : "Handicap")))
      ).filter(Boolean);
      const categories = Array.from(
        new Set(
          combinedRows
            .filter((r) => !raceType || raceType === "ALL" || String(r.raceType).toUpperCase() === raceType.toUpperCase())
            .map((r) => r.raceCategory)
        )
      ).filter((c) => c && c !== "—").sort();
      const categoriesByType = {
        Handicap: Array.from(
          new Set(
            combinedRows
              .filter((r) => String(r.raceType).toUpperCase() === "HANDICAP")
              .map((r) => r.raceCategory)
          )
        ).filter((c) => c && c !== "—").sort(),
        Terms: Array.from(
          new Set(
            combinedRows
              .filter((r) => String(r.raceType).toUpperCase() === "TERMS")
              .map((r) => r.raceCategory)
          )
        ).filter((c) => c && c !== "—").sort(),
      };

      const searchHorse = horseName ? horseName.trim().toLowerCase() : "";
      const filtered = combinedRows.filter((r) => {
        if (r.raceDate && r.raceDate !== "—" && r.raceDate > todayIso) return false;
        if (venue && venue !== "ALL" && r.venue !== venue) return false;
        if (dateFrom && dateTo) {
          if (!r.raceDate || r.raceDate === "—" || r.raceDate < dateFrom || r.raceDate > dateTo) {
            return false;
          }
        } else if (dateFrom) {
          if (r.raceDate !== dateFrom) return false;
        } else if (dateTo) {
          if (r.raceDate !== dateTo) return false;
        }
        if (season && season !== "ALL" && r.raceSeason !== season) return false;
        if (raceType && raceType !== "ALL" && String(r.raceType).toUpperCase() !== raceType.toUpperCase()) return false;
        if (category && category !== "ALL" && r.raceCategory !== category) return false;
        if (searchHorse && !String(r.horseName).toLowerCase().includes(searchHorse)) return false;
        return true;
      });

      const totalCount = filtered.length;
      const start = (page - 1) * pageSize;
      const pagedRows = filtered.slice(start, start + pageSize);

      return {
        _skipCache: !masterOk || !evidenceRes.ok,
        backendSyncing: !masterOk,
        filters: {
          venues,
          dates,
          seasons,
          types,
          categories,
          categoriesByType,
        },
        rows: pagedRows,
        pagination: {
          page,
          pageSize,
          totalCount,
          totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
        },
      };
    });

    if (payload?.backendSyncing && (!payload.rows || payload.rows.length === 0)) {
      return NextResponse.json(
        {
          error: "Master records are loading. Retrying...",
          backendSyncing: true,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(payload);
  } catch (error) {
    logServerError({ route: "/api/mis", role: session?.role, status: error.status || 500, error });
    return NextResponse.json(
      { error: error.message || "Failed to fetch MIS report records" },
      { status: error.status || 500 }
    );
  }
}
