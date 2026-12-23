import { sanitizeAuditErrorMessage } from "./auditLog.js";

function formatIstTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} IST`;
}

export function sanitizeServerLogMessage(errOrMsg, maxLen = 360) {
  let text = sanitizeAuditErrorMessage(errOrMsg, maxLen + 80);
  text = text.replace(
    /\b([A-Za-z0-9_.-]*(?:cookie|hra_session|password|passwd|pass|token|secret|api[_-]?key|apikey|authorization|database_url|private[_-]?key))\s*([:=])\s*([^\s,;]+)/gi,
    "$1$2[redacted]"
  );
  text = text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 3)}...`;
  }
  return text;
}

export function logServerError({ route, role = null, status = 500, error }) {
  const safeRole = role ? String(role).toUpperCase() : "ANONYMOUS";
  const safeStatus = Number.isFinite(Number(status)) ? Number(status) : 500;
  const msg = sanitizeServerLogMessage(error);
  console.error(
    `${formatIstTimestamp()} [ERROR] route=${route || "unknown"} role=${safeRole} status=${safeStatus} message=${msg}`
  );
}
