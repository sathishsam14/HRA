export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import { getPythonApiUrl, getPythonHeaders } from "@/lib/pythonApi";
import {
  fetchReportEvidenceMap,
  formatReportRemarksForEntry,
} from "@/lib/rating/pythonData";
import { logServerError } from "@/lib/serverLogger";

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.EXPORT_REPORTS, session);

    const { searchParams } = new URL(request.url);
    const venue = searchParams.get("venue");
    const raceDate = searchParams.get("raceDate");
    const season = searchParams.get("season");
    const raceType = searchParams.get("raceType");
    const category = searchParams.get("category");
    const horseName = searchParams.get("horseName");

    const selectedDates =
      raceDate && raceDate !== "ALL"
        ? raceDate
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s && s !== "ALL")
        : [];

    // Only confirmed REVIEWED races
    const raceWhere = {
      status: "REVIEWED",
    };
    if (venue && venue !== "ALL") raceWhere.venue = venue;
    if (selectedDates.length > 0) {
      const parsedDates = selectedDates
        .map((s) => new Date(s))
        .filter((d) => !isNaN(d.getTime()));
      if (parsedDates.length === 1) {
        raceWhere.raceDate = parsedDates[0];
      } else if (parsedDates.length > 1) {
        raceWhere.raceDate = { in: parsedDates };
      }
    }
    if (season && season !== "ALL") raceWhere.season = season;
    if (raceType && raceType !== "ALL") {
      const upperType = raceType.toUpperCase();
      if (upperType === "HANDICAP" || upperType === "TERMS") {
        raceWhere.raceType = upperType;
      }
    }
    if (category && category !== "ALL") raceWhere.category = category;

    // Only races and entries confirmed by the Handicapper appear in the MIS report
    const entryWhere = {
      race: raceWhere,
      decision: { isNot: null },
    };
    if (horseName && horseName.trim() !== "") {
      entryWhere.horse = {
        name: { contains: horseName.trim(), mode: "insensitive" },
      };
    }

    const entries = await db.raceEntry.findMany({
      where: entryWhere,
      include: {
        race: true,
        horse: true,
        rating: true,
        decision: true,
      },
      orderBy: [
        { race: { raceDate: "asc" } },
        { race: { raceNo: "asc" } },
        { placing: "asc" },
      ],
    });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "BTC HRA Application";
    workbook.created = new Date();

    const sheet = workbook.addWorksheet("MIS Report");

    // 29 Statutory Columns matching official standard
    sheet.columns = [
      { header: "Venue", key: "venue", width: 10 },
      { header: "Race Date", key: "raceDate", width: 14 },
      { header: "Race Season", key: "raceSeason", width: 22 },
      { header: "Race Type – Handicap or Terms Race", key: "raceType", width: 28 },
      { header: "Race Category", key: "raceCategory", width: 16 },
      { header: "Race No", key: "raceNo", width: 10 },
      { header: "Card No", key: "cardNo", width: 10 },
      { header: "Distance", key: "distance", width: 12 },
      { header: "Current Rating", key: "currentRating", width: 15 },
      { header: "Horse Name", key: "horseName", width: 24 },
      { header: "Horse Weight", key: "horseWeight", width: 14 },
      { header: "Shoes", key: "shoes", width: 14 },
      { header: "Start Gate", key: "startGate", width: 12 },
      { header: "Weight Declare", key: "weightDeclare", width: 15 },
      { header: "Jockey", key: "jockey", width: 20 },
      { header: "Weight Carried", key: "weightCarried", width: 15 },
      { header: "Placing in the current Race", key: "placing", width: 22 },
      { header: "Timing", key: "timing", width: 12 },
      { header: "Verdict", key: "verdict", width: 12 },
      { header: "Trainer", key: "trainer", width: 22 },
      { header: "Penetrometer Reading", key: "penetrometer", width: 22 },
      { header: "Railing Position", key: "railing", width: 20 },
      { header: "Starter Report observations", key: "starterReport", width: 28 },
      { header: "Veterinary Report observations", key: "veterinaryReport", width: 28 },
      { header: "Incidence Report observations", key: "incidentReport", width: 28 },
      { header: "Stipe Report observations", key: "stipeReport", width: 28 },
      { header: "Rating Status", key: "status", width: 18 },
      { header: "Override - User override, if applicable", key: "override", width: 32 },
      { header: "Final Rating Change - Final approved change", key: "finalChange", width: 32 },
      { header: "Reason Explanation for decision", key: "reasonExplanation", width: 36 },
    ];

    // Header styling
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF12306B" }, // BTC Navy
    };
    headerRow.alignment = { vertical: "middle", horizontal: "center" };
    headerRow.height = 24;

    const evidenceRes = await fetchReportEvidenceMap(
      entries.map((e) => e.horse?.name).filter(Boolean),
      getPythonApiUrl()
    );

    const parseSortDateMs = (val) => {
      if (!val || val === "—") return Number.MAX_SAFE_INTEGER;
      if (val instanceof Date) {
        return isNaN(val.getTime()) ? Number.MAX_SAFE_INTEGER : val.getTime();
      }
      const str = String(val).trim();
      const iso = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (iso) {
        return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      }
      const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
      if (dmy) {
        return Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
      }
      const parsed = Date.parse(str);
      return isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
    };

    const parseSortNum = (val) => {
      if (val === null || val === undefined || val === "" || val === "—") {
        return Number.MAX_SAFE_INTEGER;
      }
      const n = Number(val);
      return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
    };

    const exportRows = [];

    for (const e of entries) {
      const r = e.race;
      const h = e.horse;
      const rating = e.rating;
      const decision = e.decision;
      const raceIsoDate = r.raceDate.toISOString().slice(0, 10);
      const pyEvents = evidenceRes.byHorse.get(String(h.name || "").trim().toUpperCase()) || [];
      const pyRemarks = formatReportRemarksForEntry(pyEvents, raceIsoDate);

      const finalChange = decision ? decision.finalChange : (rating?.recommendedChange ?? null);
      const finalRating = decision ? decision.finalRating : (rating?.recommendedRating ?? h.currentRating ?? null);
      const reasonExplanation = decision?.overrideReason || (Array.isArray(rating?.reasons) ? rating.reasons.join("; ") : (rating?.reasons || "—"));

      exportRows.push({
        sortDateMs: parseSortDateMs(r.raceDate),
        sortRaceNo: parseSortNum(r.raceNo),
        sortPlacing: parseSortNum(e.placing),
        seq: exportRows.length,
        rowData: {
          venue: r.venue || "—",
          raceDate: r.raceDate.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }),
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
          status: decision ? (decision.overridden ? "OVERRIDDEN" : "RATED") : (rating ? rating.status : "REVIEWED"),
          override: decision ? (decision.overridden ? "Yes" : "No") : "No",
          finalChange: finalChange !== null ? (finalChange > 0 ? `+${finalChange}` : String(finalChange)) : "—",
          reasonExplanation: reasonExplanation || "Approved recommendation",
        },
      });
    }

    // Also include non-duplicate filtered Master BSM records so Export Excel matches MIS table
    const dbExportKeys = new Set(
      entries.map(
        (e) =>
          `${e.race.raceDate.toISOString().slice(0, 10)}|${String(e.race.raceNo ?? "")}|${String(e.horse?.name || "").trim().toUpperCase()}`
      )
    );
    try {
      const mRes = await fetch(`${getPythonApiUrl()}/api/master-records`, {
        headers: getPythonHeaders(),
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      });
      if (mRes.ok) {
        const mData = await mRes.json();
        if (mData.success && Array.isArray(mData.rows)) {
          const searchHorse = horseName ? horseName.trim().toLowerCase() : "";
          for (const mr of mData.rows) {
            const key = `${String(mr.raceDate || "").slice(0, 10)}|${String(mr.raceNo ?? "")}|${String(mr.horseName || "").trim().toUpperCase()}`;
            if (dbExportKeys.has(key)) continue;
            if (venue && venue !== "ALL" && mr.venue !== venue) continue;
            if (selectedDates.length > 0 && !selectedDates.includes(mr.raceDate)) continue;
            if (season && season !== "ALL" && mr.raceSeason !== season) continue;
            if (raceType && raceType !== "ALL" && String(mr.raceType).toUpperCase() !== raceType.toUpperCase()) continue;
            if (category && category !== "ALL" && mr.raceCategory !== category) continue;
            if (searchHorse && !String(mr.horseName).toLowerCase().includes(searchHorse)) continue;
            const mrDateObj = mr.raceDate && mr.raceDate !== "—" ? new Date(mr.raceDate) : null;
            const mrDateFormatted = mrDateObj && !isNaN(mrDateObj.getTime())
              ? mrDateObj.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" })
              : (mr.raceDateFormatted || mr.raceDate);
            exportRows.push({
              sortDateMs: parseSortDateMs(mr.raceDate || mr.raceDateFormatted),
              sortRaceNo: parseSortNum(mr.raceNo),
              sortPlacing: parseSortNum(mr.placing),
              seq: exportRows.length,
              rowData: {
                venue: mr.venue,
                raceDate: mrDateFormatted,
                raceSeason: mr.raceSeason,
                raceType: mr.raceType,
                raceCategory: mr.raceCategory,
                raceNo: mr.raceNo,
                cardNo: mr.cardNo,
                distance: mr.distance,
                currentRating: mr.currentRating,
                horseName: mr.horseName,
                horseWeight: mr.horseWeight,
                shoes: mr.shoes,
                startGate: mr.startGate,
                weightDeclare: mr.weightDeclare,
                jockey: mr.jockey,
                weightCarried: mr.weightCarried,
                placing: mr.placing,
                timing: mr.timing,
                verdict: mr.verdict,
                trainer: mr.trainer,
                penetrometer: mr.penetrometer,
                railing: mr.railing,
                starterReport: mr.starterReport,
                veterinaryReport: mr.veterinaryReport,
                incidentReport: mr.incidentReport,
                stipeReport: mr.stipeReport || "—",
                status: mr.status,
                override: mr.override,
                finalChange: mr.finalChange,
                reasonExplanation: mr.reasonExplanation,
              },
            });
          }
        }
      }
    } catch (err) {
      console.warn("Could not fetch master BSM records for MIS export:", err.message);
    }

    // Sort export rows chronologically (oldest year/date -> most recent year/date)
    exportRows.sort(
      (a, b) =>
        a.sortDateMs - b.sortDateMs ||
        a.sortRaceNo - b.sortRaceNo ||
        a.sortPlacing - b.sortPlacing ||
        a.seq - b.seq
    );

    for (const item of exportRows) {
      sheet.addRow(item.rowData);
    }

    const buffer = await workbook.xlsx.writeBuffer();

    return new Response(buffer, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="HRA_MIS_Report_${new Date().toISOString().slice(0, 10)}.xlsx"`,
      },
    });
  } catch (error) {
    logServerError({ route: "/api/mis/export", role: session?.role, status: error.status || 500, error });
    return NextResponse.json(
      { error: error.message || "Failed to export MIS report" },
      { status: error.status || 500 }
    );
  }
}
