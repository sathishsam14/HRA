// app/api/audit/export/route.js
// Exports filtered Audit Trail to an Excel spreadsheet (.xlsx) with timestamps displayed in IST.

import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import {
  AUDIT_ACTIONS,
  EXCLUDED_AUDIT_ACTIONS,
  ADMIN_ERROR_ACTIONS,
  summarizeAuditRow,
  sanitizeAuditJson,
} from "@/lib/auditLog";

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

function parseIstDateBoundary(dateStr, isEnd = false) {
  if (!dateStr) return null;
  const trimmed = String(dateStr).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T${isEnd ? "23:59:59.999" : "00:00:00.000"}+05:30`);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(trimmed);
  return isNaN(d.getTime()) ? null : d;
}

export async function GET(request) {
  try {
    const session = await getSession(request);
    await requireRole(PERMISSIONS.EXPORT_REPORTS, session);

    const isAdmin = session?.role === "ADMIN";
    const { searchParams } = new URL(request.url);
    const rawTab = searchParams.get("tab");
    const rawAction = searchParams.get("action");
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    const userId = searchParams.get("userId");
    const race = searchParams.get("race");
    const raceNo = searchParams.get("raceNo");
    const distance = searchParams.get("distance");
    const horseName = searchParams.get("horseName");
    const search = searchParams.get("search");

    // Enforce strict RBAC on export too
    if (!isAdmin) {
      const normalizedTab = rawTab ? rawTab.trim().toLowerCase() : null;
      const normalizedAction = rawAction ? rawAction.trim().toUpperCase() : null;
      if (
        (normalizedTab && normalizedTab !== "overrides") ||
        (normalizedAction && normalizedAction !== "ALL" && normalizedAction !== AUDIT_ACTIONS.OVERRIDE)
      ) {
        return NextResponse.json(
          { error: "Forbidden: Full Audit Trail export is restricted to Administrators" },
          { status: 403 }
        );
      }
    }

    const effectiveTab = isAdmin
      ? ["all", "overrides", "errors"].includes(String(rawTab || "all").toLowerCase())
        ? String(rawTab || "all").toLowerCase()
        : "all"
      : "overrides";

    const normalizedAction = rawAction ? rawAction.trim().toUpperCase() : "ALL";

    const where = {
      AND: [{ action: { notIn: EXCLUDED_AUDIT_ACTIONS } }],
    };

    if (!isAdmin || effectiveTab === "overrides") {
      if (normalizedAction && normalizedAction !== "ALL" && normalizedAction !== AUDIT_ACTIONS.OVERRIDE) {
        where.AND.push({ action: "__NO_MATCH__" });
      } else {
        where.AND.push({ action: AUDIT_ACTIONS.OVERRIDE });
      }
    } else if (effectiveTab === "errors") {
      if (normalizedAction && normalizedAction !== "ALL") {
        if (ADMIN_ERROR_ACTIONS.includes(normalizedAction)) {
          where.AND.push({ action: normalizedAction });
        } else {
          where.AND.push({ action: "__NO_MATCH__" });
        }
      } else {
        where.AND.push({ action: { in: ADMIN_ERROR_ACTIONS } });
      }
    } else if (normalizedAction && normalizedAction !== "ALL") {
      if (EXCLUDED_AUDIT_ACTIONS.includes(normalizedAction)) {
        where.AND.push({ action: "__NO_MATCH__" });
      } else if (normalizedAction === AUDIT_ACTIONS.LOGIN) {
        where.AND.push({ action: { in: [AUDIT_ACTIONS.LOGIN, "LOGIN_SUCCESS"] } });
      } else {
        where.AND.push({ action: normalizedAction });
      }
    }

    if (startDate || endDate) {
      const atFilter = {};
      const s = parseIstDateBoundary(startDate, false);
      const e = parseIstDateBoundary(endDate, true);
      if (s) atFilter.gte = s;
      if (e) atFilter.lte = e;
      if (Object.keys(atFilter).length > 0) {
        where.AND.push({ at: atFilter });
      }
    }

    if (userId && userId !== "ALL") {
      const parsedId = parseInt(userId, 10);
      if (!isNaN(parsedId)) where.AND.push({ userId: parsedId });
    }

    const [allRaces, allLogs] = await Promise.all([
      db.race.findMany({
        select: { raceDate: true, raceNo: true, distance: true },
      }),
      db.auditLog.findMany({
        where,
        orderBy: { at: "desc" },
        include: {
          user: { select: { name: true, email: true, role: true } },
        },
      }),
    ]);

    const raceDistanceMap = new Map();
    for (const r of allRaces) {
      if (r.distance != null) {
        raceDistanceMap.set(`${r.raceDate.toISOString().slice(0, 10)}_${r.raceNo}`, r.distance);
      }
    }

    const targetRaceNo = raceNo || race;
    const parsedRNo = targetRaceNo && targetRaceNo !== "ALL" ? parseInt(targetRaceNo, 10) : null;
    const parsedDist = distance && distance !== "ALL" ? parseInt(distance, 10) : null;
    const searchTerm = (search || horseName || "").trim().toLowerCase();

    const logs = allLogs.filter((log) => {
      const after = log.after || {};
      const before = log.before || {};
      const rNo = after.raceNo ?? before.raceNo;
      const rDateRaw = after.raceDate || before.raceDate;
      const rDate = rDateRaw ? String(rDateRaw).slice(0, 10) : null;

      if (parsedRNo && !isNaN(parsedRNo) && Number(rNo) !== parsedRNo) {
        return false;
      }

      if (parsedDist && !isNaN(parsedDist)) {
        const dist =
          after.distance ||
          before.distance ||
          (rDate && rNo ? raceDistanceMap.get(`${rDate}_${rNo}`) : null);
        if (Number(dist) !== parsedDist) return false;
      }

      if (searchTerm) {
        const summary = summarizeAuditRow(log);
        const haystack = [
          log.action,
          summary.actionLabel,
          summary.item,
          summary.result,
          summary.details,
          log.entity,
          log.entityId,
          log.reason,
          log.user?.name,
          log.user?.email,
          log.user?.role,
          after.horseName,
          before.horseName,
          after.email,
          after.fileName,
          after.scope,
          after.message,
          after.failReason,
          rNo != null ? `race ${rNo}` : "",
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();

        if (!haystack.includes(searchTerm)) return false;
      }

      return true;
    });

    const missingHorseIds = Array.from(
      new Set(
        logs
          .filter((l) => l.entity === "Horse" && !l.after?.horseName && !l.before?.horseName)
          .map((l) => l.entityId)
          .filter(Boolean)
      )
    );
    let horseNameMap = new Map();
    if (missingHorseIds.length > 0) {
      const horses = await db.horse.findMany({
        where: { horseId: { in: missingHorseIds } },
        select: { horseId: true, name: true },
      });
      horseNameMap = new Map(horses.map((h) => [h.horseId, h.name]));
    }

    const legacyHorseIds = Array.from(
      new Set(
        logs
          .filter(
            (l) =>
              l.action === AUDIT_ACTIONS.OVERRIDE &&
              l.entity === "Horse" &&
              !l.before?.engineJustification &&
              !(Array.isArray(l.before?.reasons) && l.before.reasons.length > 0)
          )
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

    const isOverrideExport = !isAdmin || effectiveTab === "overrides";

    if (isOverrideExport) {
      sheet.columns = [
        { header: "Date & Time (IST)", key: "timestampIst", width: 26 },
        { header: "User", key: "user", width: 22 },
        { header: "Action", key: "action", width: 16 },
        { header: "Race Date", key: "raceDate", width: 14 },
        { header: "Race No", key: "raceNo", width: 10 },
        { header: "Horse", key: "horseName", width: 24 },
        { header: "Recommended Change", key: "recChange", width: 20 },
        { header: "Final Change", key: "finalChange", width: 16 },
        { header: "Overridden", key: "overridden", width: 14 },
        { header: "Engine Justification", key: "engineJustification", width: 48 },
        { header: "Override Reason", key: "reason", width: 36 },
      ];
    } else {
      sheet.columns = [
        { header: "Date & Time (IST)", key: "timestampIst", width: 26 },
        { header: "User", key: "user", width: 24 },
        { header: "Role", key: "role", width: 16 },
        { header: "Action", key: "actionLabel", width: 20 },
        { header: "Item", key: "item", width: 32 },
        { header: "Result", key: "result", width: 12 },
        { header: "Details", key: "details", width: 48 },
        { header: "Reason / Notes", key: "reason", width: 36 },
      ];
    }

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF12306B" },
    };
    headerRow.height = 24;

    for (const log of logs) {
      const before = sanitizeAuditJson(log.before || {});
      const after = sanitizeAuditJson(log.after || {});

      if (isOverrideExport) {
        const recChange = before.recommendedChange !== undefined ? before.recommendedChange : null;
        const finalChange = after.finalChange !== undefined ? after.finalChange : null;
        const isOverridden = Boolean(after.overridden || log.action === AUDIT_ACTIONS.OVERRIDE);
        const rDateRaw = after.raceDate || before.raceDate;
        const rDateIso = rDateRaw ? String(rDateRaw).slice(0, 10) : "";
        const rNo = after.raceNo ?? before.raceNo ?? "";
        const hName =
          after.horseName || before.horseName || horseNameMap.get(log.entityId) || log.entityId || "—";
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
          user: log.user?.name || log.user?.email || "Handicapper",
          action: log.action,
          raceDate: rDateIso || "—",
          raceNo: rNo ? `Race ${rNo}` : "—",
          horseName: hName,
          recChange: recChange !== null ? (recChange > 0 ? `+${recChange}` : String(recChange)) : "—",
          finalChange: finalChange !== null ? (finalChange > 0 ? `+${finalChange}` : String(finalChange)) : "—",
          overridden: isOverridden ? "Yes" : "No",
          engineJustification,
          reason: after.overrideReason || log.reason || "—",
        });
      } else {
        const summary = summarizeAuditRow(log, horseNameMap);
        const userDisplay =
          log.user?.name ||
          log.user?.email ||
          after.email ||
          (log.action === AUDIT_ACTIONS.LOGIN_FAILED ? log.entityId || "Anonymous" : "System Automated");
        const roleDisplay =
          log.user?.role ||
          after.role ||
          (log.action === AUDIT_ACTIONS.LOGIN_FAILED ? "Attempted" : "SYSTEM");

        sheet.addRow({
          timestampIst: formatIST(log.at),
          user: userDisplay,
          role: roleDisplay,
          actionLabel: summary.actionLabel,
          item: summary.item,
          result: summary.result,
          details: summary.details,
          reason: after.overrideReason || log.reason || "—",
        });
      }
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
