// Audit writes must never break the main action if logging fails.

import db from "./db.js";

export const AUDIT_ACTIONS = {
  LOGIN: "LOGIN",
  LOGIN_FAILED: "LOGIN_FAILED",
  LOGOUT: "LOGOUT",
  FILE_IMPORT: "FILE_IMPORT",
  GENERATE_RATINGS: "GENERATE_RATINGS",
  OVERRIDE: "OVERRIDE",
  CONFIRM_RACE: "CONFIRM_RACE",
  MASTER_REPORTS_FINALIZED: "MASTER_REPORTS_FINALIZED",
  ERROR: "ERROR",
};

export const EXCLUDED_AUDIT_ACTIONS = ["RACE_EXTRAS"];

export const ADMIN_ERROR_ACTIONS = [AUDIT_ACTIONS.ERROR, AUDIT_ACTIONS.LOGIN_FAILED];

export const ACTION_FILTER_OPTIONS = [
  { value: "ALL", label: "All" },
  { value: AUDIT_ACTIONS.LOGIN, label: "Login" },
  { value: AUDIT_ACTIONS.LOGIN_FAILED, label: "Failed login" },
  { value: AUDIT_ACTIONS.LOGOUT, label: "Logout" },
  { value: AUDIT_ACTIONS.FILE_IMPORT, label: "File import" },
  { value: AUDIT_ACTIONS.GENERATE_RATINGS, label: "Ratings generated" },
  { value: AUDIT_ACTIONS.OVERRIDE, label: "Override" },
  { value: AUDIT_ACTIONS.CONFIRM_RACE, label: "Race confirmed" },
  { value: AUDIT_ACTIONS.MASTER_REPORTS_FINALIZED, label: "Reports finalized" },
  { value: AUDIT_ACTIONS.ERROR, label: "Error" },
];

const AUDIT_ACTION_LABELS = {
  LOGIN: "Login",
  LOGIN_SUCCESS: "Login",
  LOGIN_FAILED: "Failed login",
  LOGOUT: "Logout",
  FILE_IMPORT: "File import",
  GENERATE_RATINGS: "Ratings generated",
  OVERRIDE: "Override",
  CONFIRM_RACE: "Race confirmed",
  MASTER_REPORTS_FINALIZED: "Reports finalized",
  ERROR: "Error",
  DECISION_KEPT: "Decision kept",
};

const SENSITIVE_KEY_RE =
  /password|passcode|token|secret|api[_-]?key|connection[_-]?string|database[_-]?url|authorization|cookie|private[_-]?key|credential/i;

export function sanitizeAuditErrorMessage(errOrMsg, maxLen = 280) {
  if (!errOrMsg) return "Unexpected error";
  let text =
    typeof errOrMsg === "string"
      ? errOrMsg
      : errOrMsg?.message
      ? String(errOrMsg.message)
      : String(errOrMsg);

  // Drop multi-line JS/Python stack trace tails first
  text = text.split(/\r?\n\s*(?:at\s+|Traceback\b|File\s+"|Caused by:)/i)[0] || text;

  // Redact DB / service connection strings & embedded credentials
  text = text.replace(
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|https?):\/\/[^\s"'<>]+/gi,
    (match) => {
      try {
        const u = new URL(match);
        if (u.username || u.password) return `${u.protocol}//[redacted-host]`;
        return `${u.protocol}//${u.host}${u.pathname ? "/[path]" : ""}`;
      } catch {
        return "[redacted-url]";
      }
    }
  );

  // Redact Bearer tokens and common secret assignments
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]");
  text = text.replace(
    /\b(password|pass|token|secret|api[_-]?key|apikey|x-api-key|authorization)\s*([:=])\s*([^\s,;]+)/gi,
    "$1$2[redacted]"
  );

  // Strip local filesystem paths and inline stack frames
  text = text.replace(/\s+\bat\s+\S+\s+\([^)]+\)/g, "");
  text = text.replace(/(?:\/(?:Users|home|var|opt|srv|app|tmp|etc|usr)\/[^\s:,)"']+|[A-Za-z]:\\[^\s:,)"']+)/g, "[path]");

  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "Unexpected error";
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 3)}...`;
  }
  return text;
}

export function sanitizeAuditJson(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 5) return "[truncated]";
  if (typeof value === "string") {
    return sanitizeAuditErrorMessage(value, 500);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditJson(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) continue;
      out[k] = sanitizeAuditJson(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export async function safeWriteAuditLog(entry, client = db) {
  try {
    if (!entry || !entry.action) return null;
    const targetClient = client || db;
    const payload = {
      userId: typeof entry.userId === "number" && Number.isFinite(entry.userId) ? entry.userId : null,
      action: String(entry.action).slice(0, 80),
      entity: String(entry.entity || "System").slice(0, 80),
      entityId: String(entry.entityId ?? "—").slice(0, 190),
      reason:
        entry.reason !== undefined && entry.reason !== null
          ? sanitizeAuditErrorMessage(String(entry.reason), 500)
          : null,
    };
    if (entry.before !== undefined && entry.before !== null) {
      payload.before = sanitizeAuditJson(entry.before);
    }
    if (entry.after !== undefined && entry.after !== null) {
      payload.after = sanitizeAuditJson(entry.after);
    }
    return await targetClient.auditLog.create({ data: payload });
  } catch (err) {
    console.error("[AUDIT] Failed to write audit log:", sanitizeAuditErrorMessage(err));
    return null;
  }
}

function getAuditActionLabel(action) {
  return AUDIT_ACTION_LABELS[action] || String(action || "—").replace(/_/g, " ");
}

function getAuditResult(action, log = null) {
  if (action === AUDIT_ACTIONS.ERROR || action === AUDIT_ACTIONS.LOGIN_FAILED) {
    return "Failed";
  }
  if (log?.after?.result === "Failed" || log?.after?.status === "FAILED") {
    return "Failed";
  }
  return "Success";
}

export function summarizeAuditRow(log, horseNameMap = null) {
  const before = log?.before || {};
  const after = log?.after || {};
  const action = log?.action || "";
  const label = getAuditActionLabel(action);
  const result = getAuditResult(action, log);

  let item = "—";
  let details = log?.reason || "—";

  switch (action) {
    case AUDIT_ACTIONS.LOGIN:
    case "LOGIN_SUCCESS": {
      const email = after.email || log.user?.email || log.entityId || "User";
      item = email;
      details = `Signed in (${after.role || log.user?.role || "USER"})`;
      break;
    }
    case AUDIT_ACTIONS.LOGIN_FAILED: {
      const email = after.email || log.entityId || "Unknown email";
      const failReason = after.failReason || log.reason || "invalid credentials";
      item = email;
      details = `Login rejected: ${failReason}`;
      break;
    }
    case AUDIT_ACTIONS.LOGOUT: {
      const email = after.email || log.user?.email || log.entityId || "User";
      item = email;
      details = "User signed out";
      break;
    }
    case AUDIT_ACTIONS.FILE_IMPORT: {
      const fileName = after.fileName || after.storedFile || log.entityId || "File";
      const fType = after.fileType || log.entity || "FILE";
      const count = after.savedRows ?? after.horseCount ?? after.rowsSaved;
      item = `${fileName} (${fType})`;
      details =
        count !== undefined && count !== null
          ? `Imported ${Number(count).toLocaleString()} row(s)`
          : log.reason || "File processed successfully";
      break;
    }
    case AUDIT_ACTIONS.GENERATE_RATINGS: {
      const racesRated = after.racesRated ?? 0;
      const entriesRated = after.entriesRated ?? 0;
      const dates = Array.isArray(after.raceDates) && after.raceDates.length > 0 ? after.raceDates.join(", ") : null;
      item = dates ? `Meeting ${dates}` : `${racesRated} race(s)`;
      details = `Generated ratings for ${entriesRated} horse(s) across ${racesRated} race(s)`;
      break;
    }
    case AUDIT_ACTIONS.OVERRIDE: {
      const horse =
        after.horseName ||
        before.horseName ||
        horseNameMap?.get(log.entityId) ||
        log.entityId ||
        "Horse";
      const rNo = after.raceNo ?? before.raceNo;
      const rDate = after.raceDate || before.raceDate;
      const rDateIso = rDate ? String(rDate).slice(0, 10) : "";
      item = rNo ? `${horse} · Race ${rNo}${rDateIso ? ` (${rDateIso})` : ""}` : horse;
      const rec = before.recommendedRating;
      const fin = after.finalRating;
      const chg = after.finalChange;
      const chgTxt = chg !== undefined && chg !== null ? (Number(chg) > 0 ? `+${chg}` : String(chg)) : "";
      const ratingSummary =
        rec !== undefined && fin !== undefined ? `Engine ${rec} -> Final ${fin}${chgTxt ? ` (${chgTxt})` : ""}` : "";
      const rsn = after.overrideReason || log.reason || "";
      details = [ratingSummary, rsn].filter(Boolean).join(" · ") || "Handicapper override recorded";
      break;
    }
    case AUDIT_ACTIONS.CONFIRM_RACE: {
      const rNo = after.raceNo;
      const rDate = after.raceDate ? String(after.raceDate).slice(0, 10) : "";
      const venue = after.venue ? `${after.venue} ` : "";
      const horseCount = after.horseCount ?? 0;
      item = rNo ? `${venue}Race ${rNo}${rDate ? ` (${rDate})` : ""}` : `Race ${log.entityId}`;
      const bsmRows = after.appendedRows;
      details =
        log.reason ||
        `Confirmed ${horseCount} horse(s)${bsmRows !== undefined ? ` · Master BSM appended ${bsmRows} row(s)` : ""}`;
      break;
    }
    case AUDIT_ACTIONS.MASTER_REPORTS_FINALIZED: {
      const rDate = after.raceDate || log.entityId || "Race Day";
      const warningsCount = Array.isArray(after.warnings) ? after.warnings.length : 0;
      item = `Day ${rDate}`;
      details =
        warningsCount > 0
          ? `Finalized master reports with ${warningsCount} warning(s)`
          : "Finalized 4 master Word reports for race day";
      break;
    }
    case AUDIT_ACTIONS.ERROR: {
      const scope = after.scope || log.entity || "Operation";
      const target = after.target || after.fileName || after.raceDate || log.entityId || "";
      item = target && target !== "—" ? `${scope}: ${target}` : scope;
      details = log.reason || after.message || "Operation failed";
      break;
    }
    default: {
      item = `${log.entity || "Record"} ${log.entityId || ""}`.trim();
      details = log.reason || after.message || "—";
    }
  }

  return {
    actionLabel: label,
    result,
    item,
    details,
  };
}

export function formatIST(dateObj) {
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

export function parseIstDateBoundary(dateStr, isEnd = false) {
  if (!dateStr) return null;
  const trimmed = String(dateStr).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T${isEnd ? "23:59:59.999" : "00:00:00.000"}+05:30`);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(trimmed);
  return isNaN(d.getTime()) ? null : d;
}
