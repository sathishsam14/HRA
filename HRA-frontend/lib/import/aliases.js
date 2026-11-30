// lib/import/aliases.js
// Header aliases for Excel imports in HRA (Horse Rating Automation).
// Uses standard BSM/BWM column names from lib/import/columns.js first, with old names as fallbacks.

import {
  STANDARD_BSM_COLUMNS,
  STANDARD_BWM_COLUMNS,
  OLD_BSM_COLUMNS,
  BSM_POSITIONAL_KEYS,
  BWM_POSITIONAL_KEYS,
} from "./columns.js";

export function normalizeHeader(h) {
  return String(h ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const FALLBACK_ALIASES = {
  venue: ["race venue"],
  raceDate: ["date", "date of race"],
  season: ["season"],
  raceCategory: ["category", "race class", "class", "race cat"],
  raceNo: ["race no.", "race number", "race #"],
  cardNo: ["card no.", "card number"],
  distance: ["dist", "race distance"],
  currentRating: ["rating", "curr rating", "cur rating", "currentrating", "cur rat"],
  horseName: ["horse", "name of horse", "horse reference"],
  horseWeight: ["horse wt", "horse weight (kgs)", "horse wt.", "hors wgt"],
  shoes: ["shoeing", "eqp"],
  startGate: ["gate", "draw", "starting gate", "start stall", "stall"],
  weightDeclare: ["weight declared", "wt declare", "wt dec"],
  jockey: ["jockey name"],
  weightCarried: ["weight/cr.", "weight cr", "wt carried", "wt cr", "weight cd"],
  placing: ["place", "rank", "finish position", "finishing position"],
  timing: ["time", "time (secs)", "time in sec"],
  verdict: ["verdict/length", "length diff", "lng diff.", "margin", "lengths"],
  changeRating: ["rating change", "change in rating"],
  trainer: ["trainer name"],
  penetrometer: ["penetrometer", "penetro.", "penetrometer reading"],
  railing: ["railing", "false rails"],
  previousRuns: [
    "number of previous runs",
    "no.of previous races performed",
    "no of previous races performed",
    "previous runs",
    "starts",
    "previousruns",
  ],
  sexCategory: ["sex category", "sex", "gender", "sex/category"],
  starterRemark: ["starter remarks", "starter remark", "starter report", "starter obs", "starter"],
  veterinaryRemark: [
    "veterinary remarks",
    "veterinary remark",
    "veterinary report",
    "vet obs",
    "veterinary",
    "vet remarks",
  ],
  incidentRemark: ["incident report", "incident remarks", "incident remark", "incident obs", "incident"],
  remark: ["remark", "remarks", "observation", "report", "details"],
  active: ["active", "status"],
};

function buildHeaderAliases() {
  const aliases = {};
  const addAlias = (key, rawName) => {
    const norm = normalizeHeader(rawName);
    if (!norm) return;
    if (!aliases[key]) aliases[key] = [];
    if (!aliases[key].includes(norm)) aliases[key].push(norm);
  };

  // 1. Standard BSM (22) and BWM (21) names first
  STANDARD_BSM_COLUMNS.forEach((col, i) => addAlias(BSM_POSITIONAL_KEYS[i], col));
  STANDARD_BWM_COLUMNS.forEach((col, i) => addAlias(BWM_POSITIONAL_KEYS[i], col));

  // 2. Old BSM/BWM column names as fallbacks
  OLD_BSM_COLUMNS.forEach((col, i) => addAlias(BSM_POSITIONAL_KEYS[i], col));

  // 3. Additional fallback variants and non-BSM fields
  for (const [key, list] of Object.entries(FALLBACK_ALIASES)) {
    for (const item of list) addAlias(key, item);
  }

  return aliases;
}

export const HEADER_ALIASES = buildHeaderAliases();

export function matchHeaderKey(rawHeader) {
  const norm = normalizeHeader(rawHeader);
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.includes(norm)) {
      return key;
    }
  }
  return null;
}
