import { getPythonApiUrl, getPythonHeaders } from "../pythonApi.js";

export const REQUIRED_REPORT_SOURCES = [
  { key: "starter", label: "Starter" },
  { key: "vet", label: "Veterinary" },
  { key: "incident", label: "Incidence" },
  { key: "stewards", label: "Stipe" },
];

export function getMissingReportLabels(dateAvailability) {
  if (!dateAvailability || typeof dateAvailability !== "object") {
    return REQUIRED_REPORT_SOURCES.map((s) => s.label);
  }
  return REQUIRED_REPORT_SOURCES.filter((s) => {
    const srcStatus = dateAvailability[s.key];
    return !srcStatus || srcStatus.source === "missing";
  }).map((s) => s.label);
}

export function formatMissingReportsText(missingLabels) {
  const list = Array.isArray(missingLabels) ? missingLabels.filter(Boolean) : [];
  if (list.length === 0) return "";
  if (list.length === 1) return `${list[0]} report is missing`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]} reports are missing`;
}

export async function fetchDateReportAvailability(raceDates = [], pythonApiUrl = getPythonApiUrl()) {
  const uniqueDates = Array.from(
    new Set((raceDates || []).map((d) => String(d || "").trim().slice(0, 10)).filter(Boolean))
  ).sort();
  const missingByDate = new Map();
  if (uniqueDates.length === 0) {
    return { ok: true, dateReports: {}, missingByDate };
  }

  try {
    const res = await fetch(`${pythonApiUrl}/api/report-evidence`, {
      method: "POST",
      headers: getPythonHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ horses: [], race_dates: uniqueDates }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, dateReports: {}, missingByDate };
    }
    const data = await res.json();
    if (!data?.success || !data.date_reports || typeof data.date_reports !== "object") {
      return { ok: false, dateReports: {}, missingByDate };
    }
    for (const d of uniqueDates) {
      if (!data.date_reports[d]) {
        return { ok: false, dateReports: {}, missingByDate };
      }
      const missing = getMissingReportLabels(data.date_reports[d]);
      if (missing.length > 0) {
        missingByDate.set(d, missing);
      }
    }
    return { ok: true, dateReports: data.date_reports, missingByDate };
  } catch {
    return { ok: false, dateReports: {}, missingByDate };
  }
}

export async function fetchReportEvidenceMap(horseNames, pythonApiUrl, raceDates = []) {
  const uniqueHorses = Array.from(
    new Set((horseNames || []).map((h) => String(h || "").trim()).filter(Boolean))
  );
  const uniqueDates = Array.from(
    new Set((raceDates || []).map((d) => String(d || "").trim().slice(0, 10)).filter(Boolean))
  );
  const byHorse = new Map();
  if (uniqueHorses.length === 0 && uniqueDates.length === 0) {
    return { ok: true, byHorse, dateReports: {} };
  }

  try {
    const res = await fetch(`${pythonApiUrl}/api/report-evidence`, {
      method: "POST",
      headers: getPythonHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ horses: uniqueHorses, race_dates: uniqueDates }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, byHorse, dateReports: {} };
    }
    const data = await res.json();
    if (!data?.success || !Array.isArray(data.evidence)) {
      return { ok: false, byHorse, dateReports: {} };
    }
    for (const ev of data.evidence) {
      const key = String(ev.horse || "").trim().toUpperCase();
      if (!key) continue;
      if (!byHorse.has(key)) byHorse.set(key, []);
      byHorse.get(key).push(ev);
    }
    return { ok: true, byHorse, dateReports: data.date_reports || {} };
  } catch {
    return { ok: false, byHorse, dateReports: {} };
  }
}

// Window matches Python 12-month (365-day) report lookback ending on raceDateStr.
function getHorseReportEventsInWindow(events, raceDateStr) {
  if (!Array.isArray(events) || events.length === 0 || !raceDateStr) return [];
  const raceDt = new Date(`${String(raceDateStr).slice(0, 10)}T00:00:00Z`);
  if (isNaN(raceDt.getTime())) return [];
  const minDt = new Date(raceDt.getTime() - 365 * 24 * 60 * 60 * 1000);

  return events.filter((ev) => {
    if (!ev?.report_date) return false;
    const evDt = new Date(`${String(ev.report_date).slice(0, 10)}T00:00:00Z`);
    if (isNaN(evDt.getTime())) return false;
    return evDt.getTime() <= raceDt.getTime() && evDt.getTime() >= minDt.getTime();
  });
}

function formatEventText(ev) {
  const parts = [];
  if (ev.flag) parts.push(String(ev.flag).trim());
  if (ev.remark) parts.push(String(ev.remark).trim());
  const body = parts.join(": ");
  return ev.report_date ? `${body} (${ev.report_date})` : body;
}

export function formatReportRemarksForEntry(events, raceDateStr) {
  const inWindow = getHorseReportEventsInWindow(events, raceDateStr);
  const starterItems = [];
  const vetItems = [];
  const incidentItems = [];
  const stipeItems = [];
  const seen = new Set();

  for (const ev of inWindow) {
    const src = String(ev.source || "").toLowerCase();
    const txt = formatEventText(ev);
    if (!txt) continue;
    const dedupKey = `${src}|${txt}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (src === "starter") starterItems.push(txt);
    else if (src === "vet") vetItems.push(txt);
    else if (src === "stewards") stipeItems.push(txt);
    else incidentItems.push(txt);
  }

  const starterRemark = starterItems.length > 0 ? starterItems.join(" | ") : null;
  const veterinaryRemark = vetItems.length > 0 ? vetItems.join(" | ") : null;
  const incidentOnlyRemark = incidentItems.length > 0 ? incidentItems.join(" | ") : null;
  const stipeRemark = stipeItems.length > 0 ? stipeItems.join(" | ") : null;
  const combinedIncident = [
    ...stipeItems.map((t) => `[Stipe] ${t}`),
    ...incidentItems,
  ];
  const incidentRemark = combinedIncident.length > 0 ? combinedIncident.join(" | ") : null;

  const exceptionParts = [
    starterRemark ? `[Starter] ${starterRemark}` : null,
    veterinaryRemark ? `[Vet] ${veterinaryRemark}` : null,
    ...stipeItems.map((t) => `[Stipe] ${t}`),
    ...incidentItems.map((t) => `[Incidents] ${t}`),
  ].filter(Boolean);

  return {
    starterRemark,
    veterinaryRemark,
    incidentRemark,
    incidentOnlyRemark,
    stipeRemark,
    exception: exceptionParts.length > 0 ? exceptionParts.join(" · ") : "None",
  };
}

export async function fetchHorseHistorySummary(entries, pythonApiUrl) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: true, summaries: {} };
  }
  try {
    const res = await fetch(`${pythonApiUrl}/api/horse-history-summary`, {
      method: "POST",
      headers: getPythonHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ entries }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, summaries: {} };
    }
    const data = await res.json();
    if (!data?.success || !data.summaries) {
      return { ok: false, summaries: {} };
    }
    return { ok: true, summaries: data.summaries };
  } catch {
    return { ok: false, summaries: {} };
  }
}
