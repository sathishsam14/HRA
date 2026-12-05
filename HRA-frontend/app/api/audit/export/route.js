// app/api/audit/export/route.js
// Exports filtered Audit Trail to an Excel spreadsheet (.xlsx) with timestamps displayed in IST.

import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";

function formatIST(dateObj) {
  if (!dateObj) return "—";
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  if (isNaN(d.getTime())) return "—";
  return (
    new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(d) + " IST"
  );
}

export async function GET(request) {
  try {
    const session = await getSession(request);
    await requireRole(PERMISSIONS.EXPORT_REPORTS, session);

    const { searchParams } = new URL(request.url);
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    const userId = searchParams.get("userId");
    const race = searchParams.get("race");
    const action = searchParams.get("action");

    const where = {};
    if (startDate || endDate) {
      where.at = {};
      if (startDate) {
        const s = new Date(startDate);
        if (!isNaN(s.getTime())) where.at.gte = s;
      }
      if (endDate) {
        const e = new Date(endDate);
        if (!isNaN(e.getTime())) {
          e.setHours(23, 59, 59, 999);
          where.at.lte = e;
        }
      }
    }
    if (userId && userId !== "ALL") {
      const parsedId = parseInt(userId, 10);
      if (!isNaN(parsedId)) where.userId = parsedId;
    }
    // Only export ratings overridden by the handicapper
    where.action = "OVERRIDE";
    if (race && race.trim() !== "") {
      const term = race.trim();
      where.OR = [
        { entityId: { contains: term, mode: "insensitive" } },
        { reason: { contains: term, mode: "insensitive" } },
      ];
    }

    const logs = await db.auditLog.findMany({
      where,
      orderBy: { at: "desc" },
      include: {
        user: { select: { name: true, email: true, role: true } },
      },
    });

    const legacyHorseIds = Array.from(
      new Set(
        logs
          .filter((l) => l.entity === "Horse" && !l.before?.engineJustification && !(Array.isArray(l.before?.reasons) && l.before.reasons.length > 0))
          .map((l) => l.entityId)
          .filter(Boolean)
      )
    );
    const engineJustificationMap = new Map();
    if (legacyHorseIds.length > 0) {
      const entriesWithRatings = await db.raceEntry.findMany({
        where: { horse: { horseId: { in: legacyHorseIds } } },
        select: {
          horse: { select: { horseId: true } },
          race: { select: { raceDate: true, raceNo: true } },
          rating: { select: { reasons: true } },
        },
      });
      for (const re of entriesWithRatings) {
        const rawReasons = re.rating?.reasons;
        const txt = Array.isArray(rawReasons)
          ? rawReasons.filter(Boolean).join(" · ")
          : rawReasons
          ? String(rawReasons)
          : "";
        if (!txt) continue;
        const hId = re.horse?.horseId;
        const rDate = re.race?.raceDate ? re.race.raceDate.toISOString().slice(0, 10) : "";
        const rNo = re.race?.raceNo ?? "";
        if (hId && rDate) engineJustificationMap.set(`${hId}|${rDate}|${rNo}`, txt);
        if (hId && !engineJustificationMap.has(hId)) engineJustificationMap.set(hId, txt);
      }
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "BTC HRA Audit System";
    workbook.created = new Date();

    const sheet = workbook.addWorksheet("Audit Trail");

    sheet.columns = [
      { header: "Date & Time (IST)", key: "timestampIst", width: 26 },
      { header: "Action", key: "action", width: 16 },
      { header: "Recommended Change", key: "recChange", width: 20 },
      { header: "Final Change", key: "finalChange", width: 16 },
      { header: "Overridden", key: "overridden", width: 14 },
      { header: "Engine Justification", key: "engineJustification", width: 48 },
      { header: "Override Reason", key: "reason", width: 36 },
    ];

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF12306B" },
    };
    headerRow.height = 24;

    for (const log of logs) {
      const before = log.before || {};
      const after = log.after || {};

      const isDecision = log.action === "OVERRIDE" || log.action === "DECISION_KEPT";
      const recChange = isDecision && before.recommendedChange !== undefined ? before.recommendedChange : null;
      const finalChange = isDecision && after.finalChange !== undefined ? after.finalChange : null;
      const isOverridden = isDecision ? Boolean(after.overridden || log.action === "OVERRIDE") : false;
      const rDateRaw = after.raceDate || before.raceDate;
      const rDateIso = rDateRaw ? String(rDateRaw).slice(0, 10) : "";
      const rNo = after.raceNo ?? before.raceNo ?? "";
      const storedReasons = Array.isArray(before.reasons)
        ? before.reasons.filter(Boolean).join(" · ")
        : before.reasons
        ? String(before.reasons)
        : "";
      const engineJustification =
        before.engineJustification ||
        storedReasons ||
        engineJustificationMap.get(`${log.entityId}|${rDateIso}|${rNo}`) ||
        engineJustificationMap.get(log.entityId) ||
        "—";

      sheet.addRow({
        timestampIst: formatIST(log.at),
        action: log.action,
        recChange: recChange !== null ? (recChange > 0 ? `+${recChange}` : String(recChange)) : "—",
        finalChange: finalChange !== null ? (finalChange > 0 ? `+${finalChange}` : String(finalChange)) : "—",
        overridden: isOverridden ? "Yes" : "No",
        engineJustification,
        reason: after.overrideReason || log.reason || "—",
      });
    }

    const buffer = await workbook.xlsx.writeBuffer();

    return new Response(buffer, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="HRA_Audit_Trail_${new Date().toISOString().slice(0, 10)}.xlsx"`,
      },
    });
  } catch (error) {
    console.error("Audit export error:", error);
    return NextResponse.json(
      { error: error.message || "Failed to export audit trail" },
      { status: error.status || 500 }
    );
  }
}
