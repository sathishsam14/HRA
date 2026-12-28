export const REPORT_SOURCES = [
  { key: "starter", label: "Starter" },
  { key: "vet", label: "Veterinary" },
  { key: "incident", label: "Incidence" },
  { key: "stewards", label: "Stipe" },
];

export const REPORT_SHORT_LABELS = {
  starter: "Starter",
  vet: "Vet",
  incident: "Incidence",
  stewards: "Stipe",
};

export function getSignedChangeClass(val) {
  if (val === null || val === undefined || val === "" || val === "—") {
    return "text-[#64748B]";
  }
  const num = typeof val === "number" ? val : parseFloat(String(val).replace("+", ""));
  if (isNaN(num) || num === 0) return "text-[#64748B]";
  return num > 0 ? "text-[#166534]" : "text-[#991B1B]";
}

export function formatSignedChange(val) {
  if (val === null || val === undefined || val === "" || val === "—") {
    return val === "—" ? "—" : "0";
  }
  const num = typeof val === "number" ? val : parseFloat(String(val).replace("+", ""));
  if (isNaN(num)) return String(val);
  return num > 0 ? `+${num}` : String(num);
}

export function formatDisplayDate(
  dateVal,
  { fallback = "", timeZone, includeWeekday = false, includeTime = false } = {}
) {
  if (!dateVal || dateVal === "—") return fallback;
  try {
    const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
    if (isNaN(d.getTime())) return String(dateVal);
    const opts = {
      day: "2-digit",
      month: "short",
      year: "numeric",
    };
    if (includeWeekday) opts.weekday = "long";
    if (includeTime) {
      opts.hour = "2-digit";
      opts.minute = "2-digit";
    }
    if (timeZone) opts.timeZone = timeZone;
    return d.toLocaleDateString("en-GB", opts);
  } catch {
    return String(dateVal);
  }
}

export function getOrdinal(n) {
  const num = Number(n);
  if (!num || isNaN(num)) return "";
  const s = ["th", "st", "nd", "rd"];
  const v = num % 100;
  return s[(v - 20) % 10] || s[v] || s[0];
}

export function formatMissingReportsText(missingLabels) {
  const list = Array.isArray(missingLabels) ? missingLabels.filter(Boolean) : [];
  if (list.length === 0) return "";
  if (list.length === 1) return `${list[0]} report is missing`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]} reports are missing`;
}

export function formatMissingReportFilesText(missingLabels) {
  const list = Array.isArray(missingLabels) ? missingLabels.filter(Boolean) : [];
  if (list.length === 0) return "";
  if (list.length === 1) {
    return `${list[0]} file is missing or not uploaded. Please upload the ${list[0].toLowerCase()} file.`;
  }
  const joined = `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${joined} files are missing or not uploaded. Please upload the missing files.`;
}

export function getTodayIstIsoDate() {
  return new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
}
