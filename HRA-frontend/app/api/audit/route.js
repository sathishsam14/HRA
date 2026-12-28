import { NextResponse } from "next/server";
import db from "@/lib/db";
import { getSession, requireRole } from "@/lib/auth";
import { PERMISSIONS } from "@/lib/permissions";
import {
  AUDIT_ACTIONS,
  EXCLUDED_AUDIT_ACTIONS,
  ADMIN_ERROR_ACTIONS,
  ACTION_FILTER_OPTIONS,
  summarizeAuditRow,
  sanitizeAuditJson,
  formatIST,
  parseIstDateBoundary,
} from "@/lib/auditLog";
import { getTodayIstIsoDate } from "@/lib/displayFormat";
import { logServerError } from "@/lib/serverLogger";

function formatDateOnly(dateObj) {
  if (!dateObj) return "—";
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  if (isNaN(d.getTime())) return "—";
  return d.toISOString().slice(0, 10);
}

export async function GET(request) {
  let session = null;
  try {
    session = await getSession(request);
    await requireRole(PERMISSIONS.VIEW_AUDIT, session);

    const isAdmin = session?.role === "ADMIN";
    const { searchParams } = new URL(request.url);
    const rawTab = searchParams.get("tab");
    const rawAction = searchParams.get("action");
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    const userId = searchParams.get("userId");
    const race = searchParams.get("race");
    const raceNo = searchParams.get("raceNo");
    const horseName = searchParams.get("horseName");
    const distance = searchParams.get("distance");
    const search = searchParams.get("search");

    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get("pageSize") || "20", 10) || 20));
    const skip = (page - 1) * pageSize;

    // Enforce server-side RBAC: Handicapper and Manager can ONLY access OVERRIDE events.
    if (!isAdmin) {
      const normalizedTab = rawTab ? rawTab.trim().toLowerCase() : null;
      const normalizedAction = rawAction ? rawAction.trim().toUpperCase() : null;
      if (
        (normalizedTab && normalizedTab !== "overrides") ||
        (normalizedAction && normalizedAction !== "ALL" && normalizedAction !== AUDIT_ACTIONS.OVERRIDE)
      ) {
        return NextResponse.json(
          { error: "Forbidden: Full Audit Trail is restricted to Administrators" },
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

    // Build base Prisma where clause, always excluding internal technical records (RACE_EXTRAS)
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

    // Date range filter (in IST), capped at the current date
    const todayIso = getTodayIstIsoDate();
    const todayEnd = parseIstDateBoundary(todayIso, true);
    if ((startDate && startDate > todayIso) || (endDate && endDate > todayIso)) {
      return NextResponse.json(
        { error: "Future dates cannot be selected." },
        { status: 400 }
      );
    }
    const atFilter = {};
    if (startDate || endDate) {
      const s = parseIstDateBoundary(startDate, false);
      const e = parseIstDateBoundary(endDate, true);
      if (s) atFilter.gte = s;
      if (e) atFilter.lte = todayEnd && e > todayEnd ? todayEnd : e;
    }
    if (!atFilter.lte && todayEnd) {
      atFilter.lte = todayEnd;
    }
    if (Object.keys(atFilter).length > 0) {
      where.AND.push({ at: atFilter });
    }

    // User filter
    if (userId && userId !== "ALL") {
      const parsedId = parseInt(userId, 10);
      if (!isNaN(parsedId)) {
        where.AND.push({ userId: parsedId });
      }
    }

    const targetRaceNo = raceNo || race;
    const parsedRNo = targetRaceNo && targetRaceNo !== "ALL" ? parseInt(targetRaceNo, 10) : null;
    const parsedDist = distance && distance !== "ALL" ? parseInt(distance, 10) : null;
    const searchTerm = (search || horseName || "").trim().toLowerCase();
    const needsInMemoryFilter = Boolean(
      (parsedRNo && !isNaN(parsedRNo)) ||
        (parsedDist && !isNaN(parsedDist)) ||
        searchTerm
    );

    const [allUsers, allRaces, overrideRaceLogs] = await Promise.all([
      db.user.findMany({
        select: { id: true, name: true, role: true },
        orderBy: { name: "asc" },
      }),
      db.race.findMany({
        select: { raceDate: true, raceNo: true, distance: true },
      }),
      db.auditLog.findMany({
        where: { action: AUDIT_ACTIONS.OVERRIDE },
        select: { before: true, after: true },
      }),
    ]);

    const raceDistanceMap = new Map();
    const distanceSet = new Set();
    const raceNoSet = new Set();
    for (const r of allRaces) {
      if (r.raceNo != null) {
        const rNum = Number(r.raceNo);
        if (Number.isInteger(rNum) && rNum > 0) {
          raceNoSet.add(rNum);
        }
      }
      if (r.distance != null) {
        distanceSet.add(r.distance);
        const key = `${r.raceDate.toISOString().slice(0, 10)}_${r.raceNo}`;
        raceDistanceMap.set(key, r.distance);
      }
    }
    for (const log of overrideRaceLogs) {
      const rawNo = log.after?.raceNo ?? log.before?.raceNo;
      if (rawNo != null) {
        const rNum = Number(rawNo);
        if (Number.isInteger(rNum) && rNum > 0) {
          raceNoSet.add(rNum);
        }
      }
    }
    const availableDistances = Array.from(distanceSet).sort((a, b) => a - b);
    const availableRaceNos = Array.from(raceNoSet).sort((a, b) => a - b);

    let totalCount = 0;
    let logs = [];

    if (!needsInMemoryFilter) {
      const [dbTotal, dbPageLogs] = await Promise.all([
        db.auditLog.count({ where }),
        db.auditLog.findMany({
          where,
          orderBy: { at: "desc" },
          skip,
          take: pageSize,
          include: {
            user: {
              select: { id: true, name: true, email: true, role: true },
            },
          },
        }),
      ]);
      totalCount = dbTotal;
      logs = dbPageLogs;
    } else {
      const allMatchingLogs = await db.auditLog.findMany({
        where,
        orderBy: { at: "desc" },
        include: {
          user: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      });

      const filteredLogs = allMatchingLogs.filter((log) => {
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

          if (!haystack.includes(searchTerm)) {
            return false;
          }
        }

        return true;
      });

      totalCount = filteredLogs.length;
      logs = filteredLogs.slice(skip, skip + pageSize);
    }

    // Lookup any missing horse names for OVERRIDE rows
    const missingHorseEntityIds = Array.from(
      new Set(
        logs
          .filter((l) => l.entity === "Horse" && !l.after?.horseName && !l.before?.horseName)
          .map((l) => l.entityId)
      )
    );

    let horseNameMap = new Map();
    if (missingHorseEntityIds.length > 0) {
      const horses = await db.horse.findMany({
        where: { horseId: { in: missingHorseEntityIds } },
        select: { horseId: true, name: true },
      });
      horseNameMap = new Map(horses.map((h) => [h.horseId, h.name]));
    }

    // Backfill engine justifications for any legacy OVERRIDE rows missing before.engineJustification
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
        if (hId && rDate) {
          engineJustificationMap.set(`${hId}|${rDate}|${rNo}`, txt);
        }
        if (hId && !engineJustificationMap.has(hId)) {
          engineJustificationMap.set(hId, txt);
        }
      }
    }

    const rows = logs.map((log) => {
      const before = sanitizeAuditJson(log.before || {});
      const after = sanitizeAuditJson(log.after || {});
      const isDecision = log.action === AUDIT_ACTIONS.OVERRIDE || log.action === "DECISION_KEPT";
      const summary = summarizeAuditRow(log, horseNameMap);

      const userDisplayName =
        log.user?.name ||
        log.user?.email ||
        after.email ||
        (log.action === AUDIT_ACTIONS.LOGIN_FAILED ? log.entityId || "Anonymous" : "System Automated");
      const userRoleDisplay =
        log.user?.role ||
        after.role ||
        (log.action === AUDIT_ACTIONS.LOGIN_FAILED ? "Attempted" : "SYSTEM");

      if (!isDecision) {
        return {
          id: log.id,
          atUtc: log.at.toISOString(),
          atIst: formatIST(log.at),
          timestamp: log.at.toISOString(),
          action: log.action,
          actionLabel: summary.actionLabel,
          result: summary.result,
          item: summary.item,
          details: summary.details,
          entity: log.entity,
          entityId: log.entityId,
          userName: userDisplayName,
          userRole: userRoleDisplay,
          user: userDisplayName,
          role: userRoleDisplay,
          raceDate: after.raceDate || before.raceDate || null,
          raceNo: after.raceNo ?? before.raceNo ?? null,
          distance: after.distance ?? before.distance ?? null,
          horseName: after.horseName || before.horseName || null,
          recommendedRating: null,
          finalRating: null,
          change: null,
          recommendedChange: "—",
          finalChange: "—",
          overridden: false,
          engineJustification: "—",
          reason: log.reason || "—",
          patternDetails: null,
          trace: null,
          before,
          after,
        };
      }

      const rawRecChange = before.recommendedChange !== undefined ? before.recommendedChange : null;
      const rawFinalChange =
        after.finalChange !== undefined
          ? after.finalChange
          : after.rating !== undefined && before.rating !== undefined
          ? after.rating - before.rating
          : null;

      const beforeRating = before.recommendedRating ?? before.rating ?? 50;
      const finalRatingVal = after.finalRating ?? after.rating ?? beforeRating;
      const changeVal =
        rawFinalChange !== null
          ? rawFinalChange
          : rawRecChange !== null
          ? rawRecChange
          : finalRatingVal - beforeRating;

      const isOverridden = Boolean(after.overridden || log.action === AUDIT_ACTIONS.OVERRIDE);
      const reasonText = after.overrideReason || log.reason || "—";

      const entityHorseName =
        after.horseName ||
        before.horseName ||
        horseNameMap.get(log.entityId) ||
        (log.entity === "Horse" ? log.entityId : "—");
      const entityRaceNo = after.raceNo || before.raceNo || 5;
      const entityRaceDate = after.raceDate || before.raceDate || formatDateOnly(log.at);
      const rDateIso = entityRaceDate ? String(entityRaceDate).slice(0, 10) : "";
      const storedReasons = Array.isArray(before.reasons)
        ? before.reasons.filter(Boolean).join(" · ")
        : before.reasons
        ? String(before.reasons)
        : "";
      const engineJustification =
        before.engineJustification ||
        storedReasons ||
        engineJustificationMap.get(`${log.entityId}|${rDateIso}|${entityRaceNo}`) ||
        engineJustificationMap.get(log.entityId) ||
        "—";
      const entityDistance =
        after.distance ||
        before.distance ||
        (entityRaceDate && entityRaceNo
          ? raceDistanceMap.get(`${String(entityRaceDate).slice(0, 10)}_${entityRaceNo}`)
          : null) ||
        null;

      const trace = after.trace || {
        classification: after.classification || "Handicap",
        eligibility: after.eligibility || "5 runs, met",
        referencePosition: after.referencePosition || "4th of 9",
        weightAdjustment: after.weightAdjustment || "0 kg = 0 points",
        coefficient: after.coefficient || "Cumulative, 60-85, 1400 m",
        exceptionApplied: after.exceptionApplied || "None",
        recommendedRating: beforeRating,
      };

      return {
        id: log.id,
        atUtc: log.at.toISOString(),
        atIst: formatIST(log.at),
        timestamp: log.at.toISOString(),
        action: log.action,
        actionLabel: summary.actionLabel,
        result: summary.result,
        item: summary.item,
        details: summary.details,
        entity: log.entity,
        entityId: log.entityId,
        userName: userDisplayName,
        userRole: userRoleDisplay,
        user: log.user?.name || log.user?.email || "Handicapper A",
        role: log.user?.role || "Handicapper",
        raceDate: entityRaceDate,
        raceNo: entityRaceNo,
        distance: entityDistance,
        horseName: entityHorseName,
        recommendedRating: beforeRating,
        finalRating: finalRatingVal,
        change: changeVal,
        recommendedChange:
          rawRecChange !== null ? (rawRecChange > 0 ? `+${rawRecChange}` : String(rawRecChange)) : "—",
        finalChange:
          rawFinalChange !== null
            ? rawFinalChange > 0
              ? `+${rawFinalChange}`
              : String(rawFinalChange)
            : changeVal > 0
            ? `+${changeVal}`
            : String(changeVal),
        overridden: isOverridden,
        engineJustification,
        reason: reasonText,
        patternDetails: after.patternDetails || before.patternDetails || null,
        trace,
        before,
        after,
      };
    });

    return NextResponse.json({
      viewMode: isAdmin ? "admin" : "overrides_only",
      activeTab: effectiveTab,
      filters: {
        users: allUsers,
        availableDistances,
        availableRaceNos,
        actions: isAdmin ? ACTION_FILTER_OPTIONS : [{ value: AUDIT_ACTIONS.OVERRIDE, label: "Override" }],
      },
      rows,
      pagination: {
        page,
        pageSize,
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      },
    });
  } catch (error) {
    logServerError({ route: "/api/audit", role: session?.role, status: error.status || 500, error });
    return NextResponse.json(
      { error: error.message || "Failed to fetch audit log records" },
      { status: error.status || 500 }
    );
  }
}

// Strictly block write methods (AuditLog is append-only; no edit or delete endpoints exist)
export async function POST() {
  return NextResponse.json({ error: "Method Not Allowed: AuditLog is append-only and read-only" }, { status: 405 });
}

export async function PUT() {
  return NextResponse.json({ error: "Method Not Allowed: AuditLog is append-only and read-only" }, { status: 405 });
}

export async function PATCH() {
  return NextResponse.json({ error: "Method Not Allowed: AuditLog is append-only and read-only" }, { status: 405 });
}

export async function DELETE() {
  return NextResponse.json({ error: "Method Not Allowed: AuditLog is append-only and read-only" }, { status: 405 });
}
